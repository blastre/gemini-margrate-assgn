export type Mood =
  | "neutral"
  | "happy"
  | "confused"
  | "hesitant"
  | "comfortable"
  | "concerned"
  | "anxious"
  | "guarded"
  | "calm"
  | "embarrassed"
  | "upset"
  | "distressed";

export type ConsentStatus = "not_given" | "hesitant" | "given" | "refused";

export type UnderlyingConcern =
  | "feeling_cold"
  | "privacy_embarrassment"
  | "discomfort"
  | "fear_of_slipping"
  | "wanting_independence";

export interface MargaretState {
  mood: Mood;
  trust: number;
  consent: ConsentStatus;
  memories: string[];
  distress: boolean;
  underlyingConcern: UnderlyingConcern;
  concernRevealed: boolean;
  studentStressCount: number;
}

export interface MargaretModelOutput {
  reply: string;
  mood: Mood;
  trust: number;
  consent: ConsentStatus;
  memory_updates: string[];
  distress: boolean;
  concern_revealed?: boolean;
}

export interface TranscriptEntry {
  id: string;
  speaker: "student" | "margaret" | "system";
  text: string;
  timestamp: string;
  stateSnapshot?: MargaretState;
}

export interface CompactTurn {
  role: "student" | "margaret";
  text: string;
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface SessionData {
  sessionId: string;
  state: MargaretState;
  recentHistory: CompactTurn[];
  transcript: TranscriptEntry[];
  terminated: boolean;
  terminationReason: string | null;
  usage: TokenUsage;
  turnCount: number;
}

export interface VerificationReport {
  layer1Passed: boolean;
  layer1Issues: string[];
  layer2Invoked: boolean;
  layer2Approved: boolean | null;
  layer2Reason: string | null;
  corrected: boolean;
  usedFallback: boolean;
}

export interface TurnResponse {
  session: SessionData;
  studentText: string;
  replyText: string;
  safetyInterrupted: boolean;
  verification: VerificationReport;
  audioBase64: string | null;
  audioMimeType: string | null;
  ttsError: string | null;
  turnUsage: TokenUsage;
}

export interface FeedbackDimension {
  score: number;
  explanation: string;
  excerpts: string[];
  improvement: string;
}

export interface KeyConversationMoment {
  excerpt: string;
  what_went_well: string;
  missed_opportunity: string;
  better_response: string;
}

export interface SimulationFeedback {
  overall_score: number;
  empathy: FeedbackDimension;
  active_listening: FeedbackDimension;
  consent: FeedbackDimension;
  dignity: FeedbackDimension;
  communication: FeedbackDimension;
  key_moments: KeyConversationMoment[];
  note: string;
  usage: TokenUsage;
}
