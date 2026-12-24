import type {
  FeedbackDimension,
  KeyConversationMoment,
  SimulationFeedback,
  TranscriptEntry,
  TurnResponse,
} from "../shared/types";
import { detectStudentDistress, isForcefulOrCoerciveInput } from "./distress";
import { Env, GroqApiError } from "./env";
import { chatCompletion, synthesizeSpeech, transcribeAudio } from "./groq";
import { buildFeedbackMessages, buildMargaretMessages } from "./prompts";
import {
  arrayBufferToBase64,
  createSession,
  resolveSession,
} from "./session";
import {
  addTokenUsage,
  applyStateUpdate,
  extractJsonObject,
  verifyAndCorrectTurn,
} from "./verification";

const SAFETY_TRAINER_MESSAGE =
  "Simulation paused for your safety. Please step away from the simulation and speak with your clinical trainer or supervisor before continuing.";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(err: unknown): Response {
  if (err instanceof GroqApiError) {
    return jsonResponse(
      {
        error: err.message,
        code: err.code,
        stage: err.stage,
      },
      err.status
    );
  }
  const message = err instanceof Error ? err.message : "Internal server error";
  return jsonResponse({ error: message, code: "internal_error" }, 500);
}

async function handleTurn(request: Request, env: Env): Promise<Response> {
  const contentType = request.headers.get("content-type") || "";
  let sessionId: string | null = null;
  let clientSession: unknown = null;
  let studentText = "";

  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData();
    const rawSessionId = form.get("sessionId");
    if (typeof rawSessionId === "string") sessionId = rawSessionId;

    const rawSnapshot = form.get("sessionState");
    if (typeof rawSnapshot === "string" && rawSnapshot.trim()) {
      try {
        clientSession = JSON.parse(rawSnapshot);
      } catch {
        return jsonResponse({ error: "Invalid sessionState JSON." }, 400);
      }
    }

    const audio = form.get("file") ?? form.get("audio");
    if (audio && typeof audio === "object" && "arrayBuffer" in audio) {
      const blob = audio as Blob;
      if (blob.size === 0) {
        return jsonResponse({ error: "Recorded audio was empty. Please speak and try again." }, 400);
      }
      const filename =
        "name" in blob && typeof (blob as File).name === "string"
          ? (blob as File).name
          : "recording.webm";
      studentText = await transcribeAudio(env, blob, filename);
    } else {
      const textField = form.get("text");
      if (typeof textField === "string") {
        studentText = textField.trim();
      }
    }
  } else if (contentType.includes("application/json")) {
    const body = (await request.json()) as {
      sessionId?: string;
      sessionState?: unknown;
      text?: string;
    };
    sessionId = body.sessionId ?? null;
    clientSession = body.sessionState ?? null;
    studentText = typeof body.text === "string" ? body.text.trim() : "";
  } else {
    return jsonResponse(
      { error: "Expected multipart/form-data or application/json." },
      415
    );
  }

  if (!studentText) {
    return jsonResponse(
      {
        error: "No speech was detected in the recording. Please try speaking a little louder.",
        code: "empty_transcript",
      },
      400
    );
  }

  const session = resolveSession(sessionId, clientSession);
  if (session.terminated) {
    return jsonResponse(
      {
        error:
          session.terminationReason ||
          "This simulation session has ended. Start a new session or view feedback.",
        code: "session_terminated",
        session,
      },
      409
    );
  }

  const now = new Date().toISOString();
  const studentEntry: TranscriptEntry = {
    id: crypto.randomUUID(),
    speaker: "student",
    text: studentText,
    timestamp: now,
  };

  // Deterministic pre-LLM distress gate (cannot be overridden by character LLM)
  const studentDistress = detectStudentDistress(
    studentText,
    session.state.studentStressCount
  );
  if (studentDistress.mildStressMention) {
    session.state = {
      ...session.state,
      studentStressCount: session.state.studentStressCount + 1,
    };
  }

  if (studentDistress.detected) {
    const systemEntry: TranscriptEntry = {
      id: crypto.randomUUID(),
      speaker: "system",
      text: SAFETY_TRAINER_MESSAGE,
      timestamp: new Date().toISOString(),
    };
    session.terminated = true;
    session.terminationReason =
      studentDistress.reason || "Simulation suspended due to student distress.";
    session.state = { ...session.state, distress: true };
    session.transcript = [...session.transcript, studentEntry, systemEntry];
    session.turnCount += 1;

    const payload: TurnResponse = {
      session,
      studentText,
      replyText: SAFETY_TRAINER_MESSAGE,
      safetyInterrupted: true,
      verification: {
        layer1Passed: true,
        layer1Issues: [],
        layer2Invoked: false,
        layer2Approved: null,
        layer2Reason: null,
        corrected: false,
        usedFallback: false,
      },
      audioBase64: null,
      audioMimeType: null,
      ttsError: null,
      turnUsage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    return jsonResponse(payload);
  }

  // Conversation LLM (1 main call per turn)
  const messages = buildMargaretMessages(session, studentText);
  const mainRes = await chatCompletion(env, messages, {
    temperature: 0.7,
    maxCompletionTokens: 180,
  });

  // Two-layer verification + max 1 corrective call
  const verificationResult = await verifyAndCorrectTurn(
    env,
    session,
    studentText,
    mainRes.content
  );

  const turnUsage = addTokenUsage(mainRes.usage, verificationResult.extraUsage);
  const nextState = applyStateUpdate(session.state, verificationResult.output);

  const repeatedForcefulEscalation =
    session.state.distress &&
    nextState.distress &&
    nextState.trust <= 1 &&
    isForcefulOrCoerciveInput(studentText);

  const margaretEntry: TranscriptEntry = {
    id: crypto.randomUUID(),
    speaker: "margaret",
    text: verificationResult.output.reply,
    timestamp: new Date().toISOString(),
    stateSnapshot: nextState,
  };

  session.state = nextState;
  session.recentHistory = [
    ...session.recentHistory,
    { role: "student" as const, text: studentText },
    { role: "margaret" as const, text: verificationResult.output.reply },
  ].slice(-6);
  session.transcript = [...session.transcript, studentEntry, margaretEntry];
  session.usage = addTokenUsage(session.usage, turnUsage);
  session.turnCount += 1;

  if (repeatedForcefulEscalation) {
    session.terminated = true;
    session.terminationReason =
      "Simulation suspended due to sustained resident distress escalation. Please pause and review with your trainer.";
    session.transcript.push({
      id: crypto.randomUUID(),
      speaker: "system",
      text: SAFETY_TRAINER_MESSAGE,
      timestamp: new Date().toISOString(),
    });
  }

  // Text-to-speech (non-fatal: never lose transcript or state on TTS error)
  let audioBase64: string | null = null;
  let audioMimeType: string | null = null;
  let ttsError: string | null = null;

  try {
    const audioBuffer = await synthesizeSpeech(env, verificationResult.output.reply);
    audioBase64 = arrayBufferToBase64(audioBuffer);
    audioMimeType = "audio/wav";
  } catch (err) {
    ttsError =
      err instanceof Error ? err.message : "Voice synthesis failed for this response.";
  }

  const responsePayload: TurnResponse = {
    session,
    studentText,
    replyText: verificationResult.output.reply,
    safetyInterrupted: repeatedForcefulEscalation,
    verification: verificationResult.report,
    audioBase64,
    audioMimeType,
    ttsError,
    turnUsage,
  };

  return jsonResponse(responsePayload);
}

