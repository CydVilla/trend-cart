import { productMatchConfidence } from "@trendcart/shared";
import { config } from "./config.js";
import {
  createCatalogClient,
  CatalogAuthError,
  type CatalogClient,
  type CatalogItem,
} from "./creators-api.js";

/**
 * Real-time orderability check for reply search links, behind PA-API keys.
 *
 * The operator's 👎 ratings cluster on two failure modes the classifier can
 * only guess at from training data: products that don't exist yet and
 * sold-out/collector-only items. When PA-API credentials exist, ask Amazon
 * directly whether the reply's search query returns anything a buyer can
 * order NEW and IN STOCK right now — and demote the link when it doesn't.
 *
 * Best-effort by design: with no keys, on API errors, or at the daily call
 * cap the answer is "unknown" and the reply pipeline proceeds exactly as
 * before. Only a definitive empty result vetoes a link. Cost is one
 * SearchItems call per generated search-link reply (≤ MAX_REPLIES_PER_DAY/day,
 * negligible against the shared daily PA-API budget).
 */

let client: CatalogClient | null | undefined;
let authDead = false;

export type Availability = "orderable" | "unavailable" | "unknown";

export async function checkSearchAvailability(query: string): Promise<Availability> {
  if (authDead) return "unknown";
  if (client === undefined) client = createCatalogClient();
  if (client === null) return "unknown"; // no credentials — feature stands down

  try {
    const items = await client.searchItems({
      keywords: query,
      searchIndex: "All",
      minSavingPercent: 0, // full catalog, not just sale items
      amazonOnly: false, // any merchant counts — the link is a search page
      itemPage: 1,
    });
    // The request already filters Availability=Available + Condition=New;
    // item.available re-verifies in-stock/new per listing. Zero items back
    // is Amazon saying "nothing orderable for this query" — a definitive no.
    return items.some((item) => item.available) ? "orderable" : "unavailable";
  } catch (error) {
    if (error instanceof CatalogAuthError) {
      // Dead keys: stop asking for the life of the process (same policy as
      // the deal checker) — the check quietly degrades to "unknown".
      authDead = true;
      console.error(`[availability] Creators API auth failed — checks disabled: ${error.message}`);
      return "unknown";
    }
    // Transient/network: never block a reply on Amazon's API being flaky.
    console.warn(
      `[availability] check failed for "${query}" — proceeding unchecked: ${error instanceof Error ? error.message : error}`,
    );
    return "unknown";
  }
}

/** The best orderable offer for a reply query, when Amazon will tell us. */
export type ReplyOffer = {
  asin: string;
  title: string | null;
  priceCents: number;
  wasPriceCents: number | null;
  /** Whole-percent discount vs the strikethrough, 0 when not discounted or
   *  when a third party sells it (their strikethroughs aren't trusted). */
  savingPercent: number;
  priceAsOf: Date;
  /** Sold by Amazon itself. */
  soldByAmazon: boolean;
  /** The reply may print the price: Amazon sells it, or a third party sells
   *  it at or below Amazon's list price. A third party charging more than
   *  list is a scalper (a $1,088 Xbox on 2026-11-30), so that stays hidden. */
  showPrice: boolean;
  /** productMatchConfidence(query, title), already ≥ the match floor. */
  matchConfidence: number;
};

/** A third-party price above Amazon's own list price is a markup. */
export function isMarkedUp(priceCents: number, listPriceCents: number | null): boolean {
  return listPriceCents != null && listPriceCents > 0 && priceCents > listPriceCents;
}

/**
 * Pick the reply's offer from one page of search results. Pure, so it can be
 * tested against real responses.
 *
 * Relevance FIRST: only listings whose title is verifiably the product we
 * searched for (productMatchConfidence ≥ minMatch) are eligible. The closest
 * match wins; among equally close ones a real Amazon-sold discount, then
 * Amazon as the seller, then Amazon's own relevance order. Sorting by discount alone (the original version) turned
 * "stellar blade ps5 disc" into Like a Dragon at 79% off (2026-11-30).
 */
export function pickBestOffer(
  query: string,
  items: CatalogItem[],
  minMatch: number,
  now: Date = new Date(),
): ReplyOffer | null {
  const candidates = items
    .map((item, rank) => ({ item, rank, match: productMatchConfidence(query, item.title) }))
    .filter(({ item, match }) => item.available && item.priceCents != null && match >= minMatch)
    .map((c) => {
      const price = c.item.priceCents as number;
      const was = c.item.wasPriceCents;
      const savingPercent =
        c.item.soldByAmazon && was != null && was > price
          ? Math.round(((was - price) / was) * 100)
          : 0;
      return { ...c, price, savingPercent };
    });
  candidates.sort(
    (a, b) =>
      b.match - a.match ||
      b.savingPercent - a.savingPercent ||
      Number(b.item.soldByAmazon) - Number(a.item.soldByAmazon) ||
      a.rank - b.rank,
  );
  const best = candidates[0];
  if (!best) return null;
  return {
    asin: best.item.asin,
    title: best.item.title,
    priceCents: best.price,
    wasPriceCents: best.item.soldByAmazon ? best.item.wasPriceCents : null,
    savingPercent: best.savingPercent,
    priceAsOf: now,
    soldByAmazon: best.item.soldByAmazon,
    showPrice: best.item.soldByAmazon || !isMarkedUp(best.price, best.item.wasPriceCents),
    matchConfidence: best.match,
  };
}

/**
 * Resolve a reply's search query to a concrete, orderable offer — the ASIN,
 * its live price, and whether it is actually discounted.
 *
 * `null` means "no answer", NOT "not on sale": no credentials, an API error,
 * eligibility still pending, nothing orderable, or nothing that is
 * verifiably the product searched for. The caller must treat null
 * as unknown and fall back to its pre-price behaviour — a hard sale gate on a
 * null would silence the bot for as long as Amazon's API is dark.
 *
 * A discount is only counted against Amazon's own strikethrough
 * (`wasPriceCents`), never a computed or third-party "list price" — same
 * attestation rule the deal channel follows.
 */
export async function findBestOffer(query: string): Promise<ReplyOffer | null> {
  if (authDead) return null;
  if (client === undefined) client = createCatalogClient();
  if (client === null) return null;

  try {
    const items = await client.searchItems({
      keywords: query,
      searchIndex: "All",
      minSavingPercent: 0, // rank the whole catalog; the gate is applied here
      amazonOnly: false,
      itemPage: 1,
    });
    const offer = pickBestOffer(query, items, config.bot.minProductMatch);
    if (!offer && items.length > 0) {
      console.log(`[availability] no listing for "${query}" matched well enough — using a search link`);
    }
    return offer;
  } catch (error) {
    if (error instanceof CatalogAuthError) {
      authDead = true;
      console.error(`[availability] Creators API auth failed — offers disabled: ${error.message}`);
      return null;
    }
    console.warn(
      `[availability] offer lookup failed for "${query}": ${error instanceof Error ? error.message : error}`,
    );
    return null;
  }
}
