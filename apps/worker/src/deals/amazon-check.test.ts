import assert from "node:assert/strict";
import { test } from "node:test";
import { validateDealText } from "@trendcart/shared";
import type { CatalogItem } from "../creators-api.js";
import { classifyAmazonItem, composeAmazonPricedDeal, rssPostPrice } from "./amazon-check.js";

const item = (over: Partial<CatalogItem>): CatalogItem => ({
  asin: "B0FY6Y9WZT",
  priceCents: 5400,
  savingsCents: 2099,
  wasPriceCents: 7499,
  title: "PlayStation DualSense™ Wireless Controller – Midnight Black",
  imageUrl: "https://m.media-amazon.com/images/I/x._SL500_.jpg",
  available: true,
  currency: "USD",
  reviewCount: null,
  reviewRating: null,
  soldByAmazon: true,
  ...over,
});

test("no answer for the ASIN is unknown, so web search takes over", () => {
  assert.deepEqual(classifyAmazonItem("B0FY6Y9WZT", undefined), { status: "unknown" });
  assert.deepEqual(classifyAmazonItem("B0FY6Y9WZT", item({ asin: "B0OTHER001" })), { status: "unknown" });
});

test("not sold new and in stock is a definitive no", () => {
  assert.equal(classifyAmazonItem("B0FY6Y9WZT", item({ available: false })).status, "unavailable");
});

test("an Amazon-sold markdown carries an attested price", () => {
  const check = classifyAmazonItem("B0FY6Y9WZT", item({}));
  assert.equal(check.status, "ok");
  assert.deepEqual(check.status === "ok" && check.price, {
    priceCents: 5400,
    wasPriceCents: 7499,
    discountPercent: 28,
  });
});

test("third-party, full-price, or trivial markdowns verify but stay price-free", () => {
  for (const over of [
    { soldByAmazon: false },
    { wasPriceCents: null },
    { wasPriceCents: 5400 },
    { wasPriceCents: 5600 }, // 4% off
  ]) {
    const check = classifyAmazonItem("B0FY6Y9WZT", item(over));
    assert.equal(check.status, "ok", JSON.stringify(over));
    assert.equal(check.status === "ok" && check.price, null, JSON.stringify(over));
  }
});

const link = "https://www.amazon.com/dp/B0FY6Y9WZT?tag=villa03b-20";
const priceAsOf = new Date("2026-11-30T17:00:00Z");

test("priced copy names the price, discount, list price and source", () => {
  const composed = composeAmazonPricedDeal({
    listingTitle: "PlayStation DualSense™ Wireless Controller – Midnight Black",
    price: { priceCents: 5400, wasPriceCents: 7499, discountPercent: 28 },
    priceAsOf,
    linkUrl: link,
    maxLength: 300,
    via: "Wario64",
  });
  assert.ok(composed);
  assert.equal(composed.anchor, "$54.00 on Amazon");
  assert.match(composed.text, /is \$54\.00 on Amazon \(28% off, reg\. \$74\.99\) \(via Wario64\) #ad/);
  assert.match(composed.text, /price as of .* subject to change/);
  assert.ok(validateDealText(composed.text, link, 300, composed.anchor).ok);
});

test("a long title still fits by trimming", () => {
  const composed = composeAmazonPricedDeal({
    listingTitle: "LEGO ".repeat(80).trim(),
    price: { priceCents: 6999, wasPriceCents: 9999, discountPercent: 30 },
    priceAsOf,
    linkUrl: link,
    maxLength: 300,
    via: "Slickdeals",
  });
  assert.ok(composed);
  assert.ok(validateDealText(composed.text, link, 300, composed.anchor).ok);
});

test("the live offer price is kept for any seller", () => {
  const check = classifyAmazonItem("B0FY6Y9WZT", item({ soldByAmazon: false }));
  assert.equal(check.status === "ok" && check.offerPriceCents, 5400);
});

const okCheck = (over: Partial<CatalogItem>) => classifyAmazonItem("B0FY6Y9WZT", item(over));

test("a Slickdeals post keeps an Amazon-sold markdown with its discount", () => {
  assert.deepEqual(rssPostPrice(okCheck({}), 5400), { priceCents: 5400, wasPriceCents: 7499, discountPercent: 28 });
});

test("a Slickdeals post prints a third-party or undiscounted price that backs up the deal", () => {
  // Third-party seller at the Slickdeals price.
  assert.deepEqual(rssPostPrice(okCheck({ soldByAmazon: false }), 5400), { priceCents: 5400 });
  // Amazon-sold, no strikethrough, a little above the Slickdeals price.
  assert.deepEqual(rssPostPrice(okCheck({ wasPriceCents: null, priceCents: 5900 }), 5400), { priceCents: 5900 });
  // Cheaper than Slickdeals said.
  assert.deepEqual(rssPostPrice(okCheck({ soldByAmazon: false, priceCents: 4999 }), 5400), { priceCents: 4999 });
});

test("a Slickdeals post stays price-free when Amazon's price says the deal ended", () => {
  // More than 10% above the Slickdeals price: ended, or needs a coupon.
  assert.equal(rssPostPrice(okCheck({ wasPriceCents: null, priceCents: 6000 }), 5400), null);
  assert.equal(rssPostPrice(okCheck({ soldByAmazon: false, priceCents: 9999 }), 5400), null);
  // A third-party price with nothing to compare it to.
  assert.equal(rssPostPrice(okCheck({ soldByAmazon: false }), null), null);
  // Amazon-sold with nothing to compare is still Amazon's own price.
  assert.deepEqual(rssPostPrice(okCheck({ wasPriceCents: null }), null), { priceCents: 5400 });
  assert.equal(rssPostPrice(null, 5400), null);
  assert.equal(rssPostPrice({ status: "unknown" }, 5400), null);
});

test("price-only copy names the price with no discount claim", () => {
  const composed = composeAmazonPricedDeal({
    listingTitle: "UGREEN MagFlow 25W Pocket-Sized Foldable Wireless Charger",
    price: { priceCents: 2999 },
    priceAsOf,
    linkUrl: link,
    maxLength: 300,
    via: "Slickdeals",
  });
  assert.ok(composed);
  assert.match(composed.text, /is \$29\.99 on Amazon \(via Slickdeals\) #ad/);
  assert.doesNotMatch(composed.text, /% off|reg\./);
  assert.ok(validateDealText(composed.text, link, 300, composed.anchor).ok);
});