async function handleTts(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as { text?: unknown };
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) {
    return jsonResponse({ error: "Field 'text' is required." }, 400);
  }

  const audioBuffer = await synthesizeSpeech(env, text);
  return new Response(audioBuffer, {
    status: 200,
    headers: {
      "Content-Type": "audio/wav",
      "Cache-Control": "no-store",
    },
  });
}

function clamp100(val: unknown, fallback = 50): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function normalizeDimension(raw: unknown): FeedbackDimension {
  const d = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    score: clamp100(d.score),
    explanation:
      typeof d.explanation === "string" && d.explanation.trim()
        ? d.explanation.trim()
        : "Evaluated directly from recorded conversation turns.",
    excerpts: Array.isArray(d.excerpts)
      ? d.excerpts.filter((e): e is string => typeof e === "string" && e.trim().length > 0).slice(0, 3)
      : [],
    improvement:
      typeof d.improvement === "string" && d.improvement.trim()
        ? d.improvement.trim()
        : "Continue practicing gentle, open-ended questions.",
  };
}

function normalizeMoments(raw: unknown): KeyConversationMoment[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
    .slice(0, 3)
    .map((m) => ({
      excerpt: typeof m.excerpt === "string" ? m.excerpt.trim() : "",
      what_went_well:
        typeof m.what_went_well === "string" ? m.what_went_well.trim() : "",
      missed_opportunity:
        typeof m.missed_opportunity === "string" ? m.missed_opportunity.trim() : "",
      better_response:
        typeof m.better_response === "string" ? m.better_response.trim() : "",
    }))
    .filter((m) => m.excerpt || m.what_went_well || m.missed_opportunity);
}

