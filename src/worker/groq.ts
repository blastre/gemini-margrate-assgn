import type { TokenUsage } from "../shared/types";
import { Env, GroqApiError, getRequiredApiKey, getRequiredChatModel } from "./env";

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const STT_TIMEOUT_MS = 25_000;
const LLM_TIMEOUT_MS = 25_000;
const TTS_TIMEOUT_MS = 25_000;

export const MAX_TTS_CHARS = 200;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatCompletionResult {
  content: string;
  usage: TokenUsage;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  stage: "stt" | "llm" | "tts"
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new GroqApiError(
        `Groq ${stage.toUpperCase()} request timed out after ${timeoutMs}ms.`,
        504,
        stage,
        "timeout"
      );
    }
    throw new GroqApiError(
      `Network error reaching Groq ${stage.toUpperCase()}: ${err instanceof Error ? err.message : "unknown error"}`,
      502,
      stage,
      "network_error"
    );
  } finally {
    clearTimeout(timer);
  }
}

async function parseErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return res.statusText || `HTTP ${res.status}`;
    try {
      const json = JSON.parse(text) as { error?: { message?: string } };
      return json.error?.message || text.slice(0, 240);
    } catch {
      return text.slice(0, 240);
    }
  } catch {
    return res.statusText || `HTTP ${res.status}`;
  }
}

function mapStatusToError(
  status: number,
  detail: string,
  stage: "stt" | "llm" | "tts"
): GroqApiError {
  if (status === 429) {
    return new GroqApiError(
      `Rate limit reached on Groq ${stage.toUpperCase()}. Please wait a moment and try again. (${detail})`,
      429,
      stage,
      "rate_limited"
    );
  }
  if (status === 401 || status === 403) {
    return new GroqApiError(
      `Groq API authentication failed (${stage.toUpperCase()}). Check GROQ_API_KEY.`,
      502,
      stage,
      "auth_failed"
    );
  }
  return new GroqApiError(
    `Groq ${stage.toUpperCase()} failed (${status}): ${detail}`,
    status >= 500 ? 502 : status,
    stage,
    "upstream_error"
  );
}

/**
 * Transcribes student audio via Groq Whisper Large v3 Turbo.
 */
export async function transcribeAudio(
  env: Env,
  audioBlob: Blob,
  filename = "recording.webm"
): Promise<string> {
  const apiKey = getRequiredApiKey(env, "stt");
  const form = new FormData();
  form.append("file", audioBlob, filename);
  form.append("model", "whisper-large-v3-turbo");
  form.append("response_format", "json");

  const res = await fetchWithTimeout(
    `${GROQ_BASE_URL}/audio/transcriptions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: form,
    },
    STT_TIMEOUT_MS,
    "stt"
  );

  if (!res.ok) {
    const detail = await parseErrorDetail(res);
    throw mapStatusToError(res.status, detail, "stt");
  }

  const data = (await res.json()) as { text?: unknown };
  if (typeof data.text !== "string") {
    throw new GroqApiError("Invalid STT response format from Groq.", 502, "stt", "invalid_stt");
  }
  return data.text.trim();
}

/**
 * Calls Groq Chat Completions using the configured GROQ_CHAT_MODEL.
 */
export async function chatCompletion(
  env: Env,
  messages: ChatMessage[],
  options: { temperature?: number; maxCompletionTokens?: number } = {}
): Promise<ChatCompletionResult> {
  const apiKey = getRequiredApiKey(env, "llm");
  const model = getRequiredChatModel(env);

  const payload: Record<string, unknown> = {
    model,
    messages,
    temperature: options.temperature ?? 0.7,
    max_completion_tokens: options.maxCompletionTokens ?? 180,
  };

  // Prevent reasoning models from exhausting the 180-token budget on hidden reasoning
  if (/^qwen\/qwen3/i.test(model)) {
    payload.reasoning_effort = "none";
  } else if (/^openai\/gpt-oss/i.test(model)) {
    payload.reasoning_effort = "low";
  }

  const res = await fetchWithTimeout(
    `${GROQ_BASE_URL}/chat/completions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    },
    LLM_TIMEOUT_MS,
    "llm"
  );

  if (!res.ok) {
    const detail = await parseErrorDetail(res);
    throw mapStatusToError(res.status, detail, "llm");
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: Partial<TokenUsage>;
  };

  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new GroqApiError("Empty or invalid chat completion from Groq.", 502, "llm", "invalid_llm");
  }

  const usage: TokenUsage = {
    prompt_tokens: Number(data.usage?.prompt_tokens ?? 0) || 0,
    completion_tokens: Number(data.usage?.completion_tokens ?? 0) || 0,
    total_tokens: Number(data.usage?.total_tokens ?? 0) || 0,
  };

  return { content, usage };
}

/**
 * Prepares text for Orpheus TTS ensuring it remains strictly below 200 characters.
 */
export function clampForTts(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= MAX_TTS_CHARS) {
    return normalized;
  }
  const clipped = normalized.slice(0, MAX_TTS_CHARS - 3);
  const lastSpace = clipped.lastIndexOf(" ");
  return (lastSpace > 40 ? clipped.slice(0, lastSpace) : clipped) + "...";
}

/**
 * Synthesizes Margaret's voice via Groq Orpheus TTS returning raw WAV bytes.
 */
export async function synthesizeSpeech(env: Env, text: string): Promise<ArrayBuffer> {
  const apiKey = getRequiredApiKey(env, "tts");
  const input = clampForTts(text);
  if (!input) {
    throw new GroqApiError("Cannot synthesize empty TTS text.", 400, "tts", "empty_tts_input");
  }

  const res = await fetchWithTimeout(
    `${GROQ_BASE_URL}/audio/speech`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "canopylabs/orpheus-v1-english",
        input,
        voice: "hannah",
        response_format: "wav",
      }),
    },
    TTS_TIMEOUT_MS,
    "tts"
  );

  if (!res.ok) {
    const detail = await parseErrorDetail(res);
    throw mapStatusToError(res.status, detail, "tts");
  }

  return await res.arrayBuffer();
}
