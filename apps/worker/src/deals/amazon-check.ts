import { formatAsOf, formatMoney, shortenAmazonTitle, validateDealText } from "@trendcart/shared";
import type { CatalogItem } from "../creators-api.js";
import { hasPriceClaim } from "./curated.js";

/**
 * Creators API check for the RSS and curator channels' Amazon deals.
 *
 * Those channels used to confirm every deal with a paid web search ("does
 * this ASIN exist and can it be ordered?") and post price-free copy. One free
 * getItems call answers the same question from Amazon itself, and when Amazon
 * is the seller with its own strikethrough it also supplies a price the post
 * may print. Web search stays as the fallback when the API has no answer.
 */

/** Smallest Amazon-sold markdown worth printing as a price. */
export const MIN_PRICED_DISCOUNT_PERCENT = 5;

export type AmazonPrice = {
  priceCents: number;
  wasPriceCents: number;
  discountPercent: number;
};

export type AmazonCheck =
  /** No answer for this ASIN (not in the response, API error, no keys). */
  | { status: "unknown" }
  /** Amazon answered: nobody sells it new and in stock right now. */
  | { status: "unavailable"; reason: string }
  | {
      status: "ok";
      title: string | null;
      imageUrl: string | null;
      soldByAmazon: boolean;
      /** Set only for an Amazon-sold offer below Amazon's own list price. */
      price: AmazonPrice | null;
    };

/** Pure: turn one getItems result into the channel's decision. */
export function classifyAmazonItem(asin: string, item: CatalogItem | undefined): AmazonCheck {
  if (!item || item.asin !== asin) return { status: "unknown" };
  if (!item.available) return { status: "unavailable", reason: "not sold new and in stock" };
  const { priceCents, wasPriceCents } = item;
  let price: AmazonPrice | null = null;
  if (item.soldByAmazon && priceCents != null && priceCents > 0 && wasPriceCents != null && wasPriceCents > priceCents) {
    const discountPercent = Math.round(((wasPriceCents - priceCents) / wasPriceCents) * 100);
    if (discountPercent >= MIN_PRICED_DISCOUNT_PERCENT) {
      price = { priceCents, wasPriceCents, discountPercent };
    }
  }
  return {
    status: "ok",
    title: item.title,
    imageUrl: item.imageUrl,
    soldByAmazon: item.soldByAmazon,
    price,
  };
}

/**
 * Priced copy for an Amazon-attested deal, crediting the source that surfaced
 * it. Same shape as the deal feed's wario style and the eBay Browse posts:
 *   "<title> is $54.00 on Amazon (28% off, reg. $74.99) (via Wario64) #ad
 *
 *    (price as of … — subject to change)"
 * Returns null when nothing valid fits, so the caller keeps price-free copy.
 */
export function composeAmazonPricedDeal(input: {
  listingTitle: string;
  price: AmazonPrice;
  priceAsOf: Date;
  linkUrl: string;
  maxLength: number;
  via: string | null;
}): { text: string; anchor: string } | null {
  const { price } = input;
  const anchor = `${formatMoney(price.priceCents)} on Amazon`;
  const via = input.via ? ` (via ${input.via})` : "";
  const asOf = `\n\n(price as of ${formatAsOf(input.priceAsOf)} — subject to change)`;
  for (const [titleMax, withReg] of [
    [120, true],
    [100, true],
    [100, false],
    [70, false],
  ] as const) {
    const title = shortenAmazonTitle(input.listingTitle, titleMax);
    if (title.length < 8 || hasPriceClaim(title)) return null;
    const off = withReg
      ? ` (${price.discountPercent}% off, reg. ${formatMoney(price.wasPriceCents)})`
      : ` (${price.discountPercent}% off)`;
    const text = `${title} is ${anchor}${off}${via} #ad${asOf}`;
    if (validateDealText(text, input.linkUrl, input.maxLength, anchor).ok) return { text, anchor };
  }
  return null;
}
