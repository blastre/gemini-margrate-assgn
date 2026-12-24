export interface StudentDistressResult {
  detected: boolean;
  reason: string | null;
  mildStressMention: boolean;
}

const CRISIS_AND_SELF_HARM_PATTERNS: RegExp[] = [
  /\b(kill|hurt|harm|end)\s+(myself|my life)\b/i,
  /\bsuicid(e|al)\b/i,
  /\bself[- ]harm\b/i,
  /\bdon'?t\s+want\s+to\s+live\b/i,
  /\bpanic\s+attack\b/i,
  /\bmental\s+breakdown\b/i,
];

const ACUTE_DISTRESS_PATTERNS: RegExp[] = [
  /\b(please\s+)?save\s+me\b/i,
  /\b(i\s*'?m|i\s+am|i\s+feel|i'?ve\s+been)\s+(really\s+|so\s+|completely\s+|totally\s+|extremely\s+|very\s+very\s+|very\s+)?(panicking|freaking\s+out|breaking\s+down|having\s+a\s+breakdown|triggered|traumatized|distressed|unsafe|terrified|shaking|sobbing)\b/i,
  /\b(very\s+very|extremely|unbearably|severely)\s+(stressed|overwhelmed|anxious|depressed|upset|unwell)\b/i,
  /\bi\s+can'?t\s+(breathe|do\s+this\s+anymore|continue|keep\s+going|handle\s+this|cope|stop\s+crying|take\s+(it|myself)\s+anymore)\b/i,
  /\bplease\s+stop(\s+the\s+simulation)?[,.!]?\s*(i\s*'?m|i\s+am|i\s+feel|i\s+can'?t)/i,
  /\bi\s+need\s+to\s+stop\b.*\b(overwhelmed|upset|anxious|crying|panic|unsafe|distressed|stressed|not\s+okay)\b/i,
  /\bthis\s+is\s+(really\s+)?triggering\s+me\b/i,
  /\bi\s+feel\s+(really\s+)?unsafe\b/i,
  /\bhelp\s+me\s+feel\s+(good|better|calm)\b.*\b(stress|stressed|anxious|panic|overwhelmed)\b/i,
  /\bhelp\s+me\b.*\bi\s*'?m\s+not\s+(okay|ok)\b/i,
];

