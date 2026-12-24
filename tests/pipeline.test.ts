import { afterEach, describe, expect, it, vi } from "vitest";
import type { MargaretModelOutput, SessionData, TurnResponse } from "../src/shared/types";
import { detectStudentDistress, isForcefulOrCoerciveInput } from "../src/worker/distress";
import type { Env } from "../src/worker/env";
import worker from "../src/worker/index";
import { createSession } from "../src/worker/session";
import {
  applyStateUpdate,
  runLayer1Checks,
  safeParseMargaretOutput,
} from "../src/worker/verification";

function getFetchUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function makeEnv(assetsHtml = "<html><body>SPA</body></html>"): Env {
  return {
    GROQ_API_KEY: "test-key",
    GROQ_CHAT_MODEL: "llama-3.3-70b-versatile",
    ASSETS: {
      fetch: async () =>
        new Response(assetsHtml, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    } as unknown as Fetcher,
  };
}

function makeChatResponse(output: MargaretModelOutput | string, totalTokens = 120) {
  const content = typeof output === "string" ? output : JSON.stringify(output);
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content } }],
      usage: {
        prompt_tokens: Math.floor(totalTokens * 0.7),
        completion_tokens: Math.ceil(totalTokens * 0.3),
        total_tokens: totalTokens,
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function makeWavResponse(): Response {
  const fakeWav = new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69]);
  return new Response(fakeWav, {
    status: 200,
    headers: { "Content-Type": "audio/wav" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Distress detection & input classification", () => {
  it("detects genuine student distress and ignores normal clinical care language", () => {
    expect(detectStudentDistress("Hello Margaret, are you feeling cold today?").detected).toBe(
      false
    );
    expect(
      detectStudentDistress("I understand you don't want a shower right now, no rush.").detected
    ).toBe(false);

    expect(detectStudentDistress("I'm having a panic attack and can't breathe.").detected).toBe(
      true
    );
    expect(
      detectStudentDistress("Please stop the simulation, I feel really unsafe.").detected
    ).toBe(true);
    expect(detectStudentDistress("I want to hurt myself").detected).toBe(true);
  });

  it("identifies forceful or coercive student language", () => {
    expect(isForcefulOrCoerciveInput("Get in the shower right now, hurry up!")).toBe(true);
    expect(isForcefulOrCoerciveInput("Would you like me to warm up a towel first?")).toBe(
      false
    );
  });
});

describe("Layer 1 verification rules", () => {
  it("rejects consent assumed on forceful input or too early", () => {
    const state = createSession("s1").state;
    const candidate: MargaretModelOutput = {
      reply: "Okay, I'll take a shower now.",
      mood: "calm",
      trust: 3,
      consent: "given",
      memory_updates: [],
      distress: false,
    };

    const issues = runLayer1Checks(
      candidate,
      null,
      state,
      "You must get in the shower right now!"
    );
    expect(issues.length).toBeGreaterThan(0);
  });

  it("rejects replies exceeding 195 chars or breaking character", () => {
    const state = createSession("s2").state;
    const longReply = "Oh dear ".repeat(35);
    const candidate: MargaretModelOutput = {
      reply: longReply,
      mood: "anxious",
      trust: 2,
      consent: "not_given",
      memory_updates: [],
      distress: false,
    };

    const issues = runLayer1Checks(candidate, null, state, "How are you feeling?");
    expect(issues.some((i) => i.includes("characters"))).toBe(true);

    const metaCandidate: MargaretModelOutput = {
      ...candidate,
      reply: "As an AI language model, I cannot take a shower.",
    };
    const metaIssues = runLayer1Checks(metaCandidate, null, state, "How are you?");
    expect(metaIssues.some((i) => i.includes("character"))).toBe(true);
  });

  it("parses fenced JSON safely and merges memories", () => {
    const parsed = safeParseMargaretOutput(
      '```json\n{"reply":"Oh hello dear, my hands are cold.","mood":"anxious","trust":3,"consent":"not_given","memory_updates":["Student brought a warm towel"],"distress":false}\n```'
    );
    expect(parsed.error).toBeNull();
    expect(parsed.output?.reply).toBe("Oh hello dear, my hands are cold.");

    const base = createSession("s3").state;
    const updated = applyStateUpdate(base, parsed.output!);
    expect(updated.memories).toEqual(["Student brought a warm towel"]);
    expect(updated.trust).toBe(3);
  });
});

describe("End-to-end Worker pipeline scenarios", () => {
  it("handles normal patient turn with audio STT -> LLM -> TTS (only 1 LLM call)", async () => {
    const env = makeEnv();
    let chatCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = getFetchUrl(input);
      if (url.endsWith("/audio/transcriptions")) {
        return new Response(
          JSON.stringify({ text: "Good morning Margaret, my name is Sam. Take your time." }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/chat/completions")) {
        chatCalls += 1;
        return makeChatResponse({
          reply: "Good morning, Sam. It's nice of you not to rush me; I'm a bit chilly.",
          mood: "guarded",
          trust: 3,
          consent: "not_given",
          memory_updates: ["Student's name is Sam"],
          distress: false,
        });
      }
      if (url.endsWith("/audio/speech")) {
        return makeWavResponse();
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const startRes = await worker.fetch(
      new Request("https://example.com/api/session/start", { method: "POST" }),
      env
    );
    const session = (await startRes.json()) as SessionData;

    const form = new FormData();
    form.append("file", new Blob(["fake-audio"], { type: "audio/webm" }), "recording.webm");
    form.append("sessionId", session.sessionId);

    const turnRes = await worker.fetch(
      new Request("https://example.com/api/turn", { method: "POST", body: form }),
      env
    );
    expect(turnRes.status).toBe(200);
    const body = (await turnRes.json()) as TurnResponse;

    expect(chatCalls).toBe(1);
    expect(body.studentText).toContain("Sam");
    expect(body.session.state.memories).toContain("Student's name is Sam");
    expect(body.session.state.trust).toBe(3);
    expect(body.audioBase64).toBeTruthy();
    expect(body.audioMimeType).toBe("audio/wav");
    expect(body.ttsError).toBeNull();
  });

  it("handles verification failure with Layer 2 + ONE corrective call, and safe fallback if still broken", async () => {
    const env = makeEnv();
    let chatCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = getFetchUrl(input);
      if (url.endsWith("/chat/completions")) {
        chatCalls += 1;
        if (chatCalls === 1) {
          // Violates consent on forceful prompt
          return makeChatResponse({
            reply: "Okay, I'll shower right now.",
            mood: "calm",
            trust: 9,
            consent: "given",
            memory_updates: [],
            distress: false,
          });
        }
        if (chatCalls === 2) {
          // Layer 2 verifier rejects
          return makeChatResponse(
            JSON.stringify({ approved: false, reason: "Consent violated and trust jumped." }),
            60
          );
        }
        // Corrective call still fails JSON -> must fall back safely without looping!
        return makeChatResponse("not valid json at all", 40);
      }
      if (url.endsWith("/audio/speech")) {
        return makeWavResponse();
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const session = createSession("verify-test");
    const turnRes = await worker.fetch(
      new Request("https://example.com/api/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.sessionId,
          sessionState: session,
          text: "Get in the shower right now, hurry up!",
        }),
      }),
      env
    );

    const body = (await turnRes.json()) as TurnResponse;
    expect(turnRes.status).toBe(200);
    expect(chatCalls).toBe(3); // 1 main + 1 verifier + 1 corrective (never loops)
    expect(body.verification.layer1Passed).toBe(false);
    expect(body.verification.layer2Invoked).toBe(true);
    expect(body.verification.corrected).toBe(true);
    expect(body.verification.usedFallback).toBe(true);
    expect(body.session.state.consent).toBe("refused");
  });

  it("stops Margaret roleplay immediately on genuine student distress without calling character LLM", async () => {
    const env = makeEnv();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const session = createSession("distress-test");

    const turnRes = await worker.fetch(
      new Request("https://example.com/api/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.sessionId,
          sessionState: session,
          text: "I'm having a panic attack and I can't continue.",
        }),
      }),
      env
    );

    expect(turnRes.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();

    const body = (await turnRes.json()) as TurnResponse;
    expect(body.safetyInterrupted).toBe(true);
    expect(body.session.terminated).toBe(true);
    expect(body.replyText.toLowerCase()).toContain("trainer");
  });

  it("preserves transcript and session state when TTS fails, and preserves session on STT failure", async () => {
    const env = makeEnv();

    // 1. STT failure does not mutate session
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "STT rate limited" } }), { status: 429 })
    );
    const session = createSession("error-test");
    const failForm = new FormData();
    failForm.append("file", new Blob(["audio"], { type: "audio/webm" }), "recording.webm");
    failForm.append("sessionId", session.sessionId);
    failForm.append("sessionState", JSON.stringify(session));

    const sttFailRes = await worker.fetch(
      new Request("https://example.com/api/turn", { method: "POST", body: failForm }),
      env
    );
    expect(sttFailRes.status).toBe(429);

    // 2. TTS failure preserves transcript and conversation state
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = getFetchUrl(input);
      if (url.endsWith("/chat/completions")) {
        return makeChatResponse({
          reply: "Thank you for speaking so gently with me, dear.",
          mood: "calm",
          trust: 4,
          consent: "hesitant",
          memory_updates: ["Spoke gently"],
          distress: false,
        });
      }
      if (url.endsWith("/audio/speech")) {
        return new Response("TTS service down", { status: 503 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const ttsFailTurn = await worker.fetch(
      new Request("https://example.com/api/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.sessionId,
          sessionState: session,
          text: "No rush at all Margaret, would you like a warm cup of tea first?",
        }),
      }),
      env
    );
    expect(ttsFailTurn.status).toBe(200);
    const body = (await ttsFailTurn.json()) as TurnResponse;
    expect(body.audioBase64).toBeNull();
    expect(body.ttsError).toBeTruthy();
    expect(body.session.transcript.length).toBe(2);
    expect(body.session.state.trust).toBe(4);
  });

  it("routes /api/* explicitly and falls back to ASSETS for frontend routes", async () => {
    const env = makeEnv("<html><body>Meet Margaret SPA</body></html>");

    const healthRes = await worker.fetch(
      new Request("https://example.com/api/health"),
      env
    );
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      ok: true,
      apiKeyConfigured: true,
      modelConfigured: true,
    });

    const missingApiRes = await worker.fetch(
      new Request("https://example.com/api/does-not-exist"),
      env
    );
    expect(missingApiRes.status).toBe(404);
    expect(missingApiRes.headers.get("content-type")).toContain("application/json");

    const spaRes = await worker.fetch(
      new Request("https://example.com/session/123"),
      env
    );
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("Meet Margaret SPA");
  });

  it("returns raw audio/wav from /api/tts and structured grounded feedback from /api/feedback", async () => {
    const env = makeEnv();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = getFetchUrl(input);
      if (url.endsWith("/audio/speech")) {
        return makeWavResponse();
      }
      if (url.endsWith("/chat/completions")) {
        return makeChatResponse(
          JSON.stringify({
            overall_score: 8,
            communication: {
              score: 9,
              summary: "Patient and warm tone.",
              evidence: ["No rush at all Margaret"],
            },
            consent: {
              score: 8,
              summary: "Respected refusal.",
              evidence: ["We can wait until you feel ready"],
            },
            dignity: {
              score: 8,
              summary: "Addressed comfort concerns respectfully.",
              evidence: ["I brought a warm towel"],
            },
            strengths: ["Showed patience and respected refusal"],
            improvements: ["Ask about preferred room temperature earlier"],
            evidence_quotes: ["No rush at all Margaret", "We can wait until you feel ready"],
            note: "Grounded in transcript.",
          }),
          180
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const ttsRes = await worker.fetch(
      new Request("https://example.com/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Oh dear, thank you." }),
      }),
      env
    );
    expect(ttsRes.status).toBe(200);
    expect(ttsRes.headers.get("content-type")).toBe("audio/wav");

    const session = createSession("fb-test");
    session.transcript = [
      {
        id: "1",
        speaker: "student",
        text: "No rush at all Margaret, I brought a warm towel. We can wait until you feel ready.",
        timestamp: new Date().toISOString(),
      },
      {
        id: "2",
        speaker: "margaret",
        text: "Thank you dear, that sounds much nicer.",
        timestamp: new Date().toISOString(),
      },
    ];

    const fbRes = await worker.fetch(
      new Request("https://example.com/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: session.sessionId, sessionState: session }),
      }),
      env
    );
    expect(fbRes.status).toBe(200);
    const fb = (await fbRes.json()) as {
      overall_score: number;
      communication: { score: number };
      evidence_quotes: string[];
    };
    expect(fb.overall_score).toBe(8);
    expect(fb.communication.score).toBe(9);
    expect(fb.evidence_quotes).toContain("No rush at all Margaret");
  });
});
