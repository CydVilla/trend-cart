import assert from "node:assert/strict";
import { test } from "node:test";
import {
  avgTrend,
  coveredDays,
  diffLessons,
  emptyWeek,
  laneBoosts,
  ordersCell,
  ordersTrend,
  parseState,
  pickPrevious,
  rateTrend,
  ratio,
  renderReport,
  replyRoute,
  resolveBaseline,
  summarizeRouting,
  trendWords,
  verdictLine,
  windowDays,
  type ReportInput,
  type WeekMetrics,
} from "./learning-report.js";

const NOW = new Date("2026-11-30T14:00:00Z");

function week(over: Partial<WeekMetrics> = {}): WeekMetrics {
  return { ...emptyWeek(), ...over };
}

function input(over: Partial<ReportInput> = {}): ReportInput {
  return {
    now: NOW,
    lessons: { baseline: false, added: 0, removed: 0, total: 0 },
    current: week(),
    previous: week(),
    previousSource: "snapshot",
    laneBoostsNow: {},
    laneBoostsBefore: {},
    lanePosts: { current: {}, previous: {} },
    ...over,
  };
}

// ── lessons diff ──

test("lessons diff counts added and removed lines, ignoring blank lines and spacing", () => {
  const prev = "- keep this\n- drop this\n\n- same  spacing";
  const cur = "- keep this\n- same spacing\n- brand new\n- another new";
  assert.deepEqual(diffLessons(prev, cur), { baseline: false, added: 2, removed: 1, total: 4 });
});

test("lessons diff: unchanged, first run and empty sides", () => {
  assert.deepEqual(diffLessons("- a\n- b", "- a\n- b"), { baseline: false, added: 0, removed: 0, total: 2 });
  assert.deepEqual(diffLessons(null, "- a\n- b"), { baseline: true, added: 0, removed: 0, total: 2 });
  assert.deepEqual(diffLessons(null, null), { baseline: true, added: 0, removed: 0, total: 0 });
  assert.deepEqual(diffLessons("", "- a"), { baseline: false, added: 1, removed: 0, total: 1 });
  assert.deepEqual(diffLessons("- a", null), { baseline: false, added: 0, removed: 1, total: 0 });
});

test("lessons diff treats duplicate lines as a multiset", () => {
  assert.deepEqual(diffLessons("- a\n- a", "- a"), { baseline: false, added: 0, removed: 1, total: 1 });
});

// ── rates and routing ──

test("ratio never divides by zero", () => {
  assert.equal(ratio(0, 0), null);
  assert.equal(ratio(3, 0), null);
  assert.equal(ratio(0, 4), 0);
  assert.equal(ratio(1, 4), 0.25);
});

test("reply routing: self-approved vs escalated vs fact-rejected vs dry run", () => {
  const created = new Date("2026-11-29T10:00:00Z");
  const at = (ms: number) => new Date(created.getTime() + ms);
  const base = { status: "POSTED", factRejected: false, createdAt: created };
  // Self-approval stamps approvedAt before the row is written (fact check in between).
  assert.equal(replyRoute({ ...base, approvedAt: at(-45_000) }), "auto");
  assert.equal(replyRoute({ ...base, approvedAt: at(30_000) }), "auto"); // clock skew
  assert.equal(replyRoute({ ...base, approvedAt: at(15 * 60_000) }), "escalated"); // operator clicked later
  assert.equal(replyRoute({ ...base, status: "PENDING_APPROVAL", approvedAt: null }), "escalated");
  assert.equal(replyRoute({ ...base, status: "SKIPPED", factRejected: true, approvedAt: null }), "fact-rejected");
  assert.equal(replyRoute({ ...base, status: "DRY_RUN", approvedAt: null }), "dry-run");
});

