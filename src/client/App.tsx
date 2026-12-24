import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Mood,
  SessionData,
  SimulationFeedback,
  TurnResponse,
} from "../shared/types";
import {
  clearSavedSession,
  fetchTtsAudio,
  loadSavedSession,
  requestFeedback,
  startSession,
  submitAudioTurn,
  submitTextTurn,
} from "./api";
import { MargaretAvatar } from "./components/MargaretAvatar";
import { useVoiceRecorder } from "./hooks/useVoiceRecorder";

type Screen = "welcome" | "conversation" | "feedback";
type ActivityPhase = "idle" | "listening" | "processing" | "speaking";

const MOOD_BADGE_STYLES: Partial<Record<Mood, string>> = {
  neutral: "bg-stone-100 text-stone-700",
  calm: "bg-stone-100 text-stone-700",
  happy: "bg-teal-50 text-teal-800",
  comfortable: "bg-emerald-50 text-emerald-800",
  confused: "bg-amber-50 text-amber-800",
  hesitant: "bg-stone-100 text-stone-700",
  guarded: "bg-stone-100 text-stone-700",
  embarrassed: "bg-rose-50 text-rose-800",
  concerned: "bg-amber-50 text-amber-800",
  anxious: "bg-amber-50 text-amber-800",
  upset: "bg-orange-50 text-orange-800",
  distressed: "bg-red-50 text-red-800",
};

