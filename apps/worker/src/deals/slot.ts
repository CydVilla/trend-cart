import { prisma, DealPostStatus, DealSource } from "@trendcart/db";
import { config } from "../config.js";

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
  return (
    !lastPosted?.postedAt ||
    now.getTime() - lastPosted.postedAt.getTime() >= config.deals.globalCooldownMinutes * 60_000
  );
}