test("routing summary excludes dry runs from every denominator", () => {
  assert.deepEqual(summarizeRouting(["dry-run", "auto", "auto", "escalated", "fact-rejected"]), {
    generated: 4,
    factRejected: 1,
    autoApproved: 2,
    escalated: 1,
  });
  assert.deepEqual(summarizeRouting([]), { generated: 0, factRejected: 0, autoApproved: 0, escalated: 0 });
});

// ── trends ──

test("rate trend: too little data below the sample floor or with no denominator", () => {
  assert.equal(rateTrend(null, 0.5, 0, 10), "too little data");
  assert.equal(rateTrend(0.5, 0.1, 4, 10), "too little data");
  assert.equal(rateTrend(0.5, 0.1, 10, 4), "too little data");
});

test("rate trend: a move under 5 points is flat, otherwise up or down", () => {
  assert.equal(rateTrend(0.22, 0.2, 10, 10), "flat");
  assert.equal(rateTrend(0.3, 0.2, 10, 10), "up");
  assert.equal(rateTrend(0.1, 0.2, 10, 10), "down");
});

test("avg trend: relative band, zero baselines and low data", () => {
  assert.equal(avgTrend(1.1, 1.0, 10, 10), "flat");
  assert.equal(avgTrend(1.5, 1.0, 10, 10), "up");
  assert.equal(avgTrend(0.5, 1.0, 10, 10), "down");
  assert.equal(avgTrend(0, 0, 10, 10), "flat");
  assert.equal(avgTrend(0.05, 0, 10, 10), "flat"); // under the 0.1 absolute floor
  assert.equal(avgTrend(0.5, 0, 10, 10), "up");
  assert.equal(avgTrend(3, 1, 2, 10), "too little data");
});

test("trend words name the good side", () => {
  assert.equal(trendWords("up", false), "up (worse)");
  assert.equal(trendWords("down", false), "down (good)");
  assert.equal(trendWords("up", true), "up (good)");
  assert.equal(trendWords("flat", true), "flat");
  assert.equal(trendWords("too little data", true), "too little data");
});

// ── windows, coverage, state ──

test("window days are whole UTC days before the run date", () => {
  assert.deepEqual(windowDays(NOW, 7), [
    "2026-11-23",
    "2026-11-24",
    "2026-11-25",
    "2026-11-26",
    "2026-11-27",
    "2026-11-28",
    "2026-11-29",
  ]);
  const prev = windowDays(NOW, 7, 7);
  assert.equal(prev[0], "2026-11-16");
  assert.equal(prev[6], "2026-11-22");
});

test("Associates coverage counts days inside any upload range", () => {
  const days = windowDays(NOW, 7);
  const d = (s: string) => new Date(`${s}T00:00:00Z`);
  assert.equal(coveredDays(days, []), 0);
  assert.equal(coveredDays(days, [{ fromDay: d("2026-11-01"), toDay: d("2026-11-30") }]), 7);
  assert.equal(
    coveredDays(days, [
      { fromDay: d("2026-11-20"), toDay: d("2026-11-25") },
      { fromDay: d("2026-11-28"), toDay: d("2026-12-02") },
    ]),
    5,
  );
});

test("parseState tolerates junk and fills missing metrics", () => {
  assert.equal(parseState(null), null);
  assert.equal(parseState("x"), null);
  assert.equal(parseState({ lessons: "a" }), null);
  const s = parseState({ generatedAt: "2026-11-23T14:00:00Z", lessons: "- a", metrics: { repliesPosted: 3 } });
  assert.equal(s?.metrics.repliesPosted, 3);
  assert.equal(s?.metrics.generated, 0);
  assert.deepEqual(s?.laneBoosts, {});
});

