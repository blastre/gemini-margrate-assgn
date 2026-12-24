import type {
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
  saveSession,
} from "./session";
import {
  addTokenUsage,
  applyStateUpdate,
  extractJsonObject,
  verifyAndCorrectTurn,
} from "./verification";

const SAFETY_TRAINER_MESSAGE =
  "Simulation paused for your safety. Please step away, take a breather, and contact your clinical trainer or supervisor before continuing.";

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

  // E. Genuine student distress safety gate (runs BEFORE character LLM and cannot be overridden)
  const studentDistress = detectStudentDistress(studentText);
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
    saveSession(session);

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

  // B. Conversation LLM (1 main call per turn)
  const messages = buildMargaretMessages(session, studentText);
  const mainRes = await chatCompletion(env, messages, {
    temperature: 0.7,
    maxCompletionTokens: 180,
  });

  // D. Response verification (Layer 1 rules + conditional Layer 2 + max 1 correction)
  const verificationResult = await verifyAndCorrectTurn(
    env,
    session,
    studentText,
    mainRes.content
  );

  const turnUsage = addTokenUsage(mainRes.usage, verificationResult.extraUsage);
  const nextState = applyStateUpdate(session.state, verificationResult.output);

  // Check severe sustained roleplay distress escalation after repeated forceful coercion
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

  saveSession(session);

  // F. Text-to-speech (non-fatal: never lose transcript or state on TTS error)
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

async function handleFeedback(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as {
    sessionId?: string;
    sessionState?: unknown;
  };
  const session = resolveSession(body.sessionId ?? null, body.sessionState ?? null);
  const studentEntries = session.transcript.filter((t) => t.speaker === "student");

  if (studentEntries.length === 0) {
    const emptyFeedback: SimulationFeedback = {
      overall_score: 0,
      communication: {
        score: 0,
        summary: "No student statements were recorded during this session.",
        evidence: [],
      },
      consent: {
        score: 0,
        summary: "No student statements were recorded to evaluate consent.",
        evidence: [],
      },
      dignity: {
        score: 0,
        summary: "No student statements were recorded to evaluate dignity.",
        evidence: [],
      },
      strengths: [],
      improvements: ["Complete at least one spoken turn with Margaret to receive feedback."],
      evidence_quotes: [],
      note: session.terminationReason || "Ended before any student dialogue occurred.",
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    return jsonResponse(emptyFeedback);
  }

  const messages = buildFeedbackMessages(session.transcript, session.terminationReason);
  const llmRes = await chatCompletion(env, messages, {
    temperature: 0.2,
    maxCompletionTokens: 700,
  });

  const jsonText = extractJsonObject(llmRes.content);
  if (!jsonText) {
    return jsonResponse({ error: "Failed to parse feedback JSON from model." }, 502);
  }

  let parsed: Partial<SimulationFeedback>;
  try {
    parsed = JSON.parse(jsonText) as Partial<SimulationFeedback>;
  } catch {
    return jsonResponse({ error: "Model returned malformed feedback JSON. Please try again." }, 502);
  }
  const clampScore = (val: unknown) =>
    typeof val === "number" && Number.isFinite(val)
      ? Math.max(1, Math.min(10, Math.round(val)))
      : 5;

  const normalizeCategory = (cat: unknown) => {
    const c = (cat && typeof cat === "object" ? cat : {}) as Record<string, unknown>;
    return {
      score: clampScore(c.score),
      summary: typeof c.summary === "string" ? c.summary : "Evaluated from transcript.",
      evidence: Array.isArray(c.evidence)
        ? c.evidence.filter((e): e is string => typeof e === "string").slice(0, 3)
        : [],
    };
  };

  const feedback: SimulationFeedback = {
    overall_score: clampScore(parsed.overall_score),
    communication: normalizeCategory(parsed.communication),
    consent: normalizeCategory(parsed.consent),
    dignity: normalizeCategory(parsed.dignity),
    strengths: Array.isArray(parsed.strengths)
      ? parsed.strengths.filter((s): s is string => typeof s === "string").slice(0, 4)
      : [],
    improvements: Array.isArray(parsed.improvements)
      ? parsed.improvements.filter((s): s is string => typeof s === "string").slice(0, 4)
      : [],
    evidence_quotes: Array.isArray(parsed.evidence_quotes)
      ? parsed.evidence_quotes.filter((s): s is string => typeof s === "string").slice(0, 5)
      : [],
    note:
      typeof parsed.note === "string" && parsed.note.trim()
        ? parsed.note
        : session.terminationReason || "Evaluation based strictly on session transcript.",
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

    // Serve static Vite assets and SPA fallback for non-API routes
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Static assets binding is not configured.", { status: 404 });
  },
};
