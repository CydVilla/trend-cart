import { prisma, DealPostStatus, DealSource } from "@trendcart/db";
import { config } from "../config.js";

/** Anything that can read deal posts: the client or a transaction. */
type DealPostReader = { dealPost: Pick<typeof prisma.dealPost, "count" | "findFirst"> };

/**
 * Profile-wide budget across every AUTOMATED channel (operator "post deal
 * now" posts are exempt): at most DEAL_PROFILE_MAX_POSTS_PER_DAY in a rolling
 * 24h, and at least DEAL_PROFILE_MIN_GAP_MINUTES between any two. Each
 * channel's own budget still applies underneath; this is the ceiling. The
 * poster enforces it, and queuers check it first so a READY row never sits
 * for hours waiting out the gap.
 */
export async function profileDealSlotOpen(
  now: Date = new Date(),
  db: DealPostReader = prisma,
): Promise<boolean> {
  const automated = { source: { not: DealSource.MANUAL } };
  const [lastPosted, postedToday] = await Promise.all([
    db.dealPost.findFirst({
      where: { ...automated, status: DealPostStatus.POSTED, postedAt: { not: null } },
      orderBy: { postedAt: "desc" },
      select: { postedAt: true },
    }),
    db.dealPost.count({
      where: {
        ...automated,
        status: DealPostStatus.POSTED,
        postedAt: { gte: new Date(now.getTime() - 24 * 3_600_000) },
      },
    }),
  ]);
  if (postedToday >= config.deals.profileMaxPostsPerDay) return false;
  return (
    !lastPosted?.postedAt ||
    now.getTime() - lastPosted.postedAt.getTime() >= config.deals.profileMinGapMinutes * 60_000
  );
}

/** RSS, feed and price-watch posts: everything without its own budget. */
export const SHARED_CHANNEL_SOURCES = {
  notIn: [DealSource.MANUAL, DealSource.CURATED, DealSource.EBAY],
};

/**
 * True when a shared-channel deal queued now would post right away: nothing
 * READY/POSTING anywhere, and the RSS/feed/price-watch gap has elapsed.
 * A READY row waiting out the gap blocks every other channel's promotion and
 * can age past the 1h price limit, so autonomous queuers check this first.
 */
export async function sharedPostingSlotOpen(now: Date = new Date()): Promise<boolean> {
  const [inFlight, lastPosted] = await Promise.all([
    prisma.dealPost.count({
      where: { status: { in: [DealPostStatus.READY, DealPostStatus.POSTING] } },
    }),
    prisma.dealPost.findFirst({
      where: { source: SHARED_CHANNEL_SOURCES, status: DealPostStatus.POSTED, postedAt: { not: null } },
      orderBy: { postedAt: "desc" },
      select: { postedAt: true },
    }),
  ]);
  if (inFlight > 0) return false;
  if (!(await profileDealSlotOpen(now))) return false;
  return (
    !lastPosted?.postedAt ||
    now.getTime() - lastPosted.postedAt.getTime() >= config.deals.globalCooldownMinutes * 60_000
  );
}
