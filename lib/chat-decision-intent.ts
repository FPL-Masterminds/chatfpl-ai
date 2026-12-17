export type DecisionQuestionType =
  | "transfer"
  | "hit"
  | "captaincy"
  | "chip"
  | "comparison"
  | "differential"
  | "squad_review"
  | "general"
  | "casual";

export type RiskMode = "Protect" | "Balanced" | "Chase";

const MAX_TYPES = 2;

function normalize(message: string): string {
  return message.trim().toLowerCase().replace(/[?!.,"']/g, "").replace(/\s+/g, " ");
}

function isThanks(message: string): boolean {
  return /^(thanks|thank you|cheers|ta)( mate| pal| buddy)?$/.test(normalize(message));
}

/** Keyword classifier. At most two types. Casual is exclusive. */
export function detectDecisionQuestionTypes(
  message: string,
  conversational = false,
): DecisionQuestionType[] {
  if (conversational || isThanks(message)) return ["casual"];

  const lower = normalize(message);
  const found: DecisionQuestionType[] = [];
  const add = (type: DecisionQuestionType) => {
    if (found.length >= MAX_TYPES || found.includes(type)) return;
    found.push(type);
  };

  if (/(^|\s)-4\b|\b(minus 4|take a hit|worth a hit|took a (big )?hit|big hit)\b/.test(lower)) {
    add("hit");
  }
  if (/\b(wildcard|free hit|bench boost|triple captain|chips?)\b/.test(lower)) {
    add("chip");
  }
  if (/(?<!triple )(?<!bench )\b(captain|captaincy|armband)\b/.test(lower)) {
    add("captaincy");
  }
  if (
    /\b(transfer|transfers|bring in|who to get|who should i bring|should i get|sell|buy|replace|upgrade|roll my|roll the transfer|roll a transfer|price rises)\b/.test(
      lower,
    )
  ) {
    add("transfer");
  }
  if (/\b(vs|versus|compare|or)\b/.test(lower)) {
    add("comparison");
  }
  if (/\b(differential|differentials|hidden gem|punt|low owned|under \d+% own)\b/.test(lower)) {
    add("differential");
  }
  if (
    /\b(rate my team|review my squad|review my team|team structure|analyse my team|analyze my team)\b/.test(
      lower,
    ) ||
    /\bmy team\b/.test(lower)
  ) {
    add("squad_review");
  }

  if (!found.length) add("general");
  return found;
}

export function isStatLookup(message: string): boolean {
  const lower = normalize(message);
  return (
    /\bhow many\b/.test(lower) &&
    /\b(goals|assists|points|clean sheets|saves|yellow cards)\b/.test(lower)
  );
}

export function inferRiskMode(message: string): { mode: RiskMode; reason: string } {
  const lower = normalize(message);
  if (
    /\b(protect|protecting|mini-league lead|sitting on a lead|dont gamble|do not gamble|safe captain)\b/.test(
      lower,
    )
  ) {
    return { mode: "Protect", reason: "user asked to protect a lead" };
  }
  if (
    /\b(chase|chasing|catch up|points behind|need a differential|mini-league rival)\b/.test(lower)
  ) {
    return { mode: "Chase", reason: "user asked to chase" };
  }
  return { mode: "Balanced", reason: "default - user did not specify" };
}
