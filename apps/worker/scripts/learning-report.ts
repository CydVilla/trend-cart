/**
 * Weekly learning report: is the bot getting better week to week? Compares
 * the last 7 days with the 7 before — lessons churn, fact-check rejects,
 * escalations, engagement, human clicks, ratings, deal posts and lane boosts,
 * Associates orders. No LLM: database reads and arithmetic only.
 *
 * Reflection overwrites BotMemory("lessons") in place, so this script keeps
 * its own state in BotMemory("learning-report"): the lessons text and the
 * metrics as of this run, which next week's run diffs against. That upsert is
 * the script's ONLY write.
 *
 * Output: a markdown report on stdout (the calibration workflow files it as a
 * rolling issue labelled `learning-report`). Aggregates only — no post text,
 * handles or URLs. Pure logic and rendering live in src/learning-report.ts.
 *
 * Run: pnpm --filter @trendcart/worker learning-report
 * Env: DATABASE_URL.
 *   --no-save  report only; leave the stored baseline alone.
 *   --force    overwrite the stored row even when it is under 6 days old
 *              (by default a same-week re-run keeps it, so a failed issue
 *              filing or a job re-run doesn't replace last week's baseline).
 */
import { prisma, type Prisma } from "@trendcart/db";
import { FACTCHECK_REJECT_SKIP_REASON } from "../src/factcheck.js";
import {
  coveredDays,
  diffLessons,
  emptyWeek,
  LANE_PERFORMANCE_WINDOW_MS,
  laneBoosts,
  parseState,
  pickPrevious,
  renderReport,
  replyRoute,
  RERUN_WINDOW_DAYS,
  resolveBaseline,
  summarizeRouting,
  windowDays,
  type LearningReportState,
  type WeekMetrics,
} from "../src/learning-report.js";

const STATE_ID = "learning-report";
const LESSONS_ID = "lessons";
const DAY_MS = 86_400_000;

function sumClicks(links: Array<{ sourceId: string | null; clickCount: number }>): {
  tracked: number;
  clicks: number;
} {
  return {
    tracked: new Set(links.map((l) => l.sourceId).filter(Boolean)).size,
    clicks: links.reduce((sum, l) => sum + l.clickCount, 0),
  };
}

/**
 * One week's numbers: [from, to) for timestamps, `days` for Associates rows.
 * Independent queries run concurrently; the shared client's pool (4 by
 * default, DATABASE_CONNECTION_LIMIT) bounds the connections, extra queries
 * queue.
 */
async function weekMetrics(from: Date, to: Date, days: string[]): Promise<WeekMetrics> {
  const m = emptyWeek();
  const range = { gte: from, lt: to };
  const first = new Date(`${days[0]}T00:00:00Z`);
  const last = new Date(`${days[days.length - 1]}T00:00:00Z`);

  const [generated, posted, ratingsUp, ratingsDown, deals, uploads, orders] = await Promise.all([
    // Generated = rows that passed validation and got a link (skips, failures
    // and banter have no linkUrl).
    prisma.botReply.findMany({
      where: { createdAt: range, linkUrl: { not: null } },
      select: { status: true, skipReason: true, createdAt: true, approvedAt: true },
    }),
    prisma.botReply.findMany({
      where: { status: "POSTED", postedAt: range },
      select: { id: true, replyLikeCount: true, replyRepostCount: true, replyReplyCount: true },
    }),
    prisma.botReply.count({ where: { operatorRating: "up", ratedAt: range } }),
    prisma.botReply.count({ where: { operatorRating: "down", ratedAt: range } }),
    prisma.dealPost.findMany({
      where: { status: "POSTED", postedAt: range },
      select: { id: true, likeCount: true, repostCount: true, replyCount: true },
    }),
    prisma.associatesReportUpload.findMany({
      where: { kind: "ORDERS", fromDay: { lte: last }, toDay: { gte: first } },
      select: { fromDay: true, toDay: true },
    }),
    prisma.associatesReportRow.aggregate({
      where: { kind: "ORDERS", day: { gte: first, lte: last } },
      _sum: { items: true },
    }),
  ]);

  Object.assign(
    m,
    summarizeRouting(
      generated.map((r) =>
        replyRoute({ ...r, factRejected: r.skipReason === FACTCHECK_REJECT_SKIP_REASON }),
      ),
    ),
  );
  m.repliesPosted = posted.length;
  for (const r of posted) {
    m.replyLikes += r.replyLikeCount;
    m.replyReposts += r.replyRepostCount;
    m.replyReplies += r.replyReplyCount;
  }
  m.ratingsUp = ratingsUp;
  m.ratingsDown = ratingsDown;
  m.dealPosts = deals.length;
  for (const d of deals) {
    m.dealLikes += d.likeCount;
    m.dealReposts += d.repostCount;
    m.dealReplies += d.replyCount;
  }

  const [replyLinks, dealLinks] = await Promise.all([
    posted.length > 0
      ? prisma.trackedLink.findMany({
          where: { kind: "reply", sourceId: { in: posted.map((r) => r.id) } },
          select: { sourceId: true, clickCount: true },
        })
      : [],
    deals.length > 0
      ? prisma.trackedLink.findMany({
          where: { kind: "deal", sourceId: { in: deals.map((d) => d.id) } },
          select: { sourceId: true, clickCount: true },
        })
      : [],
  ]);
  const rc = sumClicks(replyLinks);
  m.trackedReplies = rc.tracked;
  m.replyClicks = rc.clicks;
  const dc = sumClicks(dealLinks);
  m.trackedDeals = dc.tracked;
  m.dealClicks = dc.clicks;

  // Associates Orders rows are hand-uploaded and lag, so a missing day means
  // "not uploaded", not "no orders": the count covers only the uploaded days
  // and the report shows that coverage (n/a when no day is covered).
  m.ordersCoveredDays = coveredDays(days, uploads);
  if (m.ordersCoveredDays > 0) m.orderedItems = orders._sum.items ?? 0;
  return m;
}

