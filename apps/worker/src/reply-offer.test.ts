import assert from "node:assert/strict";
import { test } from "node:test";
import { pickBestOffer } from "./availability.js";
import type { CatalogItem } from "./creators-api.js";

const MIN_MATCH = 80;

const item = (over: Partial<CatalogItem>): CatalogItem => ({
  asin: "B0TEST0000",
  priceCents: 4999,
  savingsCents: null,
  wasPriceCents: null,
  title: "Untitled",
  imageUrl: null,
  available: true,
  currency: "USD",
  reviewCount: null,
  reviewRating: null,
  soldByAmazon: true,
  ...over,
});

// Shaped like the live "stellar blade ps5 disc" search on 2026-11-30, where
// the old discount-first sort picked Like a Dragon at 79% off.
const stellarResults = [
  item({ asin: "B0CJHD3JZ8", title: "Like a Dragon: Infinite Wealth - PlayStation 5", priceCents: 1499, wasPriceCents: 6999 }),
  item({ asin: "B0STELLAR1", title: "Stellar Blade - PlayStation 5", priceCents: 3848, wasPriceCents: 4999, soldByAmazon: false }),
  item({ asin: "B0STELLAR2", title: "Stellar Blade - PlayStation 5", priceCents: 4999, wasPriceCents: null }),
];

test("a bigger discount on a different product never wins", () => {
  const offer = pickBestOffer("stellar blade ps5 disc", stellarResults, MIN_MATCH);
  assert.ok(offer, "the real game is in the results");
  assert.notEqual(offer.asin, "B0CJHD3JZ8");
  assert.match(offer.title ?? "", /Stellar Blade/);
  assert.ok(offer.matchConfidence >= MIN_MATCH);
});

test("Amazon as the seller beats a third party when neither has a trusted discount", () => {
  const offer = pickBestOffer("stellar blade ps5 disc", stellarResults, MIN_MATCH);
  assert.equal(offer?.asin, "B0STELLAR2");
  assert.equal(offer?.soldByAmazon, true);
});

test("a third-party strikethrough is not a discount", () => {
  const offer = pickBestOffer(
    "stellar blade ps5",
    [item({ asin: "B0STELLAR1", title: "Stellar Blade - PlayStation 5", priceCents: 3848, wasPriceCents: 4999, soldByAmazon: false })],
    MIN_MATCH,
  );
  assert.equal(offer?.savingPercent, 0);
  assert.equal(offer?.wasPriceCents, null);
  assert.equal(offer?.soldByAmazon, false);
});

test("among matching listings, a real Amazon discount wins", () => {
  const offer = pickBestOffer(
    "burr coffee grinder",
    [
      item({ asin: "B0FULL0001", title: "Cuisinart Burr Coffee Grinder", priceCents: 5999 }),
      item({ asin: "B07CSKGLMM", title: "OXO Brew Conical Burr Electric Coffee Bean Grinder", priceCents: 7012, wasPriceCents: 10999 }),
    ],
    MIN_MATCH,
  );
  assert.equal(offer?.asin, "B07CSKGLMM");
  assert.equal(offer?.savingPercent, 36);
});

test("nothing matching means no offer, so the reply falls back to a search link", () => {
  assert.equal(pickBestOffer("stellar blade ps5 disc", [stellarResults[0]!], MIN_MATCH), null);
  assert.equal(pickBestOffer("anything", [], MIN_MATCH), null);
});

test("unavailable or unpriced listings are skipped", () => {
  const offer = pickBestOffer(
    "stellar blade ps5",
    [
      item({ asin: "B0OOS00001", title: "Stellar Blade - PlayStation 5", available: false }),
      item({ asin: "B0NOPRICE1", title: "Stellar Blade - PlayStation 5", priceCents: null }),
    ],
    MIN_MATCH,
  );
  assert.equal(offer, null);
});

test("the closest match beats a discounted near-match", () => {
  const offer = pickBestOffer(
    "grand theft auto v ps5",
    [
      item({ asin: "B0H6K928WL", title: "Grand Theft Auto VI - PlayStation 5 (Code in Box)", priceCents: 7999 }),
      item({ asin: "B0TRILOGY1", title: "Grand Theft Auto V Premium Edition PS5 Bundle Pack", priceCents: 1999, wasPriceCents: 3999 }),
      item({ asin: "B0GTA5PS51", title: "Take 2 Interactive Grand Theft Auto 5 (PS5)", priceCents: 2480, soldByAmazon: false }),
    ],
    MIN_MATCH,
  );
  assert.notEqual(offer?.asin, "B0H6K928WL", "never the sequel");
  assert.ok(offer && offer.matchConfidence >= MIN_MATCH);
});

test("a third-party price shows unless it is above Amazon's list price", () => {
  const fair = pickBestOffer(
    "stellar blade ps5",
    [item({ asin: "B0STELLAR1", title: "Stellar Blade - PlayStation 5", priceCents: 3848, wasPriceCents: 4999, soldByAmazon: false })],
    MIN_MATCH,
  );
  assert.equal(fair?.showPrice, true);
  const noList = pickBestOffer(
    "stellar blade ps5",
    [item({ asin: "B0STELLAR1", title: "Stellar Blade - PlayStation 5", priceCents: 3848, soldByAmazon: false })],
    MIN_MATCH,
  );
  assert.equal(noList?.showPrice, true);
  const scalped = pickBestOffer(
    "xbox series x console",
    [item({ asin: "B08H75RTZ8", title: "Xbox Series X Console", priceCents: 108800, wasPriceCents: 59999, soldByAmazon: false })],
    MIN_MATCH,
  );
  assert.equal(scalped?.showPrice, false);
  const amazon = pickBestOffer("stellar blade ps5", [stellarResults[2]!], MIN_MATCH);
  assert.equal(amazon?.showPrice, true);
});
