import assert from "node:assert/strict";
import { test } from "node:test";
import type { AmazonCheck } from "./amazon-check.js";
import { priceWatchDecision, type PriceWatchRules } from "./price-watch.js";

const rules: PriceWatchRules = { minDropPercent: 10, minDiscountPercent: 20, listingCooldownHours: 168 };
const now = new Date("2026-11-30T18:00:00Z");
const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 3_600_000);

const ok = (priceCents: number, wasPriceCents: number | null, soldByAmazon = true): AmazonCheck => ({
  status: "ok",
  title: "Apple AirPods Pro 3",
  imageUrl: null,
  soldByAmazon,
  offerPriceCents: priceCents,
  listPriceCents: wasPriceCents,
  price:
    soldByAmazon && wasPriceCents && wasPriceCents > priceCents
      ? {
          priceCents,
          wasPriceCents,
          discountPercent: Math.round(((wasPriceCents - priceCents) / wasPriceCents) * 100),
        }
      : null,
});

const listing = { lastPriceCents: 22200, lastPostedPriceCents: null, lastPostedAt: daysAgo(30) };

test("an Amazon cut past both thresholds is a drop", () => {
  // $222 → $179 is 19% below the last sighting and 28% below the $249 list.
  const d = priceWatchDecision(listing, ok(17900, 24900), 17900, rules, now);
  assert.deepEqual(d, { kind: "drop", priceCents: 17900, wasPriceCents: 24900, discountPercent: 28 });
});

test("the first sighting only records a baseline", () => {
  const d = priceWatchDecision({ ...listing, lastPriceCents: null }, ok(17900, 24900), 17900, rules, now);
  assert.deepEqual(d, { kind: "baseline", priceCents: 17900 });
});

test("a small move, a shallow discount, or a third-party price is not a drop", () => {
  // 5% below baseline.
  assert.equal(priceWatchDecision(listing, ok(21100, 24900), 21100, rules, now).kind, "baseline");
  // 15% off list only, though 20% below baseline.
  assert.equal(
    priceWatchDecision({ ...listing, lastPriceCents: 25000 }, ok(19900, 23400), 19900, rules, now).kind,
    "baseline",
  );
  // Third-party seller: no Amazon price observed at all.
  assert.equal(priceWatchDecision(listing, ok(15000, 24900, false), null, rules, now).kind, "none");
});

test("unavailable or no answer leaves the baseline alone", () => {
  assert.equal(priceWatchDecision(listing, { status: "unavailable", reason: "x" }, null, rules, now).kind, "none");
  assert.equal(priceWatchDecision(listing, { status: "unknown" }, null, rules, now).kind, "none");
});

test("never re-posts inside the listing cooldown or at a price already posted", () => {
  assert.equal(
    priceWatchDecision({ ...listing, lastPostedAt: daysAgo(2) }, ok(17900, 24900), 17900, rules, now).kind,
    "baseline",
  );
  assert.equal(
    priceWatchDecision({ ...listing, lastPostedPriceCents: 17900 }, ok(17900, 24900), 17900, rules, now).kind,
    "baseline",
  );
});
