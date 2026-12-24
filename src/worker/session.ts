import type {
  CompactTurn,
  ConsentStatus,
  MargaretState,
  Mood,
  SessionData,
  TranscriptEntry,
  UnderlyingConcern,
} from "../shared/types";

const STARTING_MOODS: readonly Mood[] = ["guarded", "anxious", "calm"];

const UNDERLYING_CONCERNS: readonly UnderlyingConcern[] = [
  "feeling_cold",
  "privacy_embarrassment",
  "discomfort",
  "fear_of_slipping",
  "wanting_independence",
];

const PERSONAL_MEMORY_POOL: readonly string[] = [
  "Enjoys tending to yellow roses in the courtyard",
  "Grandson Leo visits on Sunday afternoons",
  "Prefers Earl Grey tea in her blue mug",
  "Used to teach piano to neighbourhood children",
  "Dislikes being called 'sweetie' or spoken to like a child",
];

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

const VALID_CONCERNS: ReadonlySet<UnderlyingConcern> = new Set(UNDERLYING_CONCERNS);

function pickRandomIndex(length: number): number {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0] % length;
}

function pickInitialMemories(): string[] {
  const firstIdx = pickRandomIndex(PERSONAL_MEMORY_POOL.length);
  const secondIdx = (firstIdx + 1 + pickRandomIndex(PERSONAL_MEMORY_POOL.length - 1)) % PERSONAL_MEMORY_POOL.length;
  return [PERSONAL_MEMORY_POOL[firstIdx], PERSONAL_MEMORY_POOL[secondIdx]];
}

export function createInitialMargaretState(): MargaretState {
  const startingMood = STARTING_MOODS[pickRandomIndex(STARTING_MOODS.length)];
  const startingTrust = startingMood === "calm" ? 3 : 2;

  return {
    mood: startingMood,
    trust: startingTrust,
    consent: "not_given",
    memories: pickInitialMemories(),
    distress: false,
    underlyingConcern: UNDERLYING_CONCERNS[pickRandomIndex(UNDERLYING_CONCERNS.length)],
    concernRevealed: false,
    studentStressCount: 0,
  };
}

export function createSession(sessionId?: string): SessionData {
  const id = sessionId?.trim() || crypto.randomUUID();
  return {
    sessionId: id,
    state: createInitialMargaretState(),
    recentHistory: [],
    transcript: [],
    terminated: false,
    terminationReason: null,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    turnCount: 0,
  };
}

function isValidTranscriptEntry(entry: unknown): entry is TranscriptEntry {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    (e.speaker === "student" || e.speaker === "margaret" || e.speaker === "system") &&
    typeof e.text === "string" &&
    typeof e.timestamp === "string"
  );
}

function sanitizeIncomingSession(raw: unknown): SessionData | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sessionId !== "string" || !obj.sessionId.trim()) return null;

  const st = obj.state as Record<string, unknown> | undefined;
  if (!st || typeof st !== "object") return null;

  const base = createInitialMargaretState();
  const moodCandidate = typeof st.mood === "string" ? (st.mood as Mood) : base.mood;
  const consentCandidate =
    typeof st.consent === "string" ? (st.consent as ConsentStatus) : base.consent;
  const concernCandidate =
    typeof st.underlyingConcern === "string"
      ? (st.underlyingConcern as UnderlyingConcern)
      : base.underlyingConcern;

  const state: MargaretState = {
    mood: VALID_MOODS.has(moodCandidate) ? moodCandidate : base.mood,
    trust:
      typeof st.trust === "number" && Number.isFinite(st.trust)
        ? Math.max(0, Math.min(10, Math.round(st.trust)))
        : base.trust,
    consent: VALID_CONSENTS.has(consentCandidate) ? consentCandidate : base.consent,
    memories: Array.isArray(st.memories)
      ? st.memories.filter((m): m is string => typeof m === "string").slice(-10)
      : base.memories,
    distress: typeof st.distress === "boolean" ? st.distress : false,
    underlyingConcern: VALID_CONCERNS.has(concernCandidate)
      ? concernCandidate
      : base.underlyingConcern,
    concernRevealed:
      typeof st.concernRevealed === "boolean" ? st.concernRevealed : false,
    studentStressCount:
      typeof st.studentStressCount === "number" && Number.isFinite(st.studentStressCount)
        ? Math.max(0, Math.floor(st.studentStressCount))
        : 0,
  };

  const recentHistory: CompactTurn[] = Array.isArray(obj.recentHistory)
    ? obj.recentHistory
        .filter(
          (t): t is CompactTurn =>
            Boolean(t) &&
            typeof t === "object" &&
            ((t as CompactTurn).role === "student" || (t as CompactTurn).role === "margaret") &&
            typeof (t as CompactTurn).text === "string"
        )
        .slice(-6)
    : [];

  const transcript: TranscriptEntry[] = Array.isArray(obj.transcript)
    ? obj.transcript.filter(isValidTranscriptEntry).slice(-60)
    : [];

  const usageRaw = obj.usage as Record<string, unknown> | undefined;
  return {
    sessionId: obj.sessionId.trim(),
    state,
    recentHistory,
    transcript,
    terminated: Boolean(obj.terminated),
    terminationReason:
      typeof obj.terminationReason === "string" ? obj.terminationReason : null,
    usage: {
      prompt_tokens: Number(usageRaw?.prompt_tokens ?? 0) || 0,
      completion_tokens: Number(usageRaw?.completion_tokens ?? 0) || 0,
      total_tokens: Number(usageRaw?.total_tokens ?? 0) || 0,
    },
    turnCount:
      typeof obj.turnCount === "number" && Number.isFinite(obj.turnCount)
        ? Math.max(0, Math.floor(obj.turnCount))
        : 0,
  };
}

/**
 * Resolves session purely from the validated request snapshot (stateless across Worker isolates).
 * Creates a fresh session if no valid snapshot is provided.
 */
export function resolveSession(
  sessionId?: string | null,
  clientSnapshot?: unknown
): SessionData {
  const fromClient = sanitizeIncomingSession(clientSnapshot);
  if (fromClient) {
    return fromClient;
  }
  return createSession(sessionId ?? undefined);
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
