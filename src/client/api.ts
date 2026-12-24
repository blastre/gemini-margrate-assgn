import type { SessionData, SimulationFeedback, TurnResponse } from "../shared/types";

const SESSION_STORAGE_KEY = "meet_margaret_session_v1";

export function loadSavedSession(): SessionData | null {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as SessionData;
  } catch {
    return null;
  }
}

export function saveSessionLocally(session: SessionData): void {
  try {
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearSavedSession(): void {
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    return data.error || fallback;
  } catch {
    return fallback;
  }
}

export async function startSession(): Promise<SessionData> {
  const res = await fetch("/api/session/start", { method: "POST" });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Failed to start session."));
  }
  const session = (await res.json()) as SessionData;
  saveSessionLocally(session);
  return session;
}

export async function submitAudioTurn(
  session: SessionData,
  audioBlob: Blob
): Promise<TurnResponse> {
  const form = new FormData();
  form.append("file", audioBlob, "recording.webm");
  form.append("sessionId", session.sessionId);
  form.append("sessionState", JSON.stringify(session));

  const res = await fetch("/api/turn", {
    method: "POST",
    body: form,
  });

  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Failed to process voice turn."));
  }

  const data = (await res.json()) as TurnResponse;
  saveSessionLocally(data.session);
  return data;
}

export async function submitTextTurn(
  session: SessionData,
  text: string
): Promise<TurnResponse> {
  const res = await fetch("/api/turn", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: session.sessionId,
      sessionState: session,
      text,
    }),
  });

  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Failed to process message."));
  }

  const data = (await res.json()) as TurnResponse;
  saveSessionLocally(data.session);
  return data;
}

export async function fetchTtsAudio(text: string): Promise<Blob> {
  const res = await fetch("/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });

  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Voice synthesis unavailable."));
  }

  return await res.blob();
}

export async function requestFeedback(session: SessionData): Promise<SimulationFeedback> {
  const res = await fetch("/api/feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: session.sessionId,
      sessionState: session,
    }),
  });

  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Failed to generate simulation feedback."));
  }

  return (await res.json()) as SimulationFeedback;
}