function base64ToWavBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || "audio/wav" });
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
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
  const [startingSession, setStartingSession] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const lastAudioBlobRef = useRef<{ text: string; blob: Blob } | null>(null);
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
    (blob: Blob, replyText?: string) => {
      stopPlayback();
      if (replyText) {
        lastAudioBlobRef.current = { text: replyText, blob };
      }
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
        setPhase((prev) => (prev === "speaking" ? "idle" : prev));
      };

      audio.onended = finish;
      audio.onerror = () => {
        finish();
        setTtsNotice("Audio playback failed in browser, but Margaret's reply is saved.");
      };
      audio.play().catch(() => {
        finish();
        setTtsNotice(
          "Autoplay was blocked by your browser. Use 'Replay Last Reply' to hear Margaret."
        );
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
        playAudioBlob(blob, result.replyText);
      } else {
        lastAudioBlobRef.current = null;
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

  const { isRecording, speechDetected, audioLevel, startRecording, stopRecording } =
    useVoiceRecorder({
      autoStopOnPause,
      onRecordingComplete: handleRecordingComplete,
      onError: handleRecorderError,
    });

  useEffect(() => {
    if (isRecording) {
      setPhase("listening");
    }
  }, [isRecording]);

  const lastMargaretReply = useMemo(() => {
    if (!session) return null;
    for (let i = session.transcript.length - 1; i >= 0; i -= 1) {
      if (session.transcript[i].speaker === "margaret") {
        return session.transcript[i].text;
      }
    }
    return null;
  }, [session]);

  const handleStartNew = async () => {
    stopPlayback();
    lastAudioBlobRef.current = null;
    setErrorBanner(null);
    setTtsNotice(null);
    setFeedback(null);
    setStartingSession(true);
    try {
      const fresh = await startSession();
      setSession(fresh);
      setSavedSession(fresh);
      setPhase("idle");
      setScreen("conversation");
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "Could not start simulation.");
    } finally {
      setStartingSession(false);
    }
  };

  const handleResume = () => {
    if (!savedSession) return;
    stopPlayback();
    lastAudioBlobRef.current = null;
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
    if (phase === "speaking") {
      stopPlayback();
    } else if (phase === "processing") {
      return;
    }
    setErrorBanner(null);
    startRecording();
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = textInput.trim();
    if (!trimmed || !session || session.terminated || phase === "processing") return;
    if (phase === "speaking") {
      stopPlayback();
    }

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

  const handleReplayText = async (text: string) => {
    if (phase === "processing" || isRecording) return;
    setTtsNotice(null);
    setErrorBanner(null);
    if (lastAudioBlobRef.current && lastAudioBlobRef.current.text === text) {
      playAudioBlob(lastAudioBlobRef.current.blob, text);
      return;
    }
    try {
      const blob = await fetchTtsAudio(text);
      playAudioBlob(blob, text);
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
        <section className="rounded-2xl border border-stone-200 bg-white p-8">
          <div className="flex items-center gap-4">
            <MargaretAvatar mood="neutral" size="sm" />
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-teal-700">
                Clinical Communication Simulation
              </p>
              <h1 className="text-2xl font-bold text-stone-900">Meet Margaret</h1>
            </div>
          </div>

          <p className="mt-5 text-sm leading-relaxed text-stone-700">
            Margaret Williams is an 82-year-old care-home resident with mild forgetfulness. You
            are visiting her room for morning care. Begin naturally, build rapport, listen to
            her preferences, and always respect her boundaries.
          </p>

          <div className="mt-5 rounded-xl bg-stone-50 p-4 text-sm text-stone-700">
            <h2 className="font-semibold text-stone-900">Training guidelines</h2>
            <ul className="mt-2 list-disc space-y-1.5 pl-5">
              <li>Introduce yourself naturally before raising personal care tasks.</li>
              <li>Seek genuine consent; postponing or respecting a refusal can be good care.</li>
              <li>
                Speak using your microphone—silence detection sends your turn automatically, and
                you can interrupt playback anytime.
              </li>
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
              disabled={startingSession}
              className="rounded-xl bg-teal-700 px-5 py-3 text-sm font-semibold text-white hover:bg-teal-800 focus:outline-none focus:ring-2 focus:ring-teal-500 disabled:opacity-50"
            >
              {startingSession ? "Starting..." : "Begin Simulation"}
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
    const dimensions = [
      { title: "Empathy", data: feedback.empathy },
      { title: "Active Listening", data: feedback.active_listening },
      { title: "Consent", data: feedback.consent },
      { title: "Dignity", data: feedback.dignity },
      { title: "Communication", data: feedback.communication },
    ];

    return (
      <main className="mx-auto max-w-4xl px-4 py-8">
        <section className="rounded-2xl border border-stone-200 bg-white p-6 sm:p-8">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 pb-5">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-teal-700">
                Post-Session Assessment
              </p>
              <h1 className="mt-1 text-2xl font-bold text-stone-900">
                Communication Training Report
              </h1>
            </div>
            <div className="rounded-xl border border-teal-200 bg-teal-50 px-5 py-2.5 text-center">
              <div className="text-xs font-medium text-teal-800">Overall Score</div>
              <div className="text-2xl font-bold text-teal-900">{feedback.overall_score}/100</div>
            </div>
          </div>

          <p className="mt-4 text-sm text-stone-600">{feedback.note}</p>

          <div className="mt-6 grid gap-4 md:grid-cols-2">
            {dimensions.map((dim) => (
              <article
                key={dim.title}
                className="flex flex-col justify-between rounded-xl border border-stone-200 bg-stone-50/70 p-4"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-stone-900">{dim.title}</h2>
                    <span className="rounded-md bg-white px-2.5 py-0.5 text-sm font-bold text-teal-800 ring-1 ring-stone-200">
                      {dim.data.score}/100
                    </span>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-stone-700">
                    {dim.data.explanation}
                  </p>
                  {dim.data.excerpts.length > 0 && (
                    <div className="mt-3 space-y-1 border-t border-stone-200 pt-2">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-stone-500">
                        Transcript Evidence
                      </p>
                      {dim.data.excerpts.map((quote, idx) => (
                        <p key={idx} className="text-xs italic text-stone-600">
                          "{quote}"
                        </p>
                      ))}
                    </div>
                  )}
                </div>
                <div className="mt-3 rounded-lg bg-white p-2.5 text-xs text-stone-700 ring-1 ring-stone-200/80">
                  <span className="font-semibold text-stone-900">Next step: </span>
                  {dim.data.improvement}
                </div>
              </article>
            ))}
          </div>

          {feedback.key_moments.length > 0 && (
            <section className="mt-8">
              <h2 className="text-base font-bold text-stone-900">Key Conversation Moments</h2>
              <div className="mt-3 space-y-3">
                {feedback.key_moments.map((moment, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-stone-200 bg-white p-4"
                  >
                    {moment.excerpt && (
                      <p className="border-l-2 border-teal-600 pl-3 text-xs italic text-stone-700">
                        "{moment.excerpt}"
                      </p>
                    )}
                    <div className="mt-3 grid gap-3 text-xs sm:grid-cols-3">
                      <div>
                        <span className="font-semibold text-emerald-800">Handled well</span>
                        <p className="mt-1 leading-relaxed text-stone-700">
                          {moment.what_went_well || "—"}
                        </p>
                      </div>
                      <div>
                        <span className="font-semibold text-amber-800">Missed opportunity</span>
                        <p className="mt-1 leading-relaxed text-stone-700">
                          {moment.missed_opportunity || "—"}
                        </p>
                      </div>
                      <div>
                        <span className="font-semibold text-teal-800">Alternative phrasing</span>
                        <p className="mt-1 leading-relaxed text-stone-700">
                          {moment.better_response || "—"}
                        </p>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-stone-200 pt-4">
            <span className="text-xs text-stone-500">
              Total tokens: {feedback.usage.total_tokens} (prompt{" "}
              {feedback.usage.prompt_tokens}, completion {feedback.usage.completion_tokens})
            </span>
            <button
              type="button"
              onClick={handleStartNew}
              disabled={startingSession}
              className="rounded-xl bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
            >
              {startingSession ? "Starting..." : "Start New Simulation"}
            </button>
          </div>
        </section>
      </main>
    );
  }

  const currentMood: Mood = session?.terminated
    ? "concerned"
    : (session?.state.mood ?? "guarded");

  const phaseLabel: Record<ActivityPhase, string> = {
    idle: session?.terminated ? "Simulation paused" : "Ready to listen",
    listening: speechDetected ? "Listening — pause to send" : "Listening...",
    processing: "Processing response",
    speaking: "Margaret is speaking",
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-6xl flex-col gap-4 p-4 lg:h-screen lg:overflow-hidden lg:p-6">
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-5 lg:grid-cols-[310px_1fr]">
        {/* Left Panel — Margaret */}
        <aside className="flex flex-col items-center justify-between rounded-2xl border border-stone-200 bg-white p-6 text-center">
          <div className="flex w-full flex-col items-center">
            <MargaretAvatar mood={currentMood} size="lg" />

            <h1 className="mt-4 text-lg font-bold text-stone-900">Margaret Williams</h1>
            <p className="text-xs text-stone-500">Age 82 · Room 14B</p>

            <div className="mt-3 flex flex-wrap items-center justify-center gap-2 text-xs">
              <span
                className={`rounded-full px-3 py-1 font-medium capitalize ${
                  MOOD_BADGE_STYLES[currentMood] ?? "bg-stone-100 text-stone-700"
                }`}
              >
                {currentMood}
              </span>
              <span className="rounded-full bg-stone-100 px-3 py-1 text-stone-600">
                Trust {session?.state.trust ?? 2}/10
              </span>
            </div>
          </div>

          <div className="mt-5 flex w-full items-center justify-center gap-2.5 border-t border-stone-100 pt-4 text-xs text-stone-600">
            {phase === "listening" && (
              <span className="relative flex h-3 w-3 items-center justify-center">
                <span className="anim-pulse-ring absolute inline-flex h-full w-full rounded-full bg-red-400" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-red-600" />
              </span>
            )}
            {phase === "processing" && (
              <span className="flex items-center gap-1" aria-hidden="true">
                <span className="anim-dot-1 h-1.5 w-1.5 rounded-full bg-amber-500" />
                <span className="anim-dot-2 h-1.5 w-1.5 rounded-full bg-amber-500" />
                <span className="anim-dot-3 h-1.5 w-1.5 rounded-full bg-amber-500" />
              </span>
            )}
            {phase === "speaking" && (
              <span className="flex h-3.5 items-center gap-0.5" aria-hidden="true">
                <span className="anim-wave-bar h-3 w-0.5 rounded-full bg-teal-600" />
                <span
                  className="anim-wave-bar h-3.5 w-0.5 rounded-full bg-teal-600"
                  style={{ animationDelay: "150ms" }}
                />
                <span
                  className="anim-wave-bar h-2.5 w-0.5 rounded-full bg-teal-600"
                  style={{ animationDelay: "300ms" }}
                />
              </span>
            )}
            {phase === "idle" && <span className="h-2 w-2 rounded-full bg-stone-300" />}
            <span className="font-medium text-stone-700">{phaseLabel[phase]}</span>
          </div>
        </aside>

        {/* Right Panel — Conversation */}
        <section className="flex min-h-[460px] flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white lg:min-h-0">
          {/* Top bar */}
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 px-5 py-3">
            <div className="flex items-center gap-2 text-xs text-stone-500">
              <span>Consent:</span>
              <span className="font-medium capitalize text-stone-800">
                {(session?.state.consent ?? "not_given").replace("_", " ")}
              </span>
            </div>

            <button
              type="button"
              onClick={handleEndSimulation}
              disabled={feedbackLoading || phase === "processing"}
              className="rounded-xl bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
            >
              {feedbackLoading ? "Evaluating..." : "End Simulation"}
            </button>
          </header>

          {/* Safety Pause Banner */}
          {session?.terminated && (
            <div className="border-b border-red-200 bg-red-50 px-5 py-3 text-sm text-red-900">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="font-semibold">Simulation Paused — Speak With Your Trainer</p>
                  <p className="mt-0.5 text-xs">
                    Please step away from this session and check in with your trainer or
                    supervisor before starting again.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleStartNew}
                  disabled={startingSession}
                  className="rounded-lg bg-red-800 px-3.5 py-2 text-xs font-semibold text-white hover:bg-red-900 disabled:opacity-50"
                >
                  Start New Simulation
                </button>
              </div>
            </div>
          )}

          {/* Independently Scrollable Transcript */}
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {!session || session.transcript.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center text-center text-sm text-stone-500">
                <p className="max-w-md leading-relaxed">
                  Margaret is sitting comfortably in her room. Knock gently and greet her to
                  begin the conversation.
                </p>
              </div>
            ) : (
              <div className="space-y-3.5">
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
                          <span className="font-semibold uppercase tracking-wide">
                            {isStudent ? "Student" : isSystem ? "Safety Notice" : "Margaret"}
                          </span>
                          <div className="flex items-center gap-2">
                            <span>{formatTime(entry.timestamp)}</span>
                            {entry.speaker === "margaret" &&
                              phase !== "processing" &&
                              !isRecording && (
                                <button
                                  type="button"
                                  onClick={() => handleReplayText(entry.text)}
                                  className="underline hover:opacity-100"
                                >
                                  Replay
                                </button>
                              )}
                          </div>
                        </div>
                        <p className="leading-relaxed">{entry.text}</p>
                      </div>
                    </div>
                  );
                })}
                <div ref={transcriptEndRef} />
              </div>
            )}
          </div>

          {/* Errors / TTS Notice */}
          {(errorBanner || ttsNotice) && (
            <div className="space-y-1 border-t border-stone-100 px-5 py-2">
              {errorBanner && (
                <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">
                  {errorBanner}
                </div>
              )}
              {ttsNotice && (
                <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  {ttsNotice}
                </div>
              )}
            </div>
          )}

          {/* Voice & Replay Controls */}
          <footer className="border-t border-stone-200 px-5 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleMicToggle}
                  disabled={Boolean(session?.terminated) || phase === "processing"}
                  className={`rounded-xl px-5 py-2.5 text-sm font-semibold text-white transition disabled:opacity-40 ${
                    isRecording
                      ? "bg-red-600 hover:bg-red-700"
                      : phase === "speaking"
                        ? "bg-amber-600 hover:bg-amber-700"
                        : "bg-teal-700 hover:bg-teal-800"
                  }`}
                >
                  {isRecording
                    ? "Stop & Send"
                    : phase === "speaking"
                      ? "Interrupt & Speak"
                      : "Speak to Margaret"}
                </button>

                {phase === "speaking" && (
                  <button
                    type="button"
                    onClick={stopPlayback}
                    className="rounded-xl border border-stone-300 bg-white px-3.5 py-2.5 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                  >
                    Stop Audio
                  </button>
                )}

                {lastMargaretReply && phase !== "speaking" && (
                  <button
                    type="button"
                    onClick={() => handleReplayText(lastMargaretReply)}
                    disabled={phase === "processing" || isRecording}
                    className="rounded-xl border border-stone-300 bg-white px-3.5 py-2.5 text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
                  >
                    Replay Last Reply
                  </button>
                )}

                {phase === "listening" && (
                  <div
                    className="h-2 w-24 overflow-hidden rounded-full bg-stone-200"
                    aria-label="Microphone level"
                  >
                    <div
                      className="h-full bg-teal-600 transition-all duration-100"
                      style={{ width: `${Math.max(8, Math.round(audioLevel * 100))}%` }}
                    />
                  </div>
                )}
              </div>

              <div className="flex items-center gap-4">
                <label className="flex items-center gap-1.5 text-xs text-stone-600">
                  <input
                    type="checkbox"
                    checked={autoStopOnPause}
                    onChange={(e) => setAutoStopOnPause(e.target.checked)}
                    disabled={isRecording}
                  />
                  Auto-send on pause
                </label>

                <button
                  type="button"
                  onClick={() => setShowTextFallback((v) => !v)}
                  className="text-xs text-stone-500 underline hover:text-stone-800"
                >
                  {showTextFallback ? "Hide text" : "Type instead"}
                </button>
              </div>
            </div>

            {showTextFallback && (
              <form onSubmit={handleSendText} className="mt-3 flex gap-2">
                <input
                  type="text"
                  value={textInput}
                  onChange={(e) => setTextInput(e.target.value)}
                  disabled={Boolean(session?.terminated) || phase === "processing"}
                  placeholder="Type what you would say to Margaret..."
                  className="flex-1 rounded-xl border border-stone-300 px-3 py-2 text-sm focus:border-teal-600 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={
                    Boolean(session?.terminated) || phase === "processing" || !textInput.trim()
                  }
                  className="rounded-xl bg-stone-800 px-4 py-2 text-sm font-semibold text-white hover:bg-stone-900 disabled:opacity-40"
                >
                  Send
                </button>
              </form>
            )}
          </footer>
        </section>
      </div>
    </main>
  );
}

export default App;
