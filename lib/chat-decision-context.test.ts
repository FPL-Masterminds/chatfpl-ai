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
  assert.doesNotMatch(block, /Second-half chip rules are now in force/);
});

test("second-half chip rules turn on at GW20 and stay off through GW19", () => {
  const throughGw19 = formatDecisionContextBlock({
    message: "Should I bench boost this week?",
    planningEventId: 19,
    unlimitedTransfers: false,
    source: null,
  });
  assert.doesNotMatch(throughGw19, /Second-half chip rules are now in force/);

  const fromGw20 = formatDecisionContextBlock({
    message: "When should I use my chips?",
    planningEventId: 20,
    unlimitedTransfers: false,
    source: null,
  });
  assert.match(fromGw20, /Second-half chip rules are now in force \(GW20-38\)/);
  assert.match(fromGw20, /play Wildcard first, then Bench Boost/);
  assert.match(fromGw20, /severe blank or a concentrated double/);
  assert.match(fromGw20, /double gameweek or an elite home fixture/);

  const statLookup = formatDecisionContextBlock({
    message: "How many goals has Haaland scored?",
    planningEventId: 22,
    unlimitedTransfers: false,
    source: null,
  });
  assert.doesNotMatch(statLookup, /Second-half chip rules are now in force/);
});

test("a buy question about an owned player must open with hold", () => {
  const block = formatDecisionContextBlock({
    message: "Should I buy Nicolas Jackson?",
    planningEventId: 16,
    unlimitedTransfers: false,
    source: null,
    squadWebNames: ["Haaland", "N.Jackson", "Wirtz"],
  });
  assert.match(block, /owns only these web_names: Haaland, N\.Jackson, Wirtz/);
  assert.match(block, /This question names an owned player: N\.Jackson/);
  assert.match(block, /first sentence must say the user already owns them/);
  assert.match(block, /Do not open with a buy/);
});

test("a captain question can only armband owned players", () => {
  const block = formatDecisionContextBlock({
    message: "Who should I captain this week?",
    planningEventId: 16,
    unlimitedTransfers: false,
    source: null,
    squadWebNames: ["Haaland", "Wirtz", "N.Jackson"],
  });
  assert.match(block, /Captain and vice-captain must both be web_names from that squad list/);
  assert.match(block, /Do not name anyone outside the list as captain/);
});

test("a transfer question does not add the captain ownership line", () => {
  const block = formatDecisionContextBlock({
    message: "Should I roll my free transfer?",
    planningEventId: 16,
    unlimitedTransfers: false,
    source: null,
    squadWebNames: ["Haaland", "Wirtz"],
  });
  assert.doesNotMatch(block, /Captain and vice-captain must both be/);
});

test("an outsider is not described as a possible squad injury", () => {
  const block = formatDecisionContextBlock({
    message: "Is it time to wildcard? I've got two injuries and my fixtures turn.",
    planningEventId: 16,
    unlimitedTransfers: false,
    source: null,
    squadWebNames: ["Haaland", "Calvert-Lewin", "Van Hecke"],
  });
  assert.match(block, /Anyone not in that list is not in the squad/);
  assert.match(block, /Do not write "if they are in your squad"/);
  assert.doesNotMatch(block, /This question names an owned player/);
});

test("recent hits only include the last five gameweeks", () => {
  const text = formatRecentHits(
    [row(2, 2, 4), row(8, 2, 4), row(9, 1, 0)],
    10,
  );
  assert.match(text, /-4 in GW8/);
  assert.doesNotMatch(text, /GW2/);
});
