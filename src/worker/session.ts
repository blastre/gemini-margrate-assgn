import type {
  CompactTurn,
  MargaretState,
  SessionData,
  TranscriptEntry,
} from "../shared/types";

const MAX_IN_MEMORY_SESSIONS = 200;
const sessionStore = new Map<string, SessionData>();

export function createInitialMargaretState(): MargaretState {
  return {
    mood: "anxious",
    trust: 2,
    consent: "not_given",
    memories: [],
    distress: false,
  };
}

export function createSession(sessionId?: string): SessionData {
  const id = sessionId?.trim() || crypto.randomUUID();
  const session: SessionData = {
    sessionId: id,
    state: createInitialMargaretState(),
    recentHistory: [],
    transcript: [],
    terminated: false,
    terminationReason: null,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    turnCount: 0,
  };
  saveSession(session);
  return session;
}

export function saveSession(session: SessionData): void {
  if (sessionStore.size >= MAX_IN_MEMORY_SESSIONS && !sessionStore.has(session.sessionId)) {
    const oldestKey = sessionStore.keys().next().value;
    if (oldestKey) sessionStore.delete(oldestKey);
  }
  sessionStore.set(session.sessionId, session);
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
  const state: MargaretState = {
    mood: typeof st.mood === "string" ? (st.mood as MargaretState["mood"]) : base.mood,
    trust:
      typeof st.trust === "number" && Number.isFinite(st.trust)
        ? Math.max(0, Math.min(10, Math.round(st.trust)))
        : base.trust,
    consent:
      typeof st.consent === "string"
        ? (st.consent as MargaretState["consent"])
        : base.consent,
    memories: Array.isArray(st.memories)
      ? st.memories.filter((m): m is string => typeof m === "string").slice(-8)
      : [],
    distress: typeof st.distress === "boolean" ? st.distress : false,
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
 * Resolves session from Worker memory or validated client snapshot (for multi-isolate persistence).
 */
export function resolveSession(
  sessionId?: string | null,
  clientSnapshot?: unknown
): SessionData {
  const fromMemory = sessionId ? sessionStore.get(sessionId) : undefined;
  const fromClient = sanitizeIncomingSession(clientSnapshot);

  if (fromMemory && fromClient) {
    return fromMemory.turnCount >= fromClient.turnCount ? fromMemory : fromClient;
  }
  if (fromMemory) return fromMemory;
  if (fromClient) {
    saveSession(fromClient);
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