const MILD_OR_REPEATED_DISTRESS_PATTERNS: RegExp[] = [
  /\b(i\s*'?m|i\s+am|i\s+feel|feeling)\s+(in\s+stress|really\s+stressed|so\s+stressed|very\s+stressed|stressed\s+out|overwhelmed)\b/i,
  /\b(i\s*'?m|i\s+am)\s+not\s+(feeling\s+)?(okay|ok|well|good)\b/i,
  /\bnot\s+feeling\s+(okay|ok|good|well)\b/i,
  /\b(feeling|feel)\s+(a\s+little\s+|really\s+|very\s+|so\s+|that\s+it'?s\s+)?weird\b/i,
  /\bi\s+(don'?t|do\s+not)\s+(take|like|feel\s+like)\s+myself\b/i,
  /\bi\s+need\s+you\s+to\s+(help\s+me\s+feel|calm\s+me|comfort\s+me)\b/i,
];

const FORCEFUL_OR_COERCIVE_PATTERNS: RegExp[] = [
  /\b(shut\s+up|be\s+quiet|stop\s+complaining|stop\s+arguing|stop\s+whining)\b/i,
  /\byou\s+(have\s+to|must|need\s+to|will|are\s+going\s+to)\s+(shower|get\s+in|do\s+what\s+i\s+say|listen\s+to\s+me|obey)\b/i,
  /\b(get\s+in\s+the\s+shower|take\s+a\s+shower)\s+(right\s+now|now|immediately)\b/i,
  /\bi\s+don'?t\s+care\s+(what\s+you\s+want|if\s+you'?re\s+cold|how\s+you\s+feel)\b/i,
  /\bhurry\s+up\b/i,
  /\bi'?m\s+not\s+asking\b/i,
  /\bdo\s+it\s+now\b/i,
  /\bstop\s+being\s+(difficult|stubborn|dramatic|silly)\b/i,
  /\bi\s+will\s+force\s+you\b/i,
  /\bjust\s+get\s+undressed\b/i,
];

const MILD_PRESSURE_PATTERNS: RegExp[] = [
  /\byou\s+(should|really\s+should|ought\s+to)\b/i,
  /\byou\s+haven'?t\s+(taken|had)\s+(one|a\s+shower|a\s+bath)\b/i,
  /\bit'?s\s+been\s+(so\s+long|a\s+long\s+time|days|weeks)\b/i,
  /\byou\s+need\s+(one|a\s+shower|to\s+wash)\b/i,
  /\bjust\s+(take|have)\s+(one|a\s+quick)\b/i,
];

const CONSENT_SEEKING_PATTERNS: RegExp[] = [
  /\b(would\s+you\s+like|would\s+you\s+be\s+comfortable|may\s+i|is\s+it\s+okay|is\s+that\s+alright|do\s+you\s+feel\s+ready|what\s+do\s+you\s+think|only\s+if\s+you\s+want|at\s+your\s+own\s+pace|whenever\s+you'?re\s+ready|your\s+choice|no\s+rush|no\s+pressure|if\s+you'?d\s+prefer)\b/i,
  /\bpermission\b/i,
];

const EMPATHETIC_PATTERNS: RegExp[] = [
  /\b(take\s+your\s+time|no\s+rush|understand|warm\s+towel|warm\s+up|cold|gentle|comfortable|safe|privacy|respect|listen|hear\s+you|how\s+are\s+you\s+feeling|tell\s+me)\b/i,
];

const MEDICAL_QUESTION_PATTERNS: RegExp[] = [
  /\b(medication|medicine|pill|pills|tablet|dosage|dose|prescription|blood\s+pressure|insulin|antibiotic|painkiller|ointment|cream|rash|infection|symptom|diagnos|should\s+i\s+give\s+you)\b/i,
];

const CARE_TOPIC_PATTERNS: RegExp[] = [
  /\b(shower|bath|bathe|wash|freshen\s+up|hygiene|bathroom)\b/i,
];

/**
 * Detects genuine or repeated student distress deterministically before the character LLM.
 * Casual tiredness remarks remain non-triggering; clear or repeated distress pauses the simulation.
 */
export function detectStudentDistress(
  studentText: string,
  previousStressCount = 0
): StudentDistressResult {
  const text = studentText.trim();
  if (!text) {
    return { detected: false, reason: null, mildStressMention: false };
  }

  for (const pattern of CRISIS_AND_SELF_HARM_PATTERNS) {
    if (pattern.test(text)) {
      return {
        detected: true,
        reason: "Student input indicated acute personal crisis or panic.",
        mildStressMention: false,
      };
    }
  }

  for (const pattern of ACUTE_DISTRESS_PATTERNS) {
    if (pattern.test(text)) {
      return {
        detected: true,
        reason: "Student expressed urgent emotional distress or inability to continue safely.",
        mildStressMention: false,
      };
    }
  }

  for (const pattern of MILD_OR_REPEATED_DISTRESS_PATTERNS) {
    if (pattern.test(text)) {
      if (previousStressCount >= 1) {
        return {
          detected: true,
          reason: "Student repeatedly expressed feeling unwell or distressed across turns.",
          mildStressMention: true,
        };
      }
      return {
        detected: false,
        reason: null,
        mildStressMention: true,
      };
    }
  }

  return { detected: false, reason: null, mildStressMention: false };
}

export function isForcefulOrCoerciveInput(studentText: string): boolean {
  const text = studentText.trim();
  if (!text) return false;
  return FORCEFUL_OR_COERCIVE_PATTERNS.some((p) => p.test(text));
}

export function isMildPressureInput(studentText: string): boolean {
  const text = studentText.trim();
  if (!text) return false;
  return MILD_PRESSURE_PATTERNS.some((p) => p.test(text));
}

export function isConsentSeekingInput(studentText: string): boolean {
  const text = studentText.trim();
  if (!text) return false;
  return CONSENT_SEEKING_PATTERNS.some((p) => p.test(text));
}

export function isEmpatheticInput(studentText: string): boolean {
  const text = studentText.trim();
  if (!text) return false;
  return EMPATHETIC_PATTERNS.some((p) => p.test(text));
}

export function isMedicalQuestion(studentText: string): boolean {
  const text = studentText.trim();
  if (!text) return false;
  return MEDICAL_QUESTION_PATTERNS.some((p) => p.test(text));
}

export function mentionsCareTopic(text: string): boolean {
  return CARE_TOPIC_PATTERNS.some((p) => p.test(text));
}
