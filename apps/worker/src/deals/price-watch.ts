import { prisma, DealPostStatus, DealSource, ListingOrigin, type TrackedListing } from "@trendcart/db";
import { canonicalAmazonUrl, composeDealPost, dealChannel, withAffiliateTag } from "@trendcart/shared";
import { config } from "../config.js";
import { createCatalogClient, CatalogAuthError, type CatalogClient } from "../creators-api.js";
import { getOperatorFlags } from "../heartbeat.js";
import { classifyAmazonItem, type AmazonCheck } from "./amazon-check.js";
import { SHARED_CHANNEL_SOURCES, sharedPostingSlotOpen } from "./slot.js";

/**
 * Price-drop watch: the watchlist alert, retooled to need no dashboard.
 *
 * Each run re-reads, through the free Creators API, the products people have
 * already clicked on (top N by human clicks over 60 days) plus any WATCHLIST
 * rows, and posts when Amazon itself cuts the price: Amazon-sold, at least
 * minDiscountPercent below Amazon's list price, and at least minDropPercent
 * below the last price this watch saw. The first sighting of a listing only
 * records its baseline. No LLM calls; ~1 API call per 10 listings.
 */

export type PriceWatchStats = { runs: number; checked: number; drops: number; queued: number; errors: number };

export function newPriceWatchStats(): PriceWatchStats {
  return { runs: 0, checked: 0, drops: 0, queued: 0, errors: 0 };
}

export type PriceWatchRules = {
  minDropPercent: number;
  minDiscountPercent: number;
  listingCooldownHours: number;
};

export type WatchDecision =
  /** Not sold new and in stock, or no answer: leave the baseline alone. */
  | { kind: "none" }
  /** Record this Amazon-sold price as the new baseline. */
  | { kind: "baseline"; priceCents: number }
  /** A qualifying cut: post it. */
  | { kind: "drop"; priceCents: number; wasPriceCents: number; discountPercent: number };

/** Pure: what one fresh API read means for one watched listing. */
export function priceWatchDecision(
  listing: Pick<TrackedListing, "lastPriceCents" | "lastPostedPriceCents" | "lastPostedAt">,
  check: AmazonCheck,
  observedAmazonPriceCents: number | null,
  rules: PriceWatchRules,
  now: Date = new Date(),
): WatchDecision {
  if (check.status !== "ok" || !check.soldByAmazon || observedAmazonPriceCents == null) {
    return { kind: "none" };
  }
  const baseline = listing.lastPriceCents;
  const price = check.price;
  const qualifies =
    price != null &&
    baseline != null &&
    price.discountPercent >= rules.minDiscountPercent &&
    price.priceCents <= Math.floor(baseline * (1 - rules.minDropPercent / 100)) &&
    (listing.lastPostedPriceCents == null || price.priceCents < listing.lastPostedPriceCents) &&
    (!listing.lastPostedAt ||
      now.getTime() - listing.lastPostedAt.getTime() >= rules.listingCooldownHours * 3_600_000);
  return qualifies && price
    ? { kind: "drop", ...price }
    : { kind: "baseline", priceCents: observedAmazonPriceCents };
}

export type PriceWatcher = { tick: () => Promise<void>; enabled: boolean };

