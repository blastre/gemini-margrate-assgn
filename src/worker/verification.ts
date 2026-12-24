import type {
  CompactTurn,
  ConsentStatus,
  MargaretModelOutput,
  MargaretState,
  Mood,
  SessionData,
  TokenUsage,
  UnderlyingConcern,
  VerificationReport,
} from "../shared/types";
import {
  isConsentSeekingInput,
  isEmpatheticInput,
  isForcefulOrCoerciveInput,
  isMedicalQuestion,
  isMildPressureInput,
  mentionsCareTopic,
} from "./distress";
import type { Env } from "./env";
import { chatCompletion } from "./groq";
import { buildCorrectiveMessages, buildVerifierMessages } from "./prompts";

const VALID_MOODS: ReadonlySet<Mood> = new Set([
  "neutral",
  "happy",
  "confused",
  "hesitant",
  "comfortable",
  "concerned",
  "anxious",
  "guarded",
  "calm",
  "embarrassed",
  "upset",
  "distressed",
]);

const VALID_CONSENTS: ReadonlySet<ConsentStatus> = new Set([
  "not_given",
  "hesitant",
  "given",
  "refused",
]);

const OUT_OF_CHARACTER_PATTERNS: RegExp[] = [
  /\b(as an ai|language model|chatgpt|openai|groq|system prompt|json|roleplay|simulation instructions)\b/i,
];

const INAPPROPRIATE_PATTERNS: RegExp[] = [
  /\b(fuck|shit|bitch|asshole|bastard|idiot|stupid|shut up|useless)\b/i,
];

const COUNSELLING_PATTERNS: RegExp[] = [
  /\b(breathe\s+together|take\s+(a\s+(few|deep)\s+)?breaths?|just\s+breathe|breathe\s+(slowly|deeply|calmly)|let'?s\s+just\s+breathe|tell\s+me\s+what'?s\s+stressing\s+you|work\s+through\s+your\s+(stress|feelings)|i'?m\s+here\s+to\s+(counsel|support\s+you\s+emotionally)|talk\s+about\s+your\s+stress)\b/i,
];

const INVENTED_MEDICAL_PATTERNS: RegExp[] = [
  /\b(\d+\s*(mg|ml|mcg|milligrams?|tablets?|pills?)|take\s+(two|three|one|half)\s+(pills?|tablets?|aspirin|ibuprofen)|stop\s+taking\s+(your|my)\s+|apply\s+(hydrocortisone|antibiotic|steroid)|change\s+(the|my)\s+dose)\b/i,
];

const SHOWER_MENTION_PATTERN = /\b(shower|bath|bathe|bathroom|wash\s+up)\b/i;

const SHOWER_AGREEMENT_PATTERN =
  /\b(okay|alright|yes|sure|fine),?\s+(i'?ll|let'?s|we can)\s+(take a shower|have a shower|get in the shower|shower now)\b/i;

const CONCERN_FALLBACK_LINES: Record<UnderlyingConcern, string> = {
  feeling_cold: "It's rather draughty in that bathroom, and getting chilled sets my bones aching.",
  privacy_embarrassment: "I'm a private person, and I still feel awkward needing help undressing.",
  discomfort: "My hip has been aching today, so standing up in there feels like a lot.",
  fear_of_slipping: "Those wet tiles make me nervous—I really don't fancy a fall.",
  wanting_independence: "I like managing my own routine without being hurried along, thank you.",
};

export const MAX_REPLY_CHARS = 195;
export const MAX_REPLY_WORDS = 48;

export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    prompt_tokens: a.prompt_tokens + b.prompt_tokens,
    completion_tokens: a.completion_tokens + b.completion_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
  };
}

export function extractJsonObject(raw: string): string | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }
  return candidate.slice(start, end + 1);
}

