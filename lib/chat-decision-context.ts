import { formatFplChipContextForChat } from "./fpl-chip-availability";
import {
  detectDecisionQuestionTypes,
  inferRiskMode,
  isStatLookup,
  type DecisionQuestionType,
} from "./chat-decision-intent";

export type FplHistoryGw = {
  event: number;
  overallRank: number | null;
  eventTransfers: number;
  eventTransfersCost: number;
};

export type FplDecisionSource = {
  overallRank: number | null;
  history: FplHistoryGw[];
  playedChips: { name: string; event: number }[];
};

const FT_CAP = 5;
const CHIP_PRESERVES_FT = new Set(["wildcard", "freehit"]);
const CHIP_NAMES: Record<string, string> = {
  wildcard: "Wildcard",
  freehit: "Free Hit",
  bboost: "Bench Boost",
  "3xc": "Triple Captain",
};

/**
 * Free transfers available for the next deadline.
 * Start on 1. Each non-chip week: min(5, max(0, available - transfers made) + 1).
 * Wildcard and Free Hit weeks carry the bank unchanged (no spend, no extra FT).
 * Only gameweeks before planningEventId are counted.
 */
export function computeFreeTransfersAvailable(input: {
  history: FplHistoryGw[];
  chips: { name: string; event: number }[];
  planningEventId: number;
  unlimited: boolean;
}): { available: number | null; label: string } {
  if (input.unlimited) {
    return {
      available: null,
      label: "unlimited until the Gameweek 1 deadline",
    };
  }

  const rows = input.history
    .filter((row) => row.event > 0 && row.event < input.planningEventId)
    .sort((a, b) => a.event - b.event);

  if (rows.length === 0 && input.planningEventId > 1) {
    return {
      available: null,
      label: "unknown (no completed gameweeks in team history)",
    };
  }

  const chipByEvent = new Map(input.chips.map((chip) => [chip.event, chip.name]));
  let available = 1;
  for (const row of rows) {
    const chip = chipByEvent.get(row.event);
    if (chip && CHIP_PRESERVES_FT.has(chip)) continue;
    const made = Math.max(0, row.eventTransfers);
    available = Math.min(FT_CAP, Math.max(0, available - made) + 1);
  }

  return {
    available,
    label: `${available} (bank cap ${FT_CAP})`,
  };
}

export function formatRankTrend(history: FplHistoryGw[], take = 5): string {
  const ranked = history
    .filter((row) => row.overallRank != null && row.overallRank > 0)
    .sort((a, b) => a.event - b.event)
    .slice(-take);

  if (ranked.length < 2) return "unknown";

  const first = ranked[0];
  const last = ranked[ranked.length - 1];
  const start = first.overallRank as number;
  const end = last.overallRank as number;
  const delta = start - end;
  const direction =
    delta > 0
      ? `improved ${delta.toLocaleString("en-GB")} places`
      : delta < 0
        ? `dropped ${Math.abs(delta).toLocaleString("en-GB")} places`
        : "unchanged";

  const path = ranked
    .map((row) => `GW${row.event} ${row.overallRank?.toLocaleString("en-GB")}`)
    .join(" -> ");

  return `${path} (${direction} over ${ranked.length} gameweeks). Lower rank number is better.`;
}

export function formatRecentHits(history: FplHistoryGw[], planningEventId: number): string {
  const recent = history
    .filter((row) => row.event < planningEventId && row.event >= planningEventId - 5)
    .sort((a, b) => a.event - b.event);

  const hits = recent.filter((row) => row.eventTransfersCost > 0);
  if (!hits.length) return "none in the last 5 gameweeks";
  return hits.map((row) => `-${row.eventTransfersCost} in GW${row.event}`).join("; ");
}

function usedChipsThisHalf(
  playedChips: { name: string; event: number }[],
  planningEventId: number,
): string {
  const secondHalf = planningEventId >= 20;
  const start = secondHalf ? 20 : 1;
  const end = secondHalf ? 38 : 19;
  const used = playedChips
    .filter((chip) => chip.name && chip.event >= start && chip.event <= end)
    .sort((a, b) => a.event - b.event);
  if (!used.length) return "Already used this half: none.";
  const names = used
    .map((chip) => `${CHIP_NAMES[chip.name] ?? chip.name} (GW${chip.event})`)
    .join(", ");
  return `Already used this half: ${names}. Do not recommend playing a used chip again this half. The next copy is the other half's set.`;
}