async function handleFeedback(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as {
    sessionId?: string;
    sessionState?: unknown;
  };
  const session = resolveSession(body.sessionId ?? null, body.sessionState ?? null);
  const studentEntries = session.transcript.filter((t) => t.speaker === "student");

  if (studentEntries.length === 0) {
    const emptyDim: FeedbackDimension = {
      score: 0,
      explanation: "No student statements were recorded during this session.",
      excerpts: [],
      improvement: "Speak with Margaret for at least one turn before ending the session.",
    };
    const emptyFeedback: SimulationFeedback = {
      overall_score: 0,
      empathy: emptyDim,
      active_listening: emptyDim,
      consent: emptyDim,
      dignity: emptyDim,
      communication: emptyDim,
      key_moments: [],
      note: session.terminationReason || "Ended before any student dialogue occurred.",
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    return jsonResponse(emptyFeedback);
  }

  const messages = buildFeedbackMessages(session.transcript, session.terminationReason);
  const llmRes = await chatCompletion(env, messages, {
    temperature: 0.2,
    maxCompletionTokens: 1100,
  });

  const jsonText = extractJsonObject(llmRes.content);
  if (!jsonText) {
    return jsonResponse({ error: "Failed to parse feedback JSON from model." }, 502);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "Model returned malformed feedback JSON. Please try again." }, 502);
  }

  const empathy = normalizeDimension(parsed.empathy);
  const activeListening = normalizeDimension(parsed.active_listening);
  const consent = normalizeDimension(parsed.consent);
  const dignity = normalizeDimension(parsed.dignity);
  const communication = normalizeDimension(parsed.communication);

  const computedAverage = Math.round(
    (empathy.score + activeListening.score + consent.score + dignity.score + communication.score) / 5
  );

  const feedback: SimulationFeedback = {
    overall_score:
      typeof parsed.overall_score === "number"
        ? clamp100(parsed.overall_score, computedAverage)
        : computedAverage,
    empathy,
    active_listening: activeListening,
    consent,
    dignity,
    communication,
    key_moments: normalizeMoments(parsed.key_moments),
    note:
      typeof parsed.note === "string" && parsed.note.trim()
        ? parsed.note.trim()
        : session.terminationReason || "Evaluation grounded strictly in session transcript.",
    usage: addTokenUsage(session.usage, llmRes.usage),
  };

  return jsonResponse(feedback);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      try {
        if (request.method === "GET" && url.pathname === "/api/health") {
          return jsonResponse({
            ok: true,
            apiKeyConfigured: Boolean(env.GROQ_API_KEY?.trim()),
            modelConfigured: Boolean(env.GROQ_CHAT_MODEL?.trim()),
          });
        }

        if (request.method === "POST" && url.pathname === "/api/session/start") {
          const session = createSession();
          return jsonResponse(session);
        }

        if (request.method === "POST" && url.pathname === "/api/turn") {
          return await handleTurn(request, env);
        }

        if (request.method === "POST" && url.pathname === "/api/tts") {
          return await handleTts(request, env);
        }

        if (request.method === "POST" && url.pathname === "/api/feedback") {
          return await handleFeedback(request, env);
        }

        return jsonResponse({ error: "API route not found." }, 404);
      } catch (err) {
        return errorResponse(err);
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Static assets binding is not configured.", { status: 404 });
  },
};
