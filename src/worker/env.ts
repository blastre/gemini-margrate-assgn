export interface Env {
  GROQ_API_KEY: string;
  GROQ_CHAT_MODEL: string;
  ASSETS: Fetcher;
}

export class GroqApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly stage: "stt" | "llm" | "tts";

  constructor(
    message: string,
    status: number,
    stage: "stt" | "llm" | "tts",
    code = "groq_error"
  ) {
    super(message);
    this.name = "GroqApiError";
    this.status = status;
    this.stage = stage;
    this.code = code;
  }
}

export function getRequiredChatModel(env: Env): string {
  const model = env.GROQ_CHAT_MODEL?.trim();
  if (!model) {
    throw new GroqApiError(
      "GROQ_CHAT_MODEL is not configured on the Worker.",
      500,
      "llm",
      "missing_model_config"
    );
  }
  return model;
}

export function getRequiredApiKey(env: Env, stage: "stt" | "llm" | "tts"): string {
  const key = env.GROQ_API_KEY?.trim();
  if (!key) {
    throw new GroqApiError(
      "GROQ_API_KEY is not configured on the Worker.",
      500,
      stage,
      "missing_api_key"
    );
  }
  return key;
}