async function laneSnapshot(now: Date, curStart: Date, prevStart: Date) {
  const posts = await prisma.dealPost.findMany({
    where: {
      status: "POSTED",
      laneKey: { not: null },
      postedAt: { gte: new Date(now.getTime() - LANE_PERFORMANCE_WINDOW_MS) },
    },
    select: {
      id: true,
      laneKey: true,
      postedAt: true,
      likeCount: true,
      repostCount: true,
      replyCount: true,
      quoteCount: true,
    },
  });
  const links =
    posts.length > 0
      ? await prisma.trackedLink.findMany({
          where: { kind: "deal", sourceId: { in: posts.map((p) => p.id) } },
          select: { sourceId: true, clickCount: true },
        })
      : [];
  const current: Record<string, number> = {};
  const previous: Record<string, number> = {};
  for (const p of posts) {
    if (!p.laneKey || !p.postedAt) continue;
    if (p.postedAt >= curStart) current[p.laneKey] = (current[p.laneKey] ?? 0) + 1;
    else if (p.postedAt >= prevStart) previous[p.laneKey] = (previous[p.laneKey] ?? 0) + 1;
  }
  return { boosts: laneBoosts(posts, links, now), lanePosts: { current, previous } };
}

async function main(): Promise<void> {
  const now = new Date();
  const curStart = new Date(now.getTime() - 7 * DAY_MS);
  const prevStart = new Date(now.getTime() - 14 * DAY_MS);

  const [current, recount, lanes, lessonsRow, stateRow] = await Promise.all([
    weekMetrics(curStart, now, windowDays(now, 7)),
    weekMetrics(prevStart, curStart, windowDays(now, 7, 7)),
    laneSnapshot(now, curStart, prevStart),
    prisma.botMemory.findUnique({ where: { id: LESSONS_ID } }),
    prisma.botMemory.findUnique({ where: { id: STATE_ID } }),
  ]);
  const stored = parseState(stateRow?.basis ?? null);
  const lessonsNow = lessonsRow?.content ?? null;
  // A re-run in the same week compares against the baseline the first run
  // used and leaves the stored row alone (unless --force).
  const { baseline, save } = resolveBaseline(stored, now, process.argv.includes("--force"));
  const previous = pickPrevious(baseline, recount, now);

  const report = renderReport({
    now,
    // No baseline = first run: there is nothing to diff against yet.
    lessons: diffLessons(baseline ? baseline.lessons ?? "" : null, lessonsNow),
    current,
    previous: previous.metrics,
    previousSource: previous.source,
    laneBoostsNow: lanes.boosts,
    laneBoostsBefore: baseline?.laneBoosts ?? {},
    lanePosts: lanes.lanePosts,
  });
  console.log(report);

  if (process.argv.includes("--no-save")) return;
  if (!save) {
    console.error(
      `learning-report: baseline kept (stored report is under ${RERUN_WINDOW_DAYS} days old; pass --force to overwrite)`,
    );
    return;
  }
  const state: LearningReportState = {
    generatedAt: now.toISOString(),
    lessons: lessonsNow,
    metrics: current,
    laneBoosts: lanes.boosts,
    prior: baseline,
  };
  await prisma.botMemory.upsert({
    where: { id: STATE_ID },
    create: { id: STATE_ID, content: report, basis: state as unknown as Prisma.InputJsonValue },
    update: { content: report, basis: state as unknown as Prisma.InputJsonValue },
  });
}

main()
  .catch((e) => {
    console.error("LEARNING REPORT FAILED:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
