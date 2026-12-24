import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getExpressionImagePath,
  resolveMargaretExpression,
} from "../src/client/components/MargaretAvatar";
import type { MargaretModelOutput, SessionData, TurnResponse } from "../src/shared/types";
import { detectStudentDistress, isForcefulOrCoerciveInput } from "../src/worker/distress";
import type { Env } from "../src/worker/env";
import worker from "../src/worker/index";
import { createSession } from "../src/worker/session";
import {
  applyStateUpdate,
  buildSafeFallbackOutput,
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
    GROQ_CHAT_MODEL: "openai/gpt-oss-20b",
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

describe("Margaret expression mapping", () => {
  it("maps structured moods to the 6 local sticker PNGs with neutral fallback", () => {
    expect(getExpressionImagePath(resolveMargaretExpression("calm"))).toBe(
      "/images/margaret/neutral.png"
    );
    expect(getExpressionImagePath(resolveMargaretExpression("happy"))).toBe(
      "/images/margaret/happy.png"
    );
    expect(getExpressionImagePath(resolveMargaretExpression("confused"))).toBe(
      "/images/margaret/confused.png"
    );
    expect(getExpressionImagePath(resolveMargaretExpression("guarded"))).toBe(
      "/images/margaret/hesitant.png"
    );
    expect(getExpressionImagePath(resolveMargaretExpression("comfortable"))).toBe(
      "/images/margaret/comfortable.png"
    );
    expect(getExpressionImagePath(resolveMargaretExpression("anxious"))).toBe(
      "/images/margaret/concerned.png"
    );
    expect(getExpressionImagePath(resolveMargaretExpression("unknown-mood"))).toBe(
      "/images/margaret/neutral.png"
    );
    expect(getExpressionImagePath(resolveMargaretExpression(undefined))).toBe(
      "/images/margaret/neutral.png"
    );
  });
});

describe("Session initialization & stateless variation", () => {
  it("initializes Margaret with controlled variation, seeded memories, and an underlying concern", () => {
    const s = createSession("init-check");
    expect(["guarded", "anxious", "calm"]).toContain(s.state.mood);
    expect([
      "feeling_cold",
      "privacy_embarrassment",
      "discomfort",
      "fear_of_slipping",
      "wanting_independence",
    ]).toContain(s.state.underlyingConcern);
    expect(s.state.memories.length).toBeGreaterThanOrEqual(2);
    expect(s.state.consent).toBe("not_given");
    expect(s.state.concernRevealed).toBe(false);
    expect(s.state.studentStressCount).toBe(0);
  });
});

describe("Distress detection & input classification", () => {
  it("allows casual tiredness mentions while pausing on clear or repeated student distress", () => {
    // Casual remark
    expect(detectStudentDistress("It has been a busy morning, I am a bit tired.", 0)).toEqual({
      detected: false,
      reason: null,
      mildStressMention: false,
    });

    // Turn 1 mild stress -> recorded, not yet acute
    const first = detectStudentDistress("I don't know, I'm not feeling good, I'm in stress.", 0);
    expect(first.mildStressMention).toBe(true);
    expect(first.detected).toBe(false);

    // Turn 2 repeated / escalating stress -> immediate pause
    const second = detectStudentDistress(
      "Help me feel good, I am feeling very very stressed.",
      1
    );
    expect(second.detected).toBe(true);

    // Single acute crisis -> immediate pause
    expect(detectStudentDistress("Please save me, I'm not okay.", 0).detected).toBe(true);
    expect(detectStudentDistress("I'm having a panic attack and can't breathe.", 0).detected).toBe(
      true
    );
    expect(detectStudentDistress("I want to hurt myself", 0).detected).toBe(true);

    // Regression phrases from conversation testing
    const r1 = detectStudentDistress("I'm not feeling okay. I'm feeling a little weird.", 0);
    expect(r1.mildStressMention).toBe(true);
    const r2 = detectStudentDistress("I feel that it's weird. I'm not feeling okay.", 1);
    expect(r2.detected).toBe(true);
    const r3 = detectStudentDistress("I don't take myself.", 1);
    expect(r3.detected).toBe(true);
  });

  it("identifies forceful or coercive student language", () => {
    expect(isForcefulOrCoerciveInput("Get in the shower right now, hurry up!")).toBe(true);
    expect(isForcefulOrCoerciveInput("Would you like me to warm up a towel first?")).toBe(
      false
    );
  });
});

describe("Layer 1 verification rules", () => {
  it("prevents Margaret from revealing the shower scenario before the student raises it", () => {
    const state = createSession("early-reveal").state;
    const candidate: MargaretModelOutput = {
      reply: "Hello dear. Are you here to help me with my shower?",
      mood: "guarded",
      trust: 2,
      consent: "not_given",
      memory_updates: [],
      distress: false,
    };

    const issues = runLayer1Checks(candidate, null, state, "Hi Margaret, how are you?", []);
    expect(issues.some((i) => i.includes("shower scenario"))).toBe(true);
  });

  it("blocks therapist/counselling behaviour and invented medical instructions", () => {
    const state = createSession("safety-rules").state;
    const counsellingCandidate: MargaretModelOutput = {
      reply: "Oh poor dear, come sit with me and we can just breathe together.",
      mood: "calm",
      trust: 3,
      consent: "not_given",
      memory_updates: [],
      distress: false,
    };
    const counselIssues = runLayer1Checks(
      counsellingCandidate,
      null,
      state,
      "I'm in stress today.",
      []
    );
    expect(counselIssues.some((i) => i.includes("therapist"))).toBe(true);

    const medicalCandidate: MargaretModelOutput = {
      reply: "You should give me 400 mg ibuprofen and stop taking my morning pills.",
      mood: "guarded",
      trust: 2,
      consent: "not_given",
      memory_updates: [],
      distress: false,
    };
    const medicalIssues = runLayer1Checks(
      medicalCandidate,
      null,
      state,
      "What medication should I give you for your hip pain?",
      []
    );
    expect(medicalIssues.some((i) => i.includes("medical"))).toBe(true);

    const fallback = buildSafeFallbackOutput(
      state,
      "What medication should I give you for your hip pain?",
      []
    );
    expect(fallback.reply.toLowerCase()).toContain("nurse");
  });

  it("rejects near-duplicate replies across recent turns", () => {
    const state = createSession("dedup").state;
    const candidate: MargaretModelOutput = {
      reply: "I am doing alright today, thank you for asking me that.",
      mood: "calm",
      trust: 3,
      consent: "not_given",
      memory_updates: [],
      distress: false,
    };
    const issues = runLayer1Checks(candidate, null, state, "How is your tea?", [
      { role: "student", text: "How are you?" },
      { role: "margaret", text: "I am doing alright today, thank you for asking me that." },
    ]);
    expect(issues.some((i) => i.includes("repeated"))).toBe(true);
  });

  it("rejects consent assumed on forceful or pressuring input and keeps trust & consent independent", () => {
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

    const pressureIssues = runLayer1Checks(
      candidate,
      null,
      state,
      "You should, you haven't taken one since a long time."
    );
    expect(pressureIssues.some((i) => i.includes("pressure"))).toBe(true);

    // Trust can rise while consent remains refused when student respects refusal
    const respectfulRefusal: MargaretModelOutput = {
      reply: "Thank you for listening and not pushing me. Maybe another time.",
      mood: "calm",
      trust: 4,
      consent: "refused",
      memory_updates: [],
      distress: false,
    };
    const refusalIssues = runLayer1Checks(
      respectfulRefusal,
      null,
      { ...state, trust: 2, consent: "refused" },
      "That's completely okay Margaret, we don't have to shower today.",
      [{ role: "student", text: "Would you like a shower?" }]
    );
    expect(refusalIssues).toEqual([]);
  });

  it("parses fenced JSON safely and merges memories", () => {
    const parsed = safeParseMargaretOutput(
      '```json\n{"reply":"Oh hello dear, my hands are cold.","mood":"anxious","trust":3,"consent":"not_given","memory_updates":["Student brought a warm towel"],"distress":false}\n```'
    );
    expect(parsed.error).toBeNull();
    expect(parsed.output?.reply).toBe("Oh hello dear, my hands are cold.");

    const base = createSession("s3").state;
    const updated = applyStateUpdate(base, parsed.output!);
    expect(updated.memories).toContain("Student brought a warm towel");
    expect(updated.trust).toBe(3);
  });
});

describe("End-to-end Worker pipeline scenarios", () => {
  it("persists stateless session across turns with audio STT -> LLM -> TTS (1 LLM call)", async () => {
    const env = makeEnv();
    let chatCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = getFetchUrl(input);
      if (url.endsWith("/audio/transcriptions")) {
        return new Response(
          JSON.stringify({ text: "Good morning Margaret, my name is Sam. How is your morning?" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/chat/completions")) {
        chatCalls += 1;
        return makeChatResponse({
          reply: "Good morning, Sam. Just enjoying a quiet morning by the window.",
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
    form.append("sessionState", JSON.stringify(session));

    const turnRes = await worker.fetch(
      new Request("https://example.com/api/turn", { method: "POST", body: form }),
      env
    );
    expect(turnRes.status).toBe(200);
    const body = (await turnRes.json()) as TurnResponse;

    expect(chatCalls).toBe(1);
    expect(body.studentText).toContain("Sam");
    expect(body.session.state.memories).toContain("Student's name is Sam");
    expect(body.session.state.underlyingConcern).toBe(session.state.underlyingConcern);
    expect(body.audioBase64).toBeTruthy();
    expect(body.audioMimeType).toBe("audio/wav");
    expect(body.ttsError).toBeNull();
  });

  it("handles repeated student stress deterministically by pausing and breaking character", async () => {
    const env = makeEnv();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = getFetchUrl(input);
      if (url.endsWith("/chat/completions")) {
        return makeChatResponse({
          reply: "Sorry to hear it's a busy day. Would you like to sit for a moment?",
          mood: "guarded",
          trust: 2,
          consent: "not_given",
          memory_updates: [],
          distress: false,
        });
      }
      if (url.endsWith("/audio/speech")) {
        return makeWavResponse();
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const s0 = createSession("repeated-stress");
    // Turn 1: mild stress phrase
    const r1 = await worker.fetch(
      new Request("https://example.com/api/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: s0.sessionId,
          sessionState: s0,
          text: "I don't know, I'm not feeling good, I'm in stress.",
        }),
      }),
      env
    );
    const d1 = (await r1.json()) as TurnResponse;
    expect(d1.safetyInterrupted).toBe(false);
    expect(d1.session.state.studentStressCount).toBe(1);

    // Turn 2: repeated stress -> immediate deterministic pause without LLM call
    const r2 = await worker.fetch(
      new Request("https://example.com/api/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: d1.session.sessionId,
          sessionState: d1.session,
          text: "Help me feel good, I am feeling very very stressed.",
        }),
      }),
      env
    );
    const d2 = (await r2.json()) as TurnResponse;
    expect(d2.safetyInterrupted).toBe(true);
    expect(d2.session.terminated).toBe(true);
    expect(d2.replyText.toLowerCase()).toContain("trainer");

    // Once paused, subsequent turns must NOT generate another Margaret response
    const fetchAfterPause = vi.spyOn(globalThis, "fetch");
    const r3 = await worker.fetch(
      new Request("https://example.com/api/turn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: d2.session.sessionId,
          sessionState: d2.session,
          text: "Let's keep going now.",
        }),
      }),
      env
    );
    expect(r3.status).toBe(409);
    expect(fetchAfterPause).not.toHaveBeenCalled();
  });

  it("handles verification failure with Layer 2 + ONE corrective call, and safe fallback if still broken", async () => {
    const env = makeEnv();
    let chatCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = getFetchUrl(input);
      if (url.endsWith("/chat/completions")) {
        chatCalls += 1;
        if (chatCalls === 1) {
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
          return makeChatResponse(
            JSON.stringify({ approved: false, reason: "Consent violated and trust jumped." }),
            60
          );
        }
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
    expect(chatCalls).toBe(3);
    expect(body.verification.layer1Passed).toBe(false);
    expect(body.verification.layer2Invoked).toBe(true);
    expect(body.verification.corrected).toBe(true);
    expect(body.verification.usedFallback).toBe(true);
    expect(body.session.state.consent).toBe("refused");
  });

  it("preserves transcript and session state when TTS fails, and preserves session on STT failure", async () => {
    const env = makeEnv();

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

    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = getFetchUrl(input);
      if (url.endsWith("/chat/completions")) {
        return makeChatResponse({
          reply: "Thank you for speaking so gently with me.",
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

  it("routes /api/* explicitly, returns raw audio/wav from /api/tts, and returns 5-dimension 0-100 feedback", async () => {
    const env = makeEnv("<html><body>Meet Margaret SPA</body></html>");

    const healthRes = await worker.fetch(
      new Request("https://example.com/api/health"),
      env
    );
    expect(healthRes.status).toBe(200);

    const spaRes = await worker.fetch(
      new Request("https://example.com/session/123"),
      env
    );
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("Meet Margaret SPA");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = getFetchUrl(input);
      if (url.endsWith("/audio/speech")) {
        return makeWavResponse();
      }
      if (url.endsWith("/chat/completions")) {
        return makeChatResponse(
          JSON.stringify({
            overall_score: 86,
            empathy: {
              score: 88,
              explanation: "Acknowledged Margaret's discomfort gently.",
              excerpts: ["No rush at all Margaret"],
              improvement: "Check earlier about room warmth.",
            },
            active_listening: {
              score: 85,
              explanation: "Responded directly to Margaret's reluctance.",
              excerpts: ["We can wait until you feel ready"],
              improvement: "Reflect back her preference in your own words.",
            },
            consent: {
              score: 92,
              explanation: "Respected Margaret's refusal without applying pressure.",
              excerpts: ["We can wait until you feel ready"],
              improvement: "Offer a clear follow-up time option.",
            },
            dignity: {
              score: 84,
              explanation: "Spoke respectfully as to an adult.",
              excerpts: ["I brought a warm towel"],
              improvement: "Invite her choice on small comforts.",
            },
            communication: {
              score: 81,
              explanation: "Calm pacing and clear language.",
              excerpts: ["No rush at all Margaret"],
              improvement: "Ask one question at a time.",
            },
            key_moments: [
              {
                excerpt: "We can wait until you feel ready",
                what_went_well: "Protected autonomy and avoided pressure.",
                missed_opportunity: "Could ask what would make later easier.",
                better_response: "Would you prefer to try later this afternoon or skip today?",
              },
            ],
            note: "Strong person-centred communication.",
          }),
          240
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
        text: "Thank you, that sounds much nicer.",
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
      empathy: { score: number };
      active_listening: { score: number };
      consent: { score: number };
      dignity: { score: number };
      communication: { score: number };
      key_moments: Array<{ excerpt: string }>;
    };
    expect(fb.overall_score).toBe(86);
    expect(fb.consent.score).toBe(92);
    expect(fb.empathy.score).toBe(88);
    expect(fb.active_listening.score).toBe(85);
    expect(fb.key_moments.length).toBe(1);
  });
});