test("previous week uses the stored snapshot only when it is about a week old", () => {
  const recount = week({ repliesPosted: 9 });
  const snap = (daysAgo: number) => ({
    generatedAt: new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString(),
    lessons: null,
    metrics: week({ repliesPosted: 4 }),
    laneBoosts: {},
  });
  assert.equal(pickPrevious(snap(7), recount, NOW).source, "snapshot");
  assert.equal(pickPrevious(snap(7), recount, NOW).metrics.repliesPosted, 4);
  assert.equal(pickPrevious(snap(14), recount, NOW).source, "recount");
  assert.equal(pickPrevious(snap(1), recount, NOW).source, "recount");
  assert.equal(pickPrevious(null, recount, NOW).metrics.repliesPosted, 9);
});

test("snapshot comparison still recounts last week's Associates orders", () => {
  const recount = week({ repliesPosted: 9, orderedItems: 12, ordersCoveredDays: 7 });
  const baseline = {
    generatedAt: new Date(NOW.getTime() - 7 * 86_400_000).toISOString(),
    lessons: null,
    metrics: week({ repliesPosted: 4, orderedItems: null, ordersCoveredDays: 3 }),
    laneBoosts: {},
  };
  const prev = pickPrevious(baseline, recount, NOW);
  assert.equal(prev.source, "snapshot");
  assert.equal(prev.metrics.repliesPosted, 4); // engagement side stays frozen
  assert.equal(prev.metrics.orderedItems, 12);
  assert.equal(prev.metrics.ordersCoveredDays, 7);
});

test("parseState reads the carried-forward prior baseline", () => {
  const s = parseState({
    generatedAt: "2026-11-30T14:00:00Z",
    metrics: {},
    prior: { generatedAt: "2026-11-23T14:00:00Z", lessons: "- a", metrics: { repliesPosted: 2 } },
  });
  assert.equal(s?.prior?.metrics.repliesPosted, 2);
  assert.equal(s?.prior?.lessons, "- a");
  assert.equal(parseState({ generatedAt: "2026-11-30T14:00:00Z", metrics: {} })?.prior, null);
});

test("baseline: a same-week re-run keeps comparing against last week's snapshot and does not save", () => {
  const snap = (daysAgo: number, repliesPosted: number) => ({
    generatedAt: new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString(),
    lessons: "- old",
    metrics: week({ repliesPosted }),
    laneBoosts: { "recent-games": 3 },
  });
  const lastWeek = snap(7, 4);

  // First run ever: no baseline, save.
  assert.deepEqual(resolveBaseline(null, NOW), { baseline: null, save: true });

  // Normal weekly run: compare against the stored row, save it as the new prior.
  const weekly = resolveBaseline({ ...lastWeek, prior: null }, NOW);
  assert.equal(weekly.save, true);
  assert.equal(weekly.baseline?.metrics.repliesPosted, 4);
  assert.ok(weekly.baseline && !("prior" in weekly.baseline)); // no nesting

  // Re-run minutes after a run that already saved: same baseline, no save.
  const rerun = resolveBaseline({ ...snap(0.01, 9), prior: lastWeek }, NOW);
  assert.equal(rerun.save, false);
  assert.equal(rerun.baseline, lastWeek);
  assert.equal(pickPrevious(rerun.baseline, week(), NOW).source, "snapshot");

  // --force overwrites but still carries the old baseline forward.
  assert.deepEqual(resolveBaseline({ ...snap(1, 9), prior: lastWeek }, NOW, true), { baseline: lastWeek, save: true });

  // Re-run of the very first run: still no baseline, still no save.
  assert.deepEqual(resolveBaseline({ ...snap(0.01, 9), prior: null }, NOW), { baseline: null, save: false });
});

// ── lane boosts ──

test("lane boosts mirror the ranker: clicks lift a lane, unknown and old posts are ignored", () => {
  const post = (id: string, laneKey: string | null, daysAgo: number) => ({
    id,
    laneKey,
    postedAt: new Date(NOW.getTime() - daysAgo * 86_400_000),
    likeCount: 0,
    repostCount: 0,
    replyCount: 0,
    quoteCount: 0,
  });
  const boosts = laneBoosts(
    [post("a", "recent-games", 1), post("b", "other", 1), post("c", "nope", 1), post("d", "storage-ssd", 40)],
    [{ sourceId: "a", clickCount: 2 }],
    NOW,
  );
  assert.deepEqual(Object.keys(boosts), ["recent-games"]);
  assert.ok((boosts["recent-games"] ?? 0) > 0);
  assert.deepEqual(laneBoosts([], [], NOW), {});
});

