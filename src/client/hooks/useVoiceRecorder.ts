import { useCallback, useEffect, useRef, useState } from "react";

interface UseVoiceRecorderOptions {
  autoStopOnPause: boolean;
  onRecordingComplete: (blob: Blob) => void;
  onError: (message: string) => void;
}

const SILENCE_RMS_THRESHOLD = 0.02;
const MIN_SPEECH_MS = 250;
const PAUSE_STOP_MS = 1600;
const MAX_RECORDING_MS = 35_000;

function formatMicrophoneError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      return "Microphone permission was denied. Allow mic access in your browser settings or use the text input below.";
    }
    if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
      return "No microphone was detected on this device. Connect a mic or use the text input below.";
    }
    if (err.name === "NotReadableError") {
      return "Microphone is busy in another application. Close other audio apps or use text input.";
    }
  }
  return err instanceof Error
    ? `Could not access microphone: ${err.message}`
    : "Could not access microphone.";
}

export function useVoiceRecorder({
  autoStopOnPause,
  onRecordingComplete,
  onError,
}: UseVoiceRecorderOptions) {
  const [isRecording, setIsRecording] = useState(false);
  const [speechDetected, setSpeechDetected] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const monitorIntervalRef = useRef<number | null>(null);
  const maxTimeoutRef = useRef<number | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const cancelledRef = useRef(false);

  const cleanupMedia = useCallback(() => {
    if (monitorIntervalRef.current !== null) {
      window.clearInterval(monitorIntervalRef.current);
      monitorIntervalRef.current = null;
    }
    if (maxTimeoutRef.current !== null) {
      window.clearTimeout(maxTimeoutRef.current);
      maxTimeoutRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    mediaRecorderRef.current = null;
    setAudioLevel(0);
    setSpeechDetected(false);
    setIsRecording(false);
  }, []);

  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      cleanupMedia();
    };
  }, [cleanupMedia]);

  const stopRecording = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.stop();
    } else {
      cleanupMedia();
    }
  }, [cleanupMedia]);

  const startRecording = useCallback(async () => {
    if (isRecording) return;

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      onError("Microphone recording is not supported in this browser. Use the text input below.");
      return;
    }

    cancelledRef.current = false;
    chunksRef.current = [];
    setSpeechDetected(false);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      streamRef.current = stream;

      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : "";

      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      recorder.onstop = () => {
        const recordedType = recorder.mimeType || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: recordedType });
        const wasCancelled = cancelledRef.current;
        cleanupMedia();
        if (!wasCancelled && blob.size > 0) {
          onRecordingComplete(blob);
        }
      };

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

      if (AudioCtx) {
        const audioCtx = new AudioCtx();
        audioCtxRef.current = audioCtx;
        const source = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);

        const buffer = new Float32Array(analyser.fftSize);
        let speechAccumMs = 0;
        let hasSpoken = false;
        let silenceStart: number | null = null;

        monitorIntervalRef.current = window.setInterval(() => {
          analyser.getFloatTimeDomainData(buffer);
          let sumSquares = 0;
          for (let i = 0; i < buffer.length; i += 1) {
            sumSquares += buffer[i] * buffer[i];
          }
          const rms = Math.sqrt(sumSquares / buffer.length);
          setAudioLevel(Math.min(1, rms * 10));

          const now = Date.now();
          if (rms >= SILENCE_RMS_THRESHOLD) {
            speechAccumMs += 100;
            if (speechAccumMs >= MIN_SPEECH_MS && !hasSpoken) {
              hasSpoken = true;
              setSpeechDetected(true);
            }
            silenceStart = null;
          } else if (autoStopOnPause && hasSpoken) {
            if (silenceStart === null) {
              silenceStart = now;
            } else if (now - silenceStart >= PAUSE_STOP_MS) {
              stopRecording();
            }
          }
        }, 100);
      }

      maxTimeoutRef.current = window.setTimeout(() => {
        stopRecording();
      }, MAX_RECORDING_MS);

      recorder.start(250);
      setIsRecording(true);
    } catch (err) {
      cleanupMedia();
      onError(formatMicrophoneError(err));
    }
  }, [
    autoStopOnPause,
    cleanupMedia,
    isRecording,
    onError,
    onRecordingComplete,
    stopRecording,
  ]);

  return {
    isRecording,
    speechDetected,
    audioLevel,
    startRecording,
    stopRecording,
  };
}
