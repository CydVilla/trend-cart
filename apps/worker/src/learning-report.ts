/**
 * Pure logic behind the weekly learning report (scripts/learning-report.ts):
 * the lessons diff, rate maths, trend wording and markdown rendering. No DB
 * and no LLM here, so every piece is unit-tested (learning-report.test.ts).
 *
 * The report is filed as a GitHub issue, so it carries AGGREGATES ONLY — no
 * post or reply text, no handles, no URLs. The lessons are reported as line
 * COUNTS, never text: reflection is told to quote the operator's phrasing and
 * distils from post and audience-reply text, so a lesson line can carry
 * quoted words or a product a stranger named.
 */
import type { HighConversionLane } from "@trendcart/shared";
import { HIGH_CONVERSION_LANES, performanceBoost, type LanePerformance } from "./deals/rank.js";

/** Below this many items on either side, a week-over-week change is noise. */
export const MIN_SAMPLE = 5;
/** A rate must move at least this much (5 percentage points) to count. */
export const RATE_FLAT_BAND = 0.05;
/** A per-item average must move at least 20% (and at least 0.1) to count. */
export const AVG_FLAT_FRACTION = 0.2;
export const AVG_FLAT_MIN = 0.1;
/**
 * A self-approved reply has approvedAt set BEFORE its row is created (the
 * fact check runs in between), so approvedAt <= createdAt. An operator
 * approval comes later. The tolerance absorbs clock skew between the worker
 * (approvedAt) and Postgres (createdAt default).
 */
export const AUTO_APPROVAL_TOLERANCE_MS = 60_000;

// ── Lessons diff ────────────────────────────────────────────

export type LessonsDiff = {
  /** No stored lessons from a previous report: this run sets the baseline. */
  baseline: boolean;
  added: number;
  removed: number;
  /** Lines in the current lessons. */
  total: number;
};

function lessonLines(text: string | null | undefined): string[] {
  if (!text) return [];
  return text
    .split("\n")
    .map((l) => l.trim().replace(/\s+/g, " "))
    .filter((l) => l.length > 0);
}

/**
 * Line-level multiset diff. A reworded line counts as one removed plus one
 * added — this measures churn, not meaning.
 */
export function diffLessons(previous: string | null | undefined, current: string | null | undefined): LessonsDiff {
  const cur = lessonLines(current);
  if (previous === null || previous === undefined) {
    return { baseline: true, added: 0, removed: 0, total: cur.length };
  }
  const remaining = new Map<string, number>();
  for (const line of lessonLines(previous)) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of cur) {
    const n = remaining.get(line) ?? 0;
    if (n > 0) remaining.set(line, n - 1);
    else added += 1;
  }
  const removed = [...remaining.values()].reduce((sum, n) => sum + n, 0);
  return { baseline: false, added, removed, total: cur.length };
}

// ── Rates ───────────────────────────────────────────────────

/** n / d, or null when there is nothing to divide by. */
export function ratio(n: number, d: number): number | null {
  return d > 0 ? n / d : null;
}

export type ReplyRoute = "dry-run" | "fact-rejected" | "auto" | "escalated";

/** How one generated (linked) reply was routed. */
export function replyRoute(row: {
  status: string;
  factRejected: boolean;
  createdAt: Date;
  approvedAt: Date | null;
}): ReplyRoute {
  if (row.status === "DRY_RUN") return "dry-run";
  if (row.factRejected) return "fact-rejected";
  if (row.approvedAt && row.approvedAt.getTime() - row.createdAt.getTime() <= AUTO_APPROVAL_TOLERANCE_MS) {
    return "auto";
  }
  // Pending, approved later by the operator, rejected on the dashboard, or
  // lapsed in the queue: all of them went to a human.
  return "escalated";
}

export type ReplyRouting = {
  /** Generated, non-dry-run replies (the fact-check denominator). */
  generated: number;
  factRejected: number;
  autoApproved: number;
  escalated: number;
};