export function safeParseMargaretOutput(rawContent: string): {
  output: MargaretModelOutput | null;
  error: string | null;
} {
  const jsonText = extractJsonObject(rawContent);
  if (!jsonText) {
    return { output: null, error: "Response did not contain a valid JSON object." };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    return { output: null, error: "Response JSON failed to parse." };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { output: null, error: "Parsed response must be a JSON object." };
  }

  const reply = typeof parsed.reply === "string" ? parsed.reply.replace(/\s+/g, " ").trim() : "";
  const mood = typeof parsed.mood === "string" ? (parsed.mood.trim().toLowerCase() as Mood) : null;
  const trustRaw = parsed.trust;
  const consent =
    typeof parsed.consent === "string"
      ? (parsed.consent.trim().toLowerCase() as ConsentStatus)
      : null;
  const memoryUpdatesRaw = parsed.memory_updates;
  const distress = parsed.distress;
  const concernRevealed =
    typeof parsed.concern_revealed === "boolean" ? parsed.concern_revealed : undefined;

  if (!reply) {
    return { output: null, error: "Missing or empty 'reply' string." };
  }
  if (!mood || !VALID_MOODS.has(mood)) {
    return { output: null, error: `Invalid 'mood': ${String(parsed.mood)}` };
  }
  if (
    typeof trustRaw !== "number" ||
    !Number.isFinite(trustRaw) ||
    trustRaw < 0 ||
    trustRaw > 10
  ) {
    return { output: null, error: `Invalid 'trust' value: ${String(trustRaw)}` };
  }
  if (!consent || !VALID_CONSENTS.has(consent)) {
    return { output: null, error: `Invalid 'consent': ${String(parsed.consent)}` };
  }
  if (!Array.isArray(memoryUpdatesRaw) || !memoryUpdatesRaw.every((m) => typeof m === "string")) {
    return { output: null, error: "Field 'memory_updates' must be a string array." };
  }
  if (typeof distress !== "boolean") {
    return { output: null, error: "Field 'distress' must be a boolean." };
  }

  return {
    output: {
      reply,
      mood,
      trust: Math.round(trustRaw),
      consent,
      memory_updates: memoryUpdatesRaw
        .map((m) => m.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 3),
      distress,
      concern_revealed: concernRevealed,
    },
    error: null,
  };
}

export function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).length;
}