// ── rendering ──

test("an all-zero week renders without NaN or Infinity and says too little data", () => {
  const md = renderReport(input());
  assert.doesNotMatch(md, /NaN|Infinity|undefined/);
  assert.match(md, /fact-check rejects too little data/);
  assert.match(md, /lessons unchanged/);
  assert.match(md, /\| Fact-check auto-reject rate \| — \(0\/0\) \| — \(0\/0\) \|/);
  assert.match(md, /n\/a \(no uploads cover this week\)/);
});

test("Associates orders: partial weeks show covered days and never a trend", () => {
  assert.equal(ordersCell(week()), "n/a (no uploads cover this week)");
  assert.equal(ordersCell(week({ orderedItems: 3, ordersCoveredDays: 4 })), "3 (covers 4 of 7 days)");
  assert.equal(ordersCell(week({ orderedItems: 0, ordersCoveredDays: 1 })), "0 (covers 1 of 7 days)");
  assert.equal(ordersCell(week({ orderedItems: 12, ordersCoveredDays: 7 })), "12");

  const full = (n: number) => week({ orderedItems: n, ordersCoveredDays: 7 });
  assert.equal(ordersTrend(full(20), full(10)), "up (good)");
  assert.equal(ordersTrend(full(10), full(10)), "flat");
  assert.equal(ordersTrend(week({ orderedItems: 1, ordersCoveredDays: 4 }), full(10)), "");
  assert.equal(ordersTrend(full(10), week()), "");

  const md = renderReport(
    input({ current: week({ orderedItems: 1, ordersCoveredDays: 4 }), previous: full(10) }),
  );
  assert.match(md, /\| Associates items ordered \| 1 \(covers 4 of 7 days\) \| 10 \| {2}\|/);
});

test("verdict reports real trends when both weeks have enough data", () => {
  const line = verdictLine({
    lessons: { baseline: false, added: 2, removed: 1, total: 8 },
    current: week({ generated: 20, factRejected: 2, autoApproved: 12, escalated: 6, repliesPosted: 10, replyLikes: 30, trackedReplies: 10, replyClicks: 5 }),
    previous: week({ generated: 20, factRejected: 6, autoApproved: 12, escalated: 2, repliesPosted: 10, replyLikes: 10, trackedReplies: 10, replyClicks: 5 }),
  });
  assert.equal(
    line,
    "lessons changed (+2 / −1 lines) · fact-check rejects down (good) · escalation up (worse) · engagement per reply up (good) · human clicks per reply flat",
  );
});

test("first run says the lessons baseline was stored", () => {
  const md = renderReport(input({ lessons: { baseline: true, added: 0, removed: 0, total: 6 }, previousSource: "recount" }));
  assert.match(md, /lessons baseline stored \(6 lines/);
  assert.match(md, /recounted today/);
});

test("report carries numbers only: orders and lane rows render, unknown lanes are dropped", () => {
  const md = renderReport(
    input({
      current: week({ orderedItems: 3, ordersCoveredDays: 7, dealPosts: 2 }),
      laneBoostsNow: { "recent-games": 7, bogus: 3 },
      laneBoostsBefore: { "recent-games": -5 },
      lanePosts: { current: { "recent-games": 2 }, previous: {} },
    }),
  );
  assert.match(md, /\| Associates items ordered \| 3 \|/);
  assert.match(md, /\| Recently released games \| 2 \| 0 \| \+7 \| -5 \|/);
  assert.doesNotMatch(md, /bogus/);
  assert.doesNotMatch(md, /https?:\/\/|@\w/);
});