export function summarizeRouting(routes: ReplyRoute[]): ReplyRouting {
  const out: ReplyRouting = { generated: 0, factRejected: 0, autoApproved: 0, escalated: 0 };
  for (const r of routes) {
    if (r === "dry-run") continue;
    out.generated += 1;
    if (r === "fact-rejected") out.factRejected += 1;
    else if (r === "auto") out.autoApproved += 1;
    else out.escalated += 1;
  }
  return out;
}

// ── Weekly metrics ──────────────────────────────────────────

export type WeekMetrics = ReplyRouting & {
  repliesPosted: number;
  replyLikes: number;
  replyReposts: number;
  replyReplies: number;
  /** Posted product replies that have a click tracker (the clicks denominator). */
  trackedReplies: number;
  /** Human clicks (TrackedLink.clickCount, crawler-filtered at redirect time). */
  replyClicks: number;
  ratingsUp: number;
  ratingsDown: number;
  dealPosts: number;
  dealLikes: number;
  dealReposts: number;
  dealReplies: number;
  trackedDeals: number;
  dealClicks: number;
  /** Ordered items on the window's days covered by an Associates Orders
   *  upload; null when no day is covered. Partial when ordersCoveredDays < 7. */
  orderedItems: number | null;
  /** Days of the window covered by an Orders upload (0–7). */
  ordersCoveredDays: number;
};

export function emptyWeek(): WeekMetrics {
  return {
    generated: 0,
    factRejected: 0,
    autoApproved: 0,
    escalated: 0,
    repliesPosted: 0,
    replyLikes: 0,
    replyReposts: 0,
    replyReplies: 0,
    trackedReplies: 0,
    replyClicks: 0,
    ratingsUp: 0,
    ratingsDown: 0,
    dealPosts: 0,
    dealLikes: 0,
    dealReposts: 0,
    dealReplies: 0,
    trackedDeals: 0,
    dealClicks: 0,
    orderedItems: null,
    ordersCoveredDays: 0,
  };
}

/** YYYY-MM-DD for each of the `days` UTC calendar days ending the day before `end`. */
export function windowDays(end: Date, days: number, offsetDays = 0): string[] {
  const base = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  const out: string[] = [];
  for (let i = days + offsetDays; i > offsetDays; i -= 1) {
    out.push(new Date(base - i * 86_400_000).toISOString().slice(0, 10));
  }
  return out;
}

/** How many of `days` fall inside at least one upload's [fromDay, toDay]. */
export function coveredDays(days: string[], uploads: Array<{ fromDay: Date; toDay: Date }>): number {
  const ranges = uploads.map((u) => [u.fromDay.toISOString().slice(0, 10), u.toDay.toISOString().slice(0, 10)]);
  return days.filter((d) => ranges.some(([from, to]) => from! <= d && d <= to!)).length;
}

// ── Lane boosts ─────────────────────────────────────────────

// These mirror lanePerformance() in deals/suggest.ts (a closure there, so not
// importable). If that ranking changes, update these to match.
export const LANE_PERFORMANCE_WINDOW_MS = 30 * 24 * 3_600_000;
const LANE_MOMENTUM_WINDOW_MS = 7 * 24 * 3_600_000;
const LANE_MAX_CLICKS_PER_POST = 5;

/** The ranking boost each lane would get right now, keyed by lane slug. */
export function laneBoosts(
  posts: Array<{
    id: string;
    laneKey: string | null;
    postedAt: Date | null;
    likeCount: number;
    repostCount: number;
    replyCount: number;
    quoteCount: number;
  }>,
  links: Array<{ sourceId: string | null; clickCount: number }>,
  now: Date,
): Record<string, number> {
  const cutoff = now.getTime() - LANE_PERFORMANCE_WINDOW_MS;
  const momentumCutoff = now.getTime() - LANE_MOMENTUM_WINDOW_MS;
  const clicks = new Map<string, number>();
  const tracked = new Set<string>();
  for (const link of links) {
    if (!link.sourceId) continue;
    tracked.add(link.sourceId);
    clicks.set(link.sourceId, Math.min(LANE_MAX_CLICKS_PER_POST, (clicks.get(link.sourceId) ?? 0) + link.clickCount));
  }
  const perf = new Map<HighConversionLane, LanePerformance>();
  for (const post of posts) {
    if (!post.laneKey || !post.postedAt || post.postedAt.getTime() < cutoff) continue;
    if (!(post.laneKey in HIGH_CONVERSION_LANES) || post.laneKey === "other") continue;
    const lane = post.laneKey as HighConversionLane;
    const p = perf.get(lane) ?? { posts: 0, trackedPosts: 0, clicks: 0, engagements: 0, recentSuccesses: 0 };
    const postClicks = clicks.get(post.id) ?? 0;
    const raw = post.likeCount + post.replyCount + post.repostCount * 2 + post.quoteCount * 2;
    p.posts += 1;
    if (tracked.has(post.id)) p.trackedPosts += 1;
    p.clicks += postClicks;
    p.engagements += Math.min(3, raw);
    if (post.postedAt.getTime() >= momentumCutoff && (postClicks > 0 || raw >= 2)) p.recentSuccesses += 1;
    perf.set(lane, p);
  }
  const out: Record<string, number> = {};
  for (const [lane, p] of perf) out[lane] = performanceBoost(p);
  return out;
}