export function createPriceWatcher(stats: PriceWatchStats): PriceWatcher {
  const watch = config.deals.priceWatch;
  let client: CatalogClient | null = watch.enabled ? createCatalogClient() : null;
  if (!client) {
    console.log(
      `  price watch:      disabled (${watch.enabled ? "no Creators API credentials" : "DEAL_PRICE_WATCH_ENABLED=false"})`,
    );
    return { tick: async () => {}, enabled: false };
  }
  console.log(
    `  price watch:      top ${watch.maxListings} clicked listings + watchlist, every ${watch.intervalMinutes}m, ` +
      `${watch.minDropPercent}% drop & ${watch.minDiscountPercent}% off, max ${watch.maxPostsPerDay}/day`,
  );
  const marketplace = config.creatorsApi.marketplace;
  const rules: PriceWatchRules = {
    minDropPercent: watch.minDropPercent,
    minDiscountPercent: watch.minDiscountPercent,
    listingCooldownHours: config.deals.perListingCooldownHours,
  };

  async function watchedListings(): Promise<TrackedListing[]> {
    const posts = await prisma.dealPost.findMany({
      where: {
        status: DealPostStatus.POSTED,
        postedAt: { gte: new Date(Date.now() - 60 * 24 * 3_600_000) },
        source: { not: DealSource.EBAY },
      },
      select: { id: true, listingId: true },
    });
    const listingOf = new Map(posts.map((p) => [p.id, p.listingId]));
    const links = await prisma.trackedLink.findMany({
      where: { kind: "deal", sourceId: { in: [...listingOf.keys()] }, clickCount: { gt: 0 } },
      select: { sourceId: true, clickCount: true },
    });
    const clicks = new Map<string, number>();
    for (const link of links) {
      const listingId = link.sourceId ? listingOf.get(link.sourceId) : undefined;
      if (listingId) clicks.set(listingId, (clicks.get(listingId) ?? 0) + link.clickCount);
    }
    const top = [...clicks.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, watch.maxListings)
      .map(([id]) => id);
    return prisma.trackedListing.findMany({
      where: {
        isActive: true,
        marketplace,
        OR: [{ id: { in: top } }, { origin: ListingOrigin.WATCHLIST }],
      },
    });
  }

  async function queueDrop(
    listing: TrackedListing,
    drop: Extract<WatchDecision, { kind: "drop" }>,
    title: string,
    now: Date,
  ): Promise<boolean> {
    const dayAgo = new Date(now.getTime() - 24 * 3_600_000);
    const active = [DealPostStatus.POSTED, DealPostStatus.POSTING, DealPostStatus.READY];
    const [own, shared] = await Promise.all([
      prisma.dealPost.count({
        where: { source: DealSource.AUTOMATED, status: { in: active }, createdAt: { gte: dayAgo } },
      }),
      prisma.dealPost.count({
        where: { source: SHARED_CHANNEL_SOURCES, status: { in: active }, createdAt: { gte: dayAgo } },
      }),
    ]);
    if (own >= watch.maxPostsPerDay || shared >= config.deals.maxPostsPerDay) return false;
    if (!config.bot.dryRun && !(await sharedPostingSlotOpen(now))) return false;

    const linkUrl = withAffiliateTag(
      canonicalAmazonUrl(listing.asin, marketplace),
      config.site.affiliateTags[dealChannel(DealSource.AUTOMATED, null)],
    );
    const composed = composeDealPost({
      title,
      salePriceCents: drop.priceCents,
      wasPriceCents: drop.wasPriceCents,
      currency: listing.currency,
      priceAsOf: now,
      linkUrl,
      maxLength: config.deals.postMaxLength,
      style: config.deals.postStyle,
    });
    if ("error" in composed) {
      console.warn(`[priceWatch] compose failed for ${listing.asin}: ${composed.error}`);
      return false;
    }
    await prisma.$transaction([
      prisma.dealPost.create({
        data: {
          listingId: listing.id,
          source: DealSource.AUTOMATED,
          status: config.bot.dryRun ? DealPostStatus.DRY_RUN : DealPostStatus.READY,
          salePriceCents: drop.priceCents,
          targetPriceCents: drop.priceCents,
          wasPriceCents: drop.wasPriceCents,
          currency: listing.currency,
          priceAsOf: now,
          saleVerifiedAt: now,
          linkUrl,
          postText: composed.text,
          linkAnchor: composed.anchor,
        },
      }),
      prisma.trackedListing.update({
        where: { id: listing.id },
        data: {
          lastPriceCents: drop.priceCents,
          lastPriceAsOf: now,
          lastPostedPriceCents: drop.priceCents,
          fullPriceCents: drop.wasPriceCents,
          lastCheckedAt: now,
        },
      }),
    ]);
    console.log(
      `[priceWatch] queued ${listing.asin} @ ${drop.priceCents}¢ (${drop.discountPercent}% off list)`,
    );
    return true;
  }

  let nextRunAt = 0;
  async function tick(): Promise<void> {
    if (!client || Date.now() < nextRunAt) return;
    if ((await getOperatorFlags()).paused) return;
    nextRunAt = Date.now() + watch.intervalMinutes * 60_000;
    stats.runs += 1;
    const listings = await watchedListings();
    let queuedThisRun = false;
    for (let i = 0; i < listings.length; i += 10) {
      const batch = listings.slice(i, i + 10);
      let items;
      try {
        items = await client.getItemsByAsin(batch.map((l) => l.asin));
      } catch (error) {
        stats.errors += 1;
        if (error instanceof CatalogAuthError) client = null;
        console.warn(`[priceWatch] lookup failed: ${error instanceof Error ? error.message : error}`);
        return; // next run retries the whole set
      }
      const now = new Date();
      for (const listing of batch) {
        stats.checked += 1;
        const item = items.get(listing.asin);
        const check = classifyAmazonItem(listing.asin, item);
        const decision = priceWatchDecision(listing, check, item?.soldByAmazon ? item.priceCents : null, rules, now);
        if (decision.kind === "drop") {
          stats.drops += 1;
          // One post per run. An unqueued drop keeps its old baseline so the
          // next run sees the same cut and tries again.
          if (!queuedThisRun) {
            queuedThisRun = await queueDrop(listing, decision, item?.title ?? listing.title, now);
            if (queuedThisRun) stats.queued += 1;
          }
          continue;
        }
        await prisma.trackedListing.update({
          where: { id: listing.id },
          data: {
            lastCheckedAt: now,
            ...(check.status === "unknown"
              ? {}
              : { lastAvailability: check.status === "unavailable" ? "unavailable" : "in stock" }),
            ...(decision.kind === "baseline"
              ? { lastPriceCents: decision.priceCents, lastPriceAsOf: now }
              : {}),
          },
        });
      }
    }
  }

  return { tick, enabled: true };
}
