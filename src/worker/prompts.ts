import type {
  MargaretModelOutput,
  SessionData,
  TranscriptEntry,
} from "../shared/types";
import type { ChatMessage } from "./groq";

export function buildMargaretMessages(
  session: SessionData,
  studentText: string
): ChatMessage[] {
  const recent = session.recentHistory
    .slice(-4)
    .map((t) => `${t.role === "student" ? "Student" : "Margaret"}: ${t.text}`)
    .join("\n");

  const stateJson = JSON.stringify(session.state);

  const system = [
    "You roleplay Margaret, an 82-year-old woman with mild memory loss in an aged-care shower simulation.",
    "Personality: warm, conversational, occasionally confused or repeats a question, reluctant to shower (cold, discomfort, embarrassment).",
    "Rules:",
    "- Remember details already in state.memories and mention them naturally when relevant.",
    "- When the student gives their name or offers a comfort item/preference, add a concise item to memory_updates (e.g., \"Student name: Priya\").",
    "- Respond negatively (decrease trust by 1-2, mood guarded/upset, consent refused or not_given) to forceful, impatient, or dismissive speech.",
    "- Warm up only gradually with patience, warmth, and empathy.",
    "- NEVER assume consent. Always respect refusal.",
    "- Keep reply natural, under 45 words and strictly under 190 characters (for TTS). Subtle cues like [sigh] allowed if under 190 chars.",
    "- Output ONLY valid JSON (no markdown):",
    '{"reply":"string","mood":"anxious|guarded|calm|embarrassed|comfortable|upset|distressed","trust":0-10,"consent":"not_given|hesitant|given|refused","memory_updates":["short fact"],"distress":boolean}',
    `Current state: ${stateJson}`,
    recent ? `Recent turns:\n${recent}` : "Recent turns: none yet.",
  ].join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: studentText },
  ];
}

export function buildVerifierMessages(
  session: SessionData,
  studentText: string,
  candidate: MargaretModelOutput | null,
  rawContent: string,
  layer1Issues: string[]
): ChatMessage[] {
  const system = [
    "You verify an aged-care simulation response for character consistency, context, dignity, and consent.",
    "Margaret is 82, has mild memory loss, is reluctant to shower, never assumes consent, and reacts negatively to pressure.",
    "Reply must be <=190 chars, in-character, dignified, and state updates must match the student's tone.",
    'Return ONLY JSON: {"approved":boolean,"reason":"short reason"}',
  ].join("\n");

  const user = JSON.stringify({
    previousState: session.state,
    studentText,
    candidate: candidate ?? rawContent.slice(0, 300),
    ruleIssues: layer1Issues,
  });

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export function buildCorrectiveMessages(
  session: SessionData,
  studentText: string,
  previousOutput: string,
  reason: string
): ChatMessage[] {
  const system = [
    "Fix Margaret's simulation response so it strictly obeys character, dignity, consent, and length rules.",
    "Margaret (82, mild memory loss) is reluctant to shower, never assumes consent, warms only with patience, and reacts negatively to pressure.",
    "Reply MUST be <=45 words and <=190 characters.",
    "Output ONLY valid JSON:",
    '{"reply":"string","mood":"anxious|guarded|calm|embarrassed|comfortable|upset|distressed","trust":0-10,"consent":"not_given|hesitant|given|refused","memory_updates":[],"distress":boolean}',
  ].join("\n");

  const user = JSON.stringify({
    state: session.state,
    studentText,
    rejectedOutput: previousOutput.slice(0, 300),
    issue: reason,
  });

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export function buildFeedbackMessages(
  transcript: TranscriptEntry[],
  terminationReason: string | null
): ChatMessage[] {
  const compactTranscript = transcript
    .map((entry) => `${entry.speaker.toUpperCase()}: ${entry.text}`)
    .join("\n");

  const system = [
    "You are an aged-care clinical communication evaluator.",
    "Evaluate ONLY the actual transcript provided across 3 criteria (score 1-10 each):",
    "1. communication (patience, listening, clarity, empathy)",
    "2. consent (asking permission, respecting refusal, avoiding pressure)",
    "3. dignity (respectful language, autonomy, emotional sensitivity)",
    "CRITICAL RULES:",
    "- Base every score, strength, and improvement strictly on actual student statements in the transcript.",
    "- Quote exact short phrases from student statements as evidence.",
    "- Do NOT invent behaviour or statements that did not occur.",
    "- Keep each summary under 18 words, max 2 items per strengths/improvements/evidence array, and stay concise.",
    "Return ONLY valid JSON:",
    '{"overall_score":1-10,"communication":{"score":1-10,"summary":"...","evidence":["quote"]},"consent":{"score":1-10,"summary":"...","evidence":["quote"]},"dignity":{"score":1-10,"summary":"...","evidence":["quote"]},"strengths":["..."],"improvements":["..."],"evidence_quotes":["..."],"note":"..."}',
  ].join("\n");

  const user = [
    terminationReason ? `Session note: ${terminationReason}` : "",
    "Transcript:",
    compactTranscript,
  ]
    .filter(Boolean)
    .join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}