// ── Stored state ────────────────────────────────────────────

/** One report's snapshot: what a later run compares against. */
export type LearningReportSnapshot = {
  generatedAt: string;
  lessons: string | null;
  metrics: WeekMetrics;
  laneBoosts: Record<string, number>;
};

/**
 * BotMemory("learning-report").basis: the latest snapshot plus the baseline
 * that run compared against (`prior`), so a re-run in the same week can
 * compare against the same baseline instead of a minutes-old snapshot.
 */
export type LearningReportState = LearningReportSnapshot & {
  prior: LearningReportSnapshot | null;
};

/** A stored snapshot younger than this is the same week's run (a re-run). */
export const RERUN_WINDOW_DAYS = 6;

function parseSnapshot(raw: unknown): LearningReportSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.generatedAt !== "string" || !o.metrics || typeof o.metrics !== "object") return null;
  return {
    generatedAt: o.generatedAt,
    lessons: typeof o.lessons === "string" ? o.lessons : null,
    metrics: { ...emptyWeek(), ...(o.metrics as Partial<WeekMetrics>) },
    laneBoosts:
      o.laneBoosts && typeof o.laneBoosts === "object" ? (o.laneBoosts as Record<string, number>) : {},
  };
}

export function parseState(raw: unknown): LearningReportState | null {
  const snap = parseSnapshot(raw);
  if (!snap) return null;
  return { ...snap, prior: parseSnapshot((raw as Record<string, unknown>).prior) };
}

function ageDays(snap: LearningReportSnapshot, now: Date): number {
  return (now.getTime() - new Date(snap.generatedAt).getTime()) / 86_400_000;
}

/**
 * What this run compares against, and whether it may overwrite the stored
 * row. A stored snapshot under RERUN_WINDOW_DAYS old means this week's report
 * already ran (filing failed, or the job was re-run): compare against the
 * baseline THAT run used, and keep the row as it is so next week's run still
 * finds a week-old snapshot. `force` overwrites anyway (the baseline is still
 * carried forward as `prior`).
 */
export function resolveBaseline(
  stored: LearningReportState | null,
  now: Date,
  force = false,
): { baseline: LearningReportSnapshot | null; save: boolean } {
  if (stored && ageDays(stored, now) < RERUN_WINDOW_DAYS) {
    return { baseline: stored.prior, save: force };
  }
  if (!stored) return { baseline: null, save: true };
  const { generatedAt, lessons, metrics, laneBoosts } = stored;
  return { baseline: { generatedAt, lessons, metrics, laneBoosts }, save: true };
}

/**
 * Which numbers to show as "last week". Engagement and clicks keep growing
 * after a post goes out, so last week's posts re-counted today look better
 * than this week's younger ones. The snapshot the previous report stored was
 * taken when those posts were the same age, so it is preferred when it is
 * about a week old; otherwise the live recount is used and flagged.
 *
 * Associates orders don't grow with post age, and the snapshot froze them at
 * whatever had been uploaded by then, so they always come from the recount.
 */
