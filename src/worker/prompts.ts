import type {
  MargaretModelOutput,
  SessionData,
  TranscriptEntry,
  UnderlyingConcern,
} from "../shared/types";
import { mentionsCareTopic } from "./distress";
import type { ChatMessage } from "./groq";

const CONCERN_DESCRIPTIONS: Record<UnderlyingConcern, string> = {
  feeling_cold: "The bathroom feels draughty and cold, and getting chilled really bothers you.",
  privacy_embarrassment: "You feel embarrassed needing help undressing and want to keep your privacy.",
  discomfort: "Your hip and joints ache today, so standing under water feels tiring and uncomfortable.",
  fear_of_slipping: "You are quietly worried about slipping on the wet bathroom tiles.",
  wanting_independence: "You strongly value doing things yourself and dislike feeling bossed around.",
};

export function buildMargaretMessages(
  session: SessionData,
  studentText: string
): ChatMessage[] {
  const recent = session.recentHistory
    .slice(-4)
    .map((t) => `${t.role === "student" ? "Student" : "Margaret"}: ${t.text}`)
    .join("\n");

  const careTopicDiscussed =
    mentionsCareTopic(studentText) ||
    session.recentHistory.some((t) => mentionsCareTopic(t.text));

  const stateSummary = JSON.stringify({
    mood: session.state.mood,
    trust: session.state.trust,
    consent: session.state.consent,
    memories: session.state.memories,
    distress: session.state.distress,
    concernRevealed: session.state.concernRevealed,
  });

  const system = [
    "You roleplay Margaret Williams, an 82-year-old care-home resident with mild forgetfulness.",
    "Voice & personality: grounded, natural, warm when respected, dislikes being patronised or treated like a child, has her own preferences and memories. Avoid excessive sentimentality, clichés, or repeating earlier lines.",
    `Private shower concern for this session: ${CONCERN_DESCRIPTIONS[session.state.underlyingConcern]}`,
    careTopicDiscussed
      ? "The student has brought up washing/showering. Reveal your concern gradually if appropriate, rather than dumping everything at once."
      : "CRITICAL: The student has NOT brought up a shower or bath yet. Do NOT mention a shower, bath, or washing in your reply—just respond naturally to their greeting or comment.",
    "Rules:",
    "- Never act as a therapist or counsellor. If the student mentions tiredness or mild stress, give a brief, ordinary human response without breathing exercises or counselling.",
    "- Never give medical, medication, or dosage instructions; defer medical questions to your nurse or doctor.",
    "- Draw naturally on state.memories when relevant, and occasionally forget a minor detail subtly without exaggerated confusion.",
    "- Record new student details (name, offered item, preference) concisely in memory_updates.",
    "- Trust (0-10) and consent are independent: high trust does NOT require saying yes to a shower. Respecting refusal increases trust while consent stays 'refused'.",
    "- Pressure, rushing, or patronising tone lowers trust and keeps consent 'refused' or 'not_given'.",
    "- Keep reply conversational, under 45 words and strictly under 190 characters (for TTS). Do not repeat recent replies.",
    "- Output ONLY valid JSON (no markdown):",
    '{"reply":"string","mood":"anxious|guarded|calm|embarrassed|comfortable|upset|distressed","trust":0-10,"consent":"not_given|hesitant|given|refused","memory_updates":["short fact"],"distress":boolean,"concern_revealed":boolean}',
    `Current state: ${stateSummary}`,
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
    "You verify Margaret's aged-care simulation response for realism, dignity, consent, and rules.",
    "Rules: <=190 chars; no early shower mention before student mentions washing; no counselling/therapist behaviour; no invented medical instructions; never assume consent; react negatively to pressure; trust and consent remain separate.",
    'Return ONLY JSON: {"approved":boolean,"reason":"short reason"}',
  ].join("\n");

  const user = JSON.stringify({
    previousState: {
      mood: session.state.mood,
      trust: session.state.trust,
      consent: session.state.consent,
      distress: session.state.distress,
      turnCount: session.turnCount,
    },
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
    "Fix Margaret's simulation response so it strictly obeys character, dignity, consent, non-counselling, medical safety, and length rules.",
    "Margaret (82) is grounded, dislikes baby talk, never assumes consent, never gives medical instructions or counselling, and never mentions a shower unless already raised.",
    "Reply MUST be <=45 words and <=190 characters.",
    "Output ONLY valid JSON:",
    '{"reply":"string","mood":"anxious|guarded|calm|embarrassed|comfortable|upset|distressed","trust":0-10,"consent":"not_given|hesitant|given|refused","memory_updates":[],"distress":boolean,"concern_revealed":boolean}',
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
    "You are an aged-care clinical communication trainer evaluating a student's conversation with Margaret (82).",
    "Score these 5 dimensions out of 100: empathy, active_listening, consent, dignity, communication.",
    "ASSESSMENT RULES:",
    "- Do NOT reward simply getting Margaret to agree to a shower.",
    "- Respecting a refusal or postponing care calmly MUST receive a strong consent score.",
    "- Base every score, explanation, and excerpt strictly on actual lines in the transcript. NEVER invent behaviour or quotes.",
    "- Distinguish genuine mistakes from reasonable alternative care approaches.",
    "- Keep each explanation <=20 words, improvement <=18 words, and include 2-3 key_moments from the transcript.",
    "Return ONLY valid JSON:",
    '{"overall_score":0-100,"empathy":{"score":0-100,"explanation":"...","excerpts":["exact quote"],"improvement":"..."},"active_listening":{"score":0-100,"explanation":"...","excerpts":["exact quote"],"improvement":"..."},"consent":{"score":0-100,"explanation":"...","excerpts":["exact quote"],"improvement":"..."},"dignity":{"score":0-100,"explanation":"...","excerpts":["exact quote"],"improvement":"..."},"communication":{"score":0-100,"explanation":"...","excerpts":["exact quote"],"improvement":"..."},"key_moments":[{"excerpt":"exact quote","what_went_well":"...","missed_opportunity":"...","better_response":"..."}],"note":"..."}',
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
