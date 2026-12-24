import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionData, SimulationFeedback, TurnResponse } from "../shared/types";
import {
  clearSavedSession,
  fetchTtsAudio,
  loadSavedSession,
  requestFeedback,
  startSession,
  submitAudioTurn,
  submitTextTurn,
} from "./api";
import { useVoiceRecorder } from "./hooks/useVoiceRecorder";

type Screen = "welcome" | "conversation" | "feedback";
type ActivityPhase = "idle" | "listening" | "processing" | "speaking";

function base64ToWavBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || "audio/wav" });
}

export function App() {
  const [screen, setScreen] = useState<Screen>("welcome");
  const [session, setSession] = useState<SessionData | null>(null);
  const [savedSession, setSavedSession] = useState<SessionData | null>(() =>
    loadSavedSession()
  );
  const [phase, setPhase] = useState<ActivityPhase>("idle");
  const [autoStopOnPause, setAutoStopOnPause] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [ttsNotice, setTtsNotice] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<SimulationFeedback | null>(null);
  const [feedbackLoading, setFeedbackLoading] = useState(false);
  const [textInput, setTextInput] = useState("");
  const [showTextFallback, setShowTextFallback] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  const stopPlayback = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    setPhase((prev) => (prev === "speaking" ? "idle" : prev));
  }, []);

  const playAudioBlob = useCallback(
    (blob: Blob) => {
      stopPlayback();
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      setPhase("speaking");

      const finish = () => {
        if (audioUrlRef.current === url) {
          URL.revokeObjectURL(url);
          audioUrlRef.current = null;
        }
        if (audioRef.current === audio) {
          audioRef.current = null;
        }
        setPhase("idle");
      };

      audio.onended = finish;
      audio.onerror = () => {
        finish();
        setTtsNotice("Audio playback failed in browser, but Margaret's reply is saved above.");
      };
      audio.play().catch(() => {
        finish();
        setTtsNotice("Autoplay was blocked by the browser. Click 'Play voice' on Margaret's message.");
      });
    },
    [stopPlayback]
  );

  useEffect(() => {
    return () => stopPlayback();
  }, [stopPlayback]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [session?.transcript.length]);

  const handleTurnResult = useCallback(
    (result: TurnResponse) => {
      setSession(result.session);
      setSavedSession(result.session);

      if (result.ttsError) {
        setTtsNotice(`Voice audio unavailable (${result.ttsError}). Transcript was saved.`);
      } else {
        setTtsNotice(null);
      }

      if (result.audioBase64 && result.audioMimeType) {
        const blob = base64ToWavBlob(result.audioBase64, result.audioMimeType);
        playAudioBlob(blob);
      } else {
        setPhase("idle");
      }
    },
    [playAudioBlob]
  );

  const handleRecordingComplete = useCallback(
    async (audioBlob: Blob) => {
      if (!session || session.terminated) {
        setPhase("idle");
        return;
      }
      setPhase("processing");
      setErrorBanner(null);
      try {
        const result = await submitAudioTurn(session, audioBlob);
        handleTurnResult(result);
      } catch (err) {
        setPhase("idle");
        setErrorBanner(err instanceof Error ? err.message : "Failed to process audio turn.");
      }
    },
    [handleTurnResult, session]
  );

  const handleRecorderError = useCallback((message: string) => {
    setPhase("idle");
    setErrorBanner(message);
  }, []);

  const { isRecording, audioLevel, startRecording, stopRecording } = useVoiceRecorder({
    autoStopOnPause,
    onRecordingComplete: handleRecordingComplete,
    onError: handleRecorderError,
  });

  useEffect(() => {
    if (isRecording) {
      setPhase("listening");
    }
  }, [isRecording]);

  const handleStartNew = async () => {
    stopPlayback();
    setErrorBanner(null);
    setTtsNotice(null);
    setFeedback(null);
    try {
      const fresh = await startSession();
      setSession(fresh);
      setSavedSession(fresh);
      setPhase("idle");
      setScreen("conversation");
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "Could not start simulation.");
    }
  };

  const handleResume = () => {
    if (!savedSession) return;
    setErrorBanner(null);
    setTtsNotice(null);
    setFeedback(null);
    setSession(savedSession);
    setPhase("idle");
    setScreen("conversation");
  };

  const handleMicToggle = () => {
    if (!session || session.terminated) return;
    if (isRecording) {
      stopRecording();
      return;
    }
    if (phase !== "idle") return;
    setErrorBanner(null);
    startRecording();
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = textInput.trim();
    if (!trimmed || !session || session.terminated || phase !== "idle") return;

    setTextInput("");
    setPhase("processing");
    setErrorBanner(null);
    try {
      const result = await submitTextTurn(session, trimmed);
      handleTurnResult(result);
    } catch (err) {
      setPhase("idle");
      setErrorBanner(err instanceof Error ? err.message : "Failed to send message.");
    }
  };

  const handleRetryTts = async (text: string) => {
    if (phase !== "idle") return;
    setTtsNotice(null);
    setErrorBanner(null);
    try {
      const blob = await fetchTtsAudio(text);
      playAudioBlob(blob);
    } catch (err) {
      setTtsNotice(err instanceof Error ? err.message : "Voice synthesis unavailable.");
    }
  };

  const handleEndSimulation = async () => {
    if (!session) return;
    if (isRecording) stopRecording();
    stopPlayback();
    setFeedbackLoading(true);
    setErrorBanner(null);
    try {
      const result = await requestFeedback(session);
      setFeedback(result);
      clearSavedSession();
      setSavedSession(null);
      setScreen("feedback");
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "Failed to generate feedback.");
    } finally {
      setFeedbackLoading(false);
    }
  };

  if (screen === "welcome") {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-4 py-10">
        <section className="rounded-2xl border border-stone-200 bg-white p-8 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wider text-teal-700">
            Elderly-Care Voice Simulation
          </p>
          <h1 className="mt-2 text-3xl font-bold text-stone-900">Meet Margaret</h1>
          <p className="mt-4 text-sm leading-relaxed text-stone-700">
            Margaret is an 82-year-old resident with mild memory loss. She is warm and
            conversational, though occasionally confused, and she is reluctant to take a shower
            because she feels cold, uncomfortable, or embarrassed.
          </p>

          <div className="mt-5 rounded-xl bg-stone-50 p-4 text-sm text-stone-700">
            <h2 className="font-semibold text-stone-900">Your goal</h2>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>Speak naturally using your microphone with patience and empathy.</li>
              <li>Ask for clear permission and always respect refusal without pressure.</li>
              <li>Pause briefly when done speaking—the app detects silence to send your turn.</li>
            </ul>
          </div>

          {errorBanner && (
            <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
              {errorBanner}
            </div>
          )}

          <div className="mt-6 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={handleStartNew}
              className="rounded-xl bg-teal-700 px-5 py-3 text-sm font-semibold text-white hover:bg-teal-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
            >
              Begin Simulation
            </button>
            {savedSession && !savedSession.terminated && (
              <button
                type="button"
                onClick={handleResume}
                className="rounded-xl border border-stone-300 bg-white px-5 py-3 text-sm font-semibold text-stone-800 hover:bg-stone-100"
              >
                Resume Previous Session ({savedSession.turnCount} turns)
              </button>
            )}
          </div>
        </section>
      </main>
    );
  }

  if (screen === "feedback" && feedback) {
    const categories = [
      { title: "Communication", data: feedback.communication },
      { title: "Consent", data: feedback.consent },
      { title: "Dignity", data: feedback.dignity },
    ];

    return (
      <main className="mx-auto max-w-3xl px-4 py-8">
        <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 pb-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-teal-700">
                Simulation Summary
              </p>
              <h1 className="mt-1 text-2xl font-bold text-stone-900">Clinical Feedback</h1>
            </div>
            <div className="rounded-xl bg-teal-50 px-4 py-2 text-center">
              <div className="text-xs font-medium text-teal-800">Overall Score</div>
              <div className="text-2xl font-bold text-teal-900">{feedback.overall_score}/10</div>
            </div>
          </div>

          <p className="mt-4 text-sm text-stone-600">{feedback.note}</p>

          <div className="mt-6 grid gap-4 md:grid-cols-3">
            {categories.map((cat) => (
              <div key={cat.title} className="rounded-xl border border-stone-200 bg-stone-50 p-4">
                <div className="flex items-center justify-between">
                  <h2 className="font-semibold text-stone-900">{cat.title}</h2>
                  <span className="rounded-md bg-white px-2 py-0.5 text-sm font-bold text-teal-800">
                    {cat.data.score}/10
                  </span>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-stone-700">{cat.data.summary}</p>
                {cat.data.evidence.length > 0 && (
                  <ul className="mt-2 space-y-1 border-t border-stone-200 pt-2 text-xs italic text-stone-600">
                    {cat.data.evidence.map((quote, idx) => (
                      <li key={idx}>"{quote}"</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>

          <div className="mt-6 grid gap-4 md:grid-cols-2">
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-4">
              <h3 className="text-sm font-semibold text-emerald-900">Strengths</h3>
              <ul className="mt-2 list-disc space-y-1 pl-4 text-sm text-stone-800">
                {feedback.strengths.length > 0 ? (
                  feedback.strengths.map((item, idx) => <li key={idx}>{item}</li>)
                ) : (
                  <li>No strengths recorded yet.</li>
                )}
              </ul>
            </div>

            <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-4">
              <h3 className="text-sm font-semibold text-amber-900">Areas to Improve</h3>
              <ul className="mt-2 list-disc space-y-1 pl-4 text-sm text-stone-800">
                {feedback.improvements.length > 0 ? (
                  feedback.improvements.map((item, idx) => <li key={idx}>{item}</li>)
                ) : (
                  <li>No improvements listed.</li>
                )}
              </ul>
            </div>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-stone-200 pt-4">
            <span className="text-xs text-stone-500">
              Total tokens used: {feedback.usage.total_tokens} (prompt{" "}
              {feedback.usage.prompt_tokens}, completion {feedback.usage.completion_tokens})
            </span>
            <button
              type="button"
              onClick={handleStartNew}
              className="rounded-xl bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white hover:bg-teal-800"
            >
              Start New Simulation
            </button>
          </div>
        </section>
      </main>
    );
  }

  // Conversation Screen
  const phaseLabel: Record<ActivityPhase, string> = {
    idle: session?.terminated ? "Simulation paused" : "Ready — click microphone to speak",
    listening: "Listening...",
    processing: "Processing speech & Margaret's reply...",
    speaking: "Margaret is speaking...",
  };

  return (
    <main className="mx-auto flex h-screen max-w-3xl flex-col px-4 py-4">
      {/* Header & State */}
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-4 py-3 shadow-sm">
        <div>
          <h1 className="text-lg font-bold text-stone-900">Margaret (82)</h1>
          <div className="mt-1 flex flex-wrap gap-2 text-xs">
            <span className="rounded-full bg-stone-100 px-2.5 py-0.5 font-medium text-stone-700">
              Mood: {session?.state.mood ?? "anxious"}
            </span>
            <span className="rounded-full bg-stone-100 px-2.5 py-0.5 font-medium text-stone-700">
              Trust: {session?.state.trust ?? 2}/10
            </span>
            <span className="rounded-full bg-stone-100 px-2.5 py-0.5 font-medium text-stone-700">
              Consent: {(session?.state.consent ?? "not_given").replace("_", " ")}
            </span>
            <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-stone-500">
              Tokens: {session?.usage.total_tokens ?? 0}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleEndSimulation}
            disabled={feedbackLoading || phase === "processing"}
            className="rounded-xl bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
          >
            {feedbackLoading ? "Evaluating..." : "End Simulation"}
          </button>
        </div>
      </header>

      {/* Safety Banner */}
      {session?.terminated && (
        <div className="mt-3 rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-900">
          <p className="font-semibold">Simulation Suspended — Safety Check</p>
          <p className="mt-1">
            Please pause the simulation and contact your trainer or clinical supervisor before
            continuing.
          </p>
        </div>
      )}

      {/* Transcript */}
      <section className="mt-3 flex-1 overflow-y-auto rounded-2xl border border-stone-200 bg-white p-4 shadow-sm">
        {!session || session.transcript.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-sm text-stone-500">
            <p className="max-w-md">
              Margaret is sitting in her room wearing a cardigan. Greet her warmly and check how
              she is feeling before bringing up her shower.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {session.transcript.map((entry) => {
              const isStudent = entry.speaker === "student";
              const isSystem = entry.speaker === "system";
              return (
                <div
                  key={entry.id}
                  className={`flex flex-col ${
                    isStudent ? "items-end" : isSystem ? "items-center" : "items-start"
                  }`}
                >
                  <div
                    className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-sm ${
                      isStudent
                        ? "bg-teal-700 text-white"
                        : isSystem
                          ? "border border-red-200 bg-red-50 text-red-900"
                          : "bg-stone-100 text-stone-900"
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between gap-3 text-[11px] opacity-75">
                      <span className="font-semibold uppercase">
                        {isStudent ? "You" : isSystem ? "Safety Notice" : "Margaret"}
                      </span>
                      {entry.speaker === "margaret" && phase === "idle" && (
                        <button
                          type="button"
                          onClick={() => handleRetryTts(entry.text)}
                          className="underline hover:opacity-100"
                        >
                          Play voice
                        </button>
                      )}
                    </div>
                    <p className="leading-relaxed">{entry.text}</p>
                  </div>
                </div>
              );
            })}
            <div ref={transcriptEndRef} />
          </div>
        )}
      </section>

      {/* Errors / TTS Notice */}
      {(errorBanner || ttsNotice) && (
        <div className="mt-2 space-y-1">
          {errorBanner && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
              {errorBanner}
            </div>
          )}
          {ttsNotice && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {ttsNotice}
            </div>
          )}
        </div>
      )}

      {/* Controls */}
      <footer className="mt-3 rounded-2xl border border-stone-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span
              className={`h-3 w-3 rounded-full ${
                phase === "listening"
                  ? "bg-red-500"
                  : phase === "processing"
                    ? "bg-amber-500"
                    : phase === "speaking"
                      ? "bg-teal-600"
                      : "bg-stone-300"
              }`}
            />
            <span className="text-sm font-medium text-stone-800">{phaseLabel[phase]}</span>
          </div>

          {phase === "listening" && (
            <div className="h-2 w-28 overflow-hidden rounded-full bg-stone-200">
              <div
                className="h-full bg-teal-600 transition-all duration-100"
                style={{ width: `${Math.round(audioLevel * 100)}%` }}
              />
            </div>
          )}

          {phase === "speaking" && (
            <button
              type="button"
              onClick={stopPlayback}
              className="rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
            >
              Stop Audio
            </button>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleMicToggle}
              disabled={
                Boolean(session?.terminated) ||
                phase === "processing" ||
                phase === "speaking"
              }
              className={`rounded-xl px-5 py-2.5 text-sm font-semibold text-white transition disabled:opacity-40 ${
                isRecording
                  ? "bg-red-600 hover:bg-red-700"
                  : "bg-teal-700 hover:bg-teal-800"
              }`}
            >
              {isRecording ? "Stop & Send" : "Speak to Margaret"}
            </button>

            <label className="flex items-center gap-1.5 text-xs text-stone-600">
              <input
                type="checkbox"
                checked={autoStopOnPause}
                onChange={(e) => setAutoStopOnPause(e.target.checked)}
                disabled={isRecording}
              />
              Auto-send on pause
            </label>
          </div>

          <button
            type="button"
            onClick={() => setShowTextFallback((v) => !v)}
            className="text-xs text-stone-500 underline hover:text-stone-800"
          >
            {showTextFallback ? "Hide text input" : "Use text input"}
          </button>
        </div>

        {showTextFallback && (
          <form onSubmit={handleSendText} className="mt-3 flex gap-2">
            <input
              type="text"
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              disabled={Boolean(session?.terminated) || phase !== "idle"}
              placeholder="Type what you would say to Margaret..."
              className="flex-1 rounded-xl border border-stone-300 px-3 py-2 text-sm focus:border-teal-600 focus:outline-none"
            />
            <button
              type="submit"
              disabled={
                Boolean(session?.terminated) || phase !== "idle" || !textInput.trim()
              }
              className="rounded-xl bg-stone-800 px-4 py-2 text-sm font-semibold text-white hover:bg-stone-900 disabled:opacity-40"
            >
              Send
            </button>
          </form>
        )}
      </footer>
    </main>
  );
}

export default App;