export function pickPrevious(
  baseline: LearningReportSnapshot | null,
  recount: WeekMetrics,
  now: Date,
): { metrics: WeekMetrics; source: "snapshot" | "recount" } {
  if (baseline) {
    const age = ageDays(baseline, now);
    if (age >= 6 && age <= 8) {
      return {
        metrics: {
          ...baseline.metrics,
          orderedItems: recount.orderedItems,
          ordersCoveredDays: recount.ordersCoveredDays,
        },
        source: "snapshot",
      };
    }
  }
  return { metrics: recount, source: "recount" };
}

// ── Trends ──────────────────────────────────────────────────

export type Trend = "up" | "down" | "flat" | "too little data";

/** Week-over-week direction of a rate (0..1) given each side's sample size. */
export function rateTrend(cur: number | null, prev: number | null, curN: number, prevN: number): Trend {
  if (cur === null || prev === null || curN < MIN_SAMPLE || prevN < MIN_SAMPLE) return "too little data";
  const diff = cur - prev;
  if (Math.abs(diff) < RATE_FLAT_BAND) return "flat";
  return diff > 0 ? "up" : "down";
}

/** Week-over-week direction of a per-item average. */
export function avgTrend(cur: number | null, prev: number | null, curN: number, prevN: number): Trend {
  if (cur === null || prev === null || curN < MIN_SAMPLE || prevN < MIN_SAMPLE) return "too little data";
  const diff = cur - prev;
  if (Math.abs(diff) < Math.max(AVG_FLAT_MIN, Math.abs(prev) * AVG_FLAT_FRACTION)) return "flat";
  return diff > 0 ? "up" : "down";
}

/** "up (good)" / "down (worse)" when the direction has a clear good side. */
export function trendWords(trend: Trend, higherIsBetter: boolean): string {
  if (trend === "up") return higherIsBetter ? "up (good)" : "up (worse)";
  if (trend === "down") return higherIsBetter ? "down (worse)" : "down (good)";
  return trend;
}

// ── Rendering ───────────────────────────────────────────────

export type ReportInput = {
  now: Date;
  lessons: LessonsDiff;
  current: WeekMetrics;
  previous: WeekMetrics;
  previousSource: "snapshot" | "recount";
  laneBoostsNow: Record<string, number>;
  laneBoostsBefore: Record<string, number>;
  /** Deal posts per lane this week / last week (live counts). */
  lanePosts: { current: Record<string, number>; previous: Record<string, number> };
};

function pct(v: number | null): string {
  return v === null ? "—" : `${Math.round(v * 100)}%`;
}