function chipWindowLine(
  playedChips: { name: string; event: number }[],
  planningEventId: number,
): string {
  const used = usedChipsThisHalf(playedChips, planningEventId);
  if (planningEventId >= 20) {
    const second = formatFplChipContextForChat(playedChips, planningEventId);
    return `First-half chips have expired. Second-half set is active. Available now: ${second.chipsStillAvailableSummary}. ${used}`;
  }

  const left = Math.max(0, 19 - planningEventId + 1);
  const current = formatFplChipContextForChat(playedChips, planningEventId);
  return `First-half chips expire at the GW19 deadline (${left} gameweeks left). Available this half: ${current.chipsStillAvailableSummary}. ${used}`;
}

/** Turns on by itself once the planning gameweek is 20 or later. No prompt edit required. */
function secondHalfChipRules(planningEventId: number): string {
  if (planningEventId < 20) return "";
  return [
    "Second-half chip rules are now in force (GW20-38). First-half chips expired at the GW19 deadline and do not carry over. Use these rules whenever you advise on a chip.",
    "Wildcard: for fixture rescheduling or a late-season role change that needs a reshape. Never after one bad week.",
    "Bench Boost: only when the bench is naturally playable. If Wildcard is also still available, play Wildcard first, then Bench Boost while that squad can still field 15. Do not build an expensive bench just for the chip.",
    "Free Hit: for a severe blank or a concentrated double, when a one-week squad clearly beats the real one.",
    "Triple Captain: a premium on a double gameweek or an elite home fixture, with high minutes confidence. Take that opportunity when it appears rather than saving it into a corner.",
    "Do not recommend a chip that is already used this half.",
  ].join(" ");
}

function ownedNamedInQuestion(message: string, webNames: string[]): string[] {
  const lower = message.toLowerCase();
  return webNames.filter((webName) => {
    const keys = webName
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((part) => part.length >= 5);
    return keys.some((key) => lower.includes(key));
  });
}

function squadOwnershipLine(message: string, webNames: string[]): string {
  if (!webNames.length) return "";
  const named = ownedNamedInQuestion(message, webNames);
  const lines = [
    `Squad ownership: the user owns only these web_names: ${webNames.join(", ")}.`,
    'Anyone not in that list is not in the squad. Do not call them a squad injury, a team problem, or a sell. Do not write "if they are in your squad".',
  ];
  if (named.length) {
    lines.push(
      `This question names an owned player: ${named.join(", ")}. The first sentence must say the user already owns them. Do not open with a buy.`,
    );
  }
  return lines.join(" ");
}

export function formatDecisionContextBlock(input: {
  message: string;
  conversational?: boolean;
  planningEventId: number;
  unlimitedTransfers: boolean;
  source: FplDecisionSource | null;
  squadWebNames?: string[];
}): string {
  const types = detectDecisionQuestionTypes(input.message, input.conversational);
  if (types.length === 1 && types[0] === "casual") return "";

  const risk = inferRiskMode(input.message);
  const lines = [
    "DECISION CONTEXT:",
    `Question type: ${types.join(", ")}`,
    `Risk mode: ${risk.mode} (${risk.reason})`,
  ];

  if (isStatLookup(input.message)) {
    lines.push("Answer length: short stat lookup. Do not run a transfer, captain, or chip playbook.");
  }

  if (!input.source) {
    lines.push("Free transfers available: unknown (FPL Team ID not linked)");
    lines.push("Rank trend: unknown");
    lines.push("Recent hits: unknown");
  } else {
    const ft = computeFreeTransfersAvailable({
      history: input.source.history,
      chips: input.source.playedChips,
      planningEventId: input.planningEventId,
      unlimited: input.unlimitedTransfers,
    });
    lines.push(`Free transfers available: ${ft.label}`);
    if (input.source.overallRank) {
      lines.push(
        `Overall rank now: ${input.source.overallRank.toLocaleString("en-GB")}`,
      );
    }
    lines.push(`Rank trend: ${formatRankTrend(input.source.history)}`);
    lines.push(`Recent hits: ${formatRecentHits(input.source.history, input.planningEventId)}`);
    lines.push(chipWindowLine(input.source.playedChips, input.planningEventId));
  }

  if (!isStatLookup(input.message)) {
    const halfRules = secondHalfChipRules(input.planningEventId);
    if (halfRules) lines.push(halfRules);
  }

  const squadNames = input.squadWebNames ?? [];
  const ownership = squadOwnershipLine(input.message, squadNames);
  if (ownership) lines.push(ownership);
  if (squadNames.length && types.includes("captaincy")) {
    lines.push(
      "Captain and vice-captain must both be web_names from that squad list. Do not name anyone outside the list as captain, vice-captain, or a captain alternative.",
    );
  }

  lines.push(
    "Apply the matching playbook from your instructions. Do not list the playbook steps in your answer. Do not add a risk-mode footer.",
  );
  return lines.join("\n");
}

export function questionTypesForTests(message: string, conversational = false): DecisionQuestionType[] {
  return detectDecisionQuestionTypes(message, conversational);
}
