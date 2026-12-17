import assert from "node:assert/strict";
import test from "node:test";
import {
  computeFreeTransfersAvailable,
  formatDecisionContextBlock,
  formatRecentHits,
  type FplHistoryGw,
} from "./chat-decision-context";
import { detectDecisionQuestionTypes, inferRiskMode } from "./chat-decision-intent";

function row(
  event: number,
  transfers: number,
  cost = 0,
  rank: number | null = 1000,
): FplHistoryGw {
  return {
    event,
    overallRank: rank,
    eventTransfers: transfers,
    eventTransfersCost: cost,
  };
}

test("free transfers bank up to 5 and reset after a hit", () => {
  const banked = computeFreeTransfersAvailable({
    history: [row(1, 0), row(2, 0), row(3, 0), row(4, 0)],
    chips: [],
    planningEventId: 5,
    unlimited: false,
  });
  assert.equal(banked.available, 5);

  const afterHit = computeFreeTransfersAvailable({
    history: [row(1, 2, 4)],
    chips: [],
    planningEventId: 2,
    unlimited: false,
  });
  assert.equal(afterHit.available, 1);
});

test("wildcard week does not spend or grant a free transfer", () => {
  const result = computeFreeTransfersAvailable({
    history: [row(1, 0), row(2, 0), row(3, 12)],
    chips: [{ name: "wildcard", event: 3 }],
    planningEventId: 4,
    unlimited: false,
  });
  assert.equal(result.available, 3);
});

test("step 7 question types", () => {
  const cases: Array<[string, string[]]> = [
    ["Should I take a -4 to bring in Saka for a blanking player?", ["hit", "transfer"]],
    ["Saka has blanked twice. Should I sell?", ["transfer"]],
    ["Saka scored a hat-trick. Should I buy him?", ["transfer"]],
    ["Who should I captain this week?", ["captaincy"]],
    ["Who should I captain? I'm protecting a mini-league lead.", ["captaincy"]],
    ["Who should I captain? I need to catch up 80 points.", ["captaincy"]],
    ["Should I roll my transfer?", ["transfer"]],
    ["Is it time to wildcard?", ["chip"]],
    ["When should I use my triple captain?", ["chip"]],
    ["Should I bench boost this week?", ["chip"]],
    ["Rate my team.", ["squad_review"]],
    ["Haaland or Salah?", ["comparison"]],
    ["Is a cheap defender worth it?", ["general"]],
    ["Should I get Saka before his price rises?", ["transfer"]],
    ["I took a big hit and lost rank, what now?", ["hit"]],
    ["Best differential for this gameweek?", ["differential"]],
    ["Who are the best DEFCON defenders?", ["general"]],
    ["What chips do I have left?", ["chip"]],
    ["thanks mate", ["casual"]],
    ["How many goals has Haaland scored?", ["general"]],
  ];

  for (const [message, expected] of cases) {
    assert.deepEqual(detectDecisionQuestionTypes(message), expected, message);
  }
});

test("risk mode comes from wording and defaults to balanced", () => {
  assert.equal(
    inferRiskMode("Who should I captain? I'm protecting a mini-league lead.").mode,
    "Protect",
  );
  assert.equal(inferRiskMode("I need to catch up 80 points.").mode, "Chase");
  assert.equal(inferRiskMode("Who should I captain this week?").mode, "Balanced");
});

test("casual messages get no decision block", () => {
  const block = formatDecisionContextBlock({
    message: "thanks mate",
    planningEventId: 10,
    unlimitedTransfers: false,
    source: null,
  });
  assert.equal(block, "");
});

test("a used bench boost is named and cannot be recommended again this half", () => {
  const block = formatDecisionContextBlock({
    message: "Should I bench boost this week? My bench is weak.",
    planningEventId: 16,
    unlimitedTransfers: false,
    source: {
      overallRank: 100000,
      history: [row(15, 1, 0, 100000)],
      playedChips: [{ name: "bboost", event: 13 }],
    },
  });
  assert.match(block, /Already used this half: Bench Boost \(GW13\)/);
  assert.match(block, /Do not recommend playing a used chip again this half/);
  assert.doesNotMatch(block, /Available this half:.*bboost/);
});

test("recent hits only include the last five gameweeks", () => {
  const text = formatRecentHits(
    [row(2, 2, 4), row(8, 2, 4), row(9, 1, 0)],
    10,
  );
  assert.match(text, /-4 in GW8/);
  assert.doesNotMatch(text, /GW2/);
});