function num(v: number | null, digits = 2): string {
  return v === null ? "—" : String(Number(v.toFixed(digits)));
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

function engagementPerPost(likes: number, reposts: number, replies: number, n: number): number | null {
  return ratio(likes + reposts + replies, n);
}

/** Derived rates and their trends, shared by the verdict and the table. */
function derive(cur: WeekMetrics, prev: WeekMetrics) {
  const factCur = ratio(cur.factRejected, cur.generated);
  const factPrev = ratio(prev.factRejected, prev.generated);
  const routedCur = cur.autoApproved + cur.escalated;
  const routedPrev = prev.autoApproved + prev.escalated;
  const escCur = ratio(cur.escalated, routedCur);
  const escPrev = ratio(prev.escalated, routedPrev);
  const engCur = engagementPerPost(cur.replyLikes, cur.replyReposts, cur.replyReplies, cur.repliesPosted);
  const engPrev = engagementPerPost(prev.replyLikes, prev.replyReposts, prev.replyReplies, prev.repliesPosted);
  const clkCur = ratio(cur.replyClicks, cur.trackedReplies);
  const clkPrev = ratio(prev.replyClicks, prev.trackedReplies);
  return {
    factCur,
    factPrev,
    factTrend: rateTrend(factCur, factPrev, cur.generated, prev.generated),
    routedCur,
    routedPrev,
    escCur,
    escPrev,
    escTrend: rateTrend(escCur, escPrev, routedCur, routedPrev),
    engCur,
    engPrev,
    engTrend: avgTrend(engCur, engPrev, cur.repliesPosted, prev.repliesPosted),
    clkCur,
    clkPrev,
    clkTrend: avgTrend(clkCur, clkPrev, cur.trackedReplies, prev.trackedReplies),
  };
}

export function verdictLine(input: Pick<ReportInput, "lessons" | "current" | "previous">): string {
  const { lessons } = input;
  const d = derive(input.current, input.previous);
  const lessonsPart = lessons.baseline
    ? `lessons baseline stored (${lessons.total} lines; changes show from next week)`
    : lessons.added === 0 && lessons.removed === 0
      ? "lessons unchanged"
      : `lessons changed (+${lessons.added} / −${lessons.removed} lines)`;
  return [
    lessonsPart,
    `fact-check rejects ${trendWords(d.factTrend, false)}`,
    `escalation ${trendWords(d.escTrend, false)}`,
    `engagement per reply ${trendWords(d.engTrend, true)}`,
    `human clicks per reply ${trendWords(d.clkTrend, true)}`,
  ].join(" · ");
}

/** "12", "3 (covers 4 of 7 days)" or "n/a (no uploads cover this week)". */
export function ordersCell(m: WeekMetrics): string {
  if (m.orderedItems === null || m.ordersCoveredDays === 0) return "n/a (no uploads cover this week)";
  if (m.ordersCoveredDays < 7) return `${m.orderedItems} (covers ${m.ordersCoveredDays} of 7 days)`;
  return String(m.orderedItems);
}

/** Orders trend: only when both weeks are fully covered — never from a partial week. */
export function ordersTrend(cur: WeekMetrics, prev: WeekMetrics): string {
  if (cur.orderedItems === null || prev.orderedItems === null) return "";
  if (cur.ordersCoveredDays < 7 || prev.ordersCoveredDays < 7) return "";
  return trendWords(avgTrend(cur.orderedItems, prev.orderedItems, MIN_SAMPLE, MIN_SAMPLE), true);
}

export function renderReport(input: ReportInput): string {
  const { current: cur, previous: prev } = input;
  const d = derive(cur, prev);
  const date = input.now.toISOString().slice(0, 10);
  const row = (label: string, a: string, b: string, trend = ""): string => `| ${label} | ${a} | ${b} | ${trend} |`;
  const frac = (n: number, total: number, r: number | null): string => `${pct(r)} (${n}/${total})`;
  const avg = (sum: number, n: number): string => num(ratio(sum, n));

  const lines = [
    `## Weekly learning report — ${date}`,
    ``,
    `**Verdict:** ${verdictLine(input)}`,
    ``,
    `Last 7 days vs the 7 before. Aggregates only. "too little data" means fewer than ${MIN_SAMPLE} items on a side, so no trend is claimed.`,
    ``,
    `| Metric | This week | Last week | Trend |`,
    `| --- | --- | --- | --- |`,
    row(
      "Lessons lines (added / removed)",
      input.lessons.baseline ? `${input.lessons.total} (baseline)` : `${input.lessons.total} (+${input.lessons.added} / −${input.lessons.removed})`,
      "",
    ),
    row("Replies generated", String(cur.generated), String(prev.generated)),
    row(
      "Fact-check auto-reject rate",
      frac(cur.factRejected, cur.generated, d.factCur),
      frac(prev.factRejected, prev.generated, d.factPrev),
      trendWords(d.factTrend, false),
    ),
    row(
      "Escalated to you (vs auto-approved)",
      frac(cur.escalated, d.routedCur, d.escCur),
      frac(prev.escalated, d.routedPrev, d.escPrev),
      trendWords(d.escTrend, false),
    ),
    row("Replies posted", String(cur.repliesPosted), String(prev.repliesPosted)),
    row("Avg likes / posted reply", avg(cur.replyLikes, cur.repliesPosted), avg(prev.replyLikes, prev.repliesPosted)),
    row("Avg reposts / posted reply", avg(cur.replyReposts, cur.repliesPosted), avg(prev.replyReposts, prev.repliesPosted)),
    row("Avg replies / posted reply", avg(cur.replyReplies, cur.repliesPosted), avg(prev.replyReplies, prev.repliesPosted)),
    row("Engagement / posted reply (sum)", num(d.engCur), num(d.engPrev), trendWords(d.engTrend, true)),
    row(
      "Human clicks / tracked reply",
      `${num(d.clkCur)} (${cur.replyClicks}/${cur.trackedReplies})`,
      `${num(d.clkPrev)} (${prev.replyClicks}/${prev.trackedReplies})`,
      trendWords(d.clkTrend, true),
    ),
    row("Your ratings 👍 / 👎", `${cur.ratingsUp} / ${cur.ratingsDown}`, `${prev.ratingsUp} / ${prev.ratingsDown}`),
    row("Deal posts", String(cur.dealPosts), String(prev.dealPosts)),
    row(
      "Deal engagement / post (likes+reposts+replies)",
      num(engagementPerPost(cur.dealLikes, cur.dealReposts, cur.dealReplies, cur.dealPosts)),
      num(engagementPerPost(prev.dealLikes, prev.dealReposts, prev.dealReplies, prev.dealPosts)),
      trendWords(
        avgTrend(
          engagementPerPost(cur.dealLikes, cur.dealReposts, cur.dealReplies, cur.dealPosts),
          engagementPerPost(prev.dealLikes, prev.dealReposts, prev.dealReplies, prev.dealPosts),
          cur.dealPosts,
          prev.dealPosts,
        ),
        true,
      ),
    ),
    row(
      "Human clicks / tracked deal",
      `${num(ratio(cur.dealClicks, cur.trackedDeals))} (${cur.dealClicks}/${cur.trackedDeals})`,
      `${num(ratio(prev.dealClicks, prev.trackedDeals))} (${prev.dealClicks}/${prev.trackedDeals})`,
    ),
    row("Associates items ordered", ordersCell(cur), ordersCell(prev), ordersTrend(cur, prev)),
  ];

  const lanes = [
    ...new Set([
      ...Object.keys(input.laneBoostsNow),
      ...Object.keys(input.laneBoostsBefore),
      ...Object.keys(input.lanePosts.current),
      ...Object.keys(input.lanePosts.previous),
    ]),
  ]
    .filter((l) => l in HIGH_CONVERSION_LANES && l !== "other")
    .sort();
  if (lanes.length > 0) {
    lines.push(
      ``,
      `### Deal lanes`,
      ``,
      `| Lane | Posts this week | Posts last week | Boost now | Boost at last report |`,
      `| --- | --- | --- | --- | --- |`,
    );
    for (const lane of lanes) {
      const label = HIGH_CONVERSION_LANES[lane as HighConversionLane].label;
      const now = input.laneBoostsNow[lane] ?? 0;
      const before = input.laneBoostsBefore[lane];
      lines.push(
        `| ${label} | ${input.lanePosts.current[lane] ?? 0} | ${input.lanePosts.previous[lane] ?? 0} | ${signed(now)} | ${before === undefined ? "—" : signed(before)} |`,
      );
    }
  }

  lines.push(
    ``,
    `<details><summary>How these are counted</summary>`,
    ``,
    `- Lessons: line counts only, never the text (lessons can quote posts or your notes, and this issue may be public). A reworded line counts as one removed and one added.`,
    `- Generated = linked replies created in the window, dry runs excluded. Escalated = went to your queue (pending, approved by you later, rejected or lapsed); auto = self-approved.`,
    `- Posted, engagement and clicks: posts that went out in the window, counted now. ${
      input.previousSource === "snapshot"
        ? "Last week's column is the snapshot the previous report took, so both weeks are counted at the same age (Associates orders are recounted today)."
        : "No week-old snapshot was stored, so last week was recounted today; its posts have had a week longer to collect engagement and clicks."
    }`,
    `- Clicks are the /r/ redirect's human count (crawlers filtered by click-filter.ts at click time) — an upper bound, not exact.`,
    `- Ratings are counted by when you rated. Orders come from uploaded Associates Orders reports (Pacific days); uploads lag, so a partly covered week shows the count for its covered days and no trend, and n/a when no day is covered.`,
    `- Lane boosts are the deal ranker's click/engagement bonus over the last 30 days (−5 to +24).`,
    ``,
    `</details>`,
  );
  return lines.join("\n");
}
