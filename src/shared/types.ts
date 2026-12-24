export type Mood =
  | "anxious"
  | "guarded"
  | "calm"
  | "embarrassed"
  | "comfortable"
  | "upset"
  | "distressed";

export type ConsentStatus = "not_given" | "hesitant" | "given" | "refused";

export interface MargaretState {
  mood: Mood;
  trust: number;
  consent: ConsentStatus;
  memories: string[];
  distress: boolean;
}

export interface MargaretModelOutput {
  reply: string;
  mood: Mood;
  trust: number;
  consent: ConsentStatus;
  memory_updates: string[];
  distress: boolean;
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

export interface FeedbackCategory {
  score: number;
  summary: string;
  evidence: string[];
}

export interface SimulationFeedback {
  overall_score: number;
  communication: FeedbackCategory;
  consent: FeedbackCategory;
  dignity: FeedbackCategory;
  strengths: string[];
  improvements: string[];
  evidence_quotes: string[];
  note: string;
  usage: TokenUsage;
}