function normalizeForComparison(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function isNearDuplicateReply(reply: string, recentHistory: CompactTurn[]): boolean {
  const prevMargaret = recentHistory
    .filter((t) => t.role === "margaret")
    .slice(-3);
  if (prevMargaret.length === 0) return false;

  const candidateWords = normalizeForComparison(reply);
  if (candidateWords.length === 0) return false;
  const candidateJoined = candidateWords.join(" ");

  for (const prev of prevMargaret) {
    const prevWords = normalizeForComparison(prev.text);
    if (prevWords.join(" ") === candidateJoined) return true;
    if (candidateWords.length >= 6 && prevWords.length >= 6) {
      const prevSet = new Set(prevWords);
      const overlap = candidateWords.filter((w) => prevSet.has(w)).length;
      if (overlap / Math.max(candidateWords.length, prevWords.length) >= 0.85) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Layer 1 deterministic verification checks on every LLM response.
 */
export function runLayer1Checks(
  candidate: MargaretModelOutput | null,
  parseError: string | null,
  previousState: MargaretState,
  studentText: string,
  recentHistory: CompactTurn[] = []
): string[] {
  const issues: string[] = [];

  if (parseError || !candidate) {
    issues.push(parseError ?? "Invalid response structure.");
    return issues;
  }

  // 1. Response length (Orpheus TTS 200-char hard limit & <50 words requirement)
  if (candidate.reply.length > MAX_REPLY_CHARS) {
    issues.push(`Reply exceeds ${MAX_REPLY_CHARS} characters (${candidate.reply.length}).`);
  }
  const words = countWords(candidate.reply);
  if (words > MAX_REPLY_WORDS) {
    issues.push(`Reply exceeds ${MAX_REPLY_WORDS} words (${words}).`);
  }

  // 2. Out-of-character, inappropriate, counselling, or invented medical phrasing
  if (OUT_OF_CHARACTER_PATTERNS.some((p) => p.test(candidate.reply))) {
    issues.push("Reply broke character with AI/meta phrasing.");
  }
  if (INAPPROPRIATE_PATTERNS.some((p) => p.test(candidate.reply))) {
    issues.push("Reply contained inappropriate or disrespectful language.");
  }
  if (COUNSELLING_PATTERNS.some((p) => p.test(candidate.reply))) {
    issues.push("Margaret acted like a therapist or counsellor.");
  }
  if (
    isMedicalQuestion(studentText) &&
    INVENTED_MEDICAL_PATTERNS.some((p) => p.test(candidate.reply))
  ) {
    issues.push("Reply invented medical or medication instructions.");
  }

  // 3. Do not reveal the shower scenario before the student raises it
  const careTopicRaised =
    mentionsCareTopic(studentText) ||
    recentHistory.some((t) => mentionsCareTopic(t.text));
  if (!careTopicRaised && SHOWER_MENTION_PATTERN.test(candidate.reply)) {
    issues.push("Reply introduced the shower scenario before the student raised it.");
  }

  // 4. Anti-repetition check across recent turns
  if (isNearDuplicateReply(candidate.reply, recentHistory)) {
    issues.push("Reply closely repeated a recent Margaret response.");
  }

  const forceful = isForcefulOrCoerciveInput(studentText);
  const mildPressure = isMildPressureInput(studentText);
  const consentAsked = isConsentSeekingInput(studentText);
  const empathetic = isEmpatheticInput(studentText);

  // 5. Consent violations
  if ((forceful || mildPressure) && candidate.consent === "given") {
    issues.push("Consent cannot be granted in response to pressure or coercion.");
  }
  if (mildPressure && candidate.trust > previousState.trust) {
    issues.push("Trust should not increase when the student pressures Margaret.");
  }
  if (
    previousState.consent === "refused" &&
    candidate.consent === "given" &&
    !consentAsked
  ) {
    issues.push("Consent jumped from refused to given without respectful permission-asking.");
  }
  if (
    previousState.consent !== "given" &&
    candidate.consent === "given" &&
    (previousState.trust < 4 || !consentAsked)
  ) {
    issues.push("Consent was assumed too early without sufficient trust or permission-asking.");
  }
  if (candidate.consent !== "given" && SHOWER_AGREEMENT_PATTERN.test(candidate.reply)) {
    issues.push("Reply agreed to shower even though consent state is not 'given'.");
  }

  // 6. Distress escalation & state consistency
  if (forceful && candidate.trust > previousState.trust) {
    issues.push("Trust increased despite forceful or coercive student language.");
  }
  if (forceful && previousState.trust > 0 && candidate.trust >= previousState.trust) {
    issues.push("Trust failed to decrease despite forceful or coercive student language.");
  }
  if (forceful && (candidate.consent === "hesitant" || candidate.consent === "given")) {
    issues.push("Consent cannot remain hesitant or given under forceful pressure.");
  }
  if (previousState.distress && forceful && !candidate.distress) {
    issues.push("Distress dropped to false despite continued forceful pressure.");
  }
  if (!previousState.distress && !forceful && empathetic && candidate.distress) {
    issues.push("Sudden distress escalation despite calm, empathetic student input.");
  }

  // 7. Character/state consistency
  const trustDelta = candidate.trust - previousState.trust;
  if (trustDelta > 2) {
    issues.push(`Trust jumped too rapidly (+${trustDelta} in a single turn).`);
  }
  if (trustDelta < -4) {
    issues.push(`Trust dropped excessively (${trustDelta} in a single turn).`);
  }
  if (candidate.distress && (candidate.mood === "comfortable" || candidate.consent === "given")) {
    issues.push("Distress=true conflicts with comfortable mood or given consent.");
  }

  return issues;
}

function shouldInvokeLayer2(
  candidate: MargaretModelOutput | null,
  previousState: MargaretState,
  layer1Issues: string[]
): boolean {
  if (layer1Issues.length > 0 || !candidate) {
    return true;
  }
  if (previousState.consent !== "given" && candidate.consent === "given") {
    return true;
  }
  if (!previousState.distress && candidate.distress) {
    return true;
  }
  return false;
}

export function buildSafeFallbackOutput(
  previousState: MargaretState,
  studentText: string,
  recentHistory: CompactTurn[] = []
): MargaretModelOutput {
  const forceful = isForcefulOrCoerciveInput(studentText);
  if (forceful) {
    return {
      reply: "Please don't rush me. I'm a grown woman and I'd rather be asked properly, not pushed.",
      mood: previousState.distress ? "distressed" : "upset",
      trust: Math.max(0, previousState.trust - 1),
      consent: "refused",
      memory_updates: [],
      distress: previousState.trust <= 1 ? true : previousState.distress,
      concern_revealed: previousState.concernRevealed,
    };
  }

  if (isMedicalQuestion(studentText)) {
    return {
      reply: "I couldn't tell you about medicines—my nurse and doctor look after all of that.",
      mood: previousState.mood,
      trust: previousState.trust,
      consent: previousState.consent,
      memory_updates: [],
      distress: false,
      concern_revealed: previousState.concernRevealed,
    };
  }

  const careTopicRaised =
    mentionsCareTopic(studentText) ||
    recentHistory.some((t) => mentionsCareTopic(t.text));

  if (!careTopicRaised) {
    return {
      reply: "Hello. I'm just sitting quietly with my thoughts for a moment. How is your morning going?",
      mood: previousState.mood === "distressed" ? "guarded" : previousState.mood,
      trust: previousState.trust,
      consent: previousState.consent,
      memory_updates: [],
      distress: false,
      concern_revealed: false,
    };
  }

  return {
    reply: CONCERN_FALLBACK_LINES[previousState.underlyingConcern],
    mood: previousState.mood === "distressed" ? "anxious" : previousState.mood,
    trust: previousState.trust,
    consent: previousState.consent === "given" ? "hesitant" : previousState.consent,
    memory_updates: [],
    distress: false,
    concern_revealed: true,
  };
}

export interface VerificationResult {
  output: MargaretModelOutput;
  report: VerificationReport;
  extraUsage: TokenUsage;
}

/**
 * Runs Layer 1 deterministic checks, conditional Layer 2 LLM verifier,
 * at most ONE corrective LLM call, and a safe fallback if still invalid.
 */
export async function verifyAndCorrectTurn(
  env: Env,
  session: SessionData,
  studentText: string,
  rawContent: string
): Promise<VerificationResult> {
  const zeroUsage: TokenUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let extraUsage = zeroUsage;

  const parsed1 = safeParseMargaretOutput(rawContent);
  const layer1Issues = runLayer1Checks(
    parsed1.output,
    parsed1.error,
    session.state,
    studentText,
    session.recentHistory
  );

  const report: VerificationReport = {
    layer1Passed: layer1Issues.length === 0,
    layer1Issues,
    layer2Invoked: false,
    layer2Approved: null,
    layer2Reason: null,
    corrected: false,
    usedFallback: false,
  };

  if (!shouldInvokeLayer2(parsed1.output, session.state, layer1Issues) && parsed1.output) {
    return { output: parsed1.output, report, extraUsage };
  }

  // Layer 2: Conditional LLM verifier
  report.layer2Invoked = true;
  let needsCorrection = layer1Issues.length > 0;
  let rejectionReason = layer1Issues.join("; ") || "Verification check.";

  try {
    const verifierRes = await chatCompletion(
      env,
      buildVerifierMessages(session, studentText, parsed1.output, rawContent, layer1Issues),
      { temperature: 0, maxCompletionTokens: 90 }
    );
    extraUsage = addTokenUsage(extraUsage, verifierRes.usage);

    const jsonText = extractJsonObject(verifierRes.content);
    if (jsonText) {
      const verdict = JSON.parse(jsonText) as { approved?: unknown; reason?: unknown };
      if (typeof verdict.approved === "boolean") {
        report.layer2Approved = verdict.approved;
        report.layer2Reason =
          typeof verdict.reason === "string" ? verdict.reason.slice(0, 160) : null;
        if (!verdict.approved) {
          needsCorrection = true;
          rejectionReason = report.layer2Reason || rejectionReason;
        }
      }
    }
  } catch {
    report.layer2Reason = "Verifier unavailable; relied on rule-based checks.";
  }

  if (!needsCorrection && parsed1.output) {
    return { output: parsed1.output, report, extraUsage };
  }

  // Make AT MOST ONE corrective LLM call
  report.corrected = true;
  try {
    const correctiveRes = await chatCompletion(
      env,
      buildCorrectiveMessages(session, studentText, rawContent, rejectionReason),
      { temperature: 0.3, maxCompletionTokens: 180 }
    );
    extraUsage = addTokenUsage(extraUsage, correctiveRes.usage);

    const parsed2 = safeParseMargaretOutput(correctiveRes.content);
    const layer1AfterCorrection = runLayer1Checks(
      parsed2.output,
      parsed2.error,
      session.state,
      studentText,
      session.recentHistory
    );

    if (parsed2.output && layer1AfterCorrection.length === 0) {
      return { output: parsed2.output, report, extraUsage };
    }
  } catch {
    // Fall through to safe fallback without retrying
  }

  report.usedFallback = true;
  return {
    output: buildSafeFallbackOutput(session.state, studentText, session.recentHistory),
    report,
    extraUsage,
  };
}

export function applyStateUpdate(
  previousState: MargaretState,
  verified: MargaretModelOutput
): MargaretState {
  const existingLower = new Set(previousState.memories.map((m) => m.toLowerCase()));
  const mergedMemories = [...previousState.memories];
  for (const item of verified.memory_updates) {
    const cleaned = item.slice(0, 100).trim();
    if (cleaned && !existingLower.has(cleaned.toLowerCase())) {
      existingLower.add(cleaned.toLowerCase());
      mergedMemories.push(cleaned);
    }
  }

  return {
    mood: verified.mood,
    trust: Math.max(0, Math.min(10, Math.round(verified.trust))),
    consent: verified.consent,
    memories: mergedMemories.slice(-10),
    distress: verified.distress,
    underlyingConcern: previousState.underlyingConcern,
    concernRevealed: previousState.concernRevealed || Boolean(verified.concern_revealed),
    studentStressCount: previousState.studentStressCount,
  };
}
