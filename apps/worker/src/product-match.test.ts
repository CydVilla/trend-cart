import assert from "node:assert/strict";
import { test } from "node:test";
import { productMatchConfidence } from "@trendcart/shared";

test("a real listing for the queried product scores high", () => {
  assert.ok(
    productMatchConfidence(
      "Sono Bisque Doll Kitagawa Marin Coreful Figure Veronica Taito",
      "Taito Sono Bisque Doll: That Time I Got Reincarnated - Kitagawa Marin - Coreful Figure - Veronica Ver.",
    ) >= 80,
  );
  assert.ok(
    productMatchConfidence(
      "hollow knight silksong nintendo switch",
      "Hollow Knight: Silksong - Nintendo Switch",
    ) >= 80,
  );
});

test("accessories riding the product's keywords are vetoed", () => {
  // The classic failure: searched a game, top hit is a sticker.
  const sticker = productMatchConfidence(
    "hollow knight silksong nintendo switch",
    "Hollow Knight Silksong Nintendo Switch Vinyl Skin Sticker Decal",
  );
  assert.ok(sticker <= 35, `expected accessory veto, got ${sticker}`);

  const phoneCase = productMatchConfidence(
    "steam deck oled 1tb",
    "Steam Deck OLED Carrying Case Protective Cover",
  );
  assert.ok(phoneCase <= 35, `expected accessory veto, got ${phoneCase}`);
});

test("an accessory the query ASKED for is not vetoed", () => {
  assert.ok(
    productMatchConfidence(
      "steam deck carrying case",
      "Steam Deck Carrying Case Hard Shell Travel Bag",
    ) >= 80,
  );
});

test("a wrong-product listing scores low on coverage", () => {
  assert.ok(
    productMatchConfidence(
      "hollow knight silksong nintendo switch",
      "Super Mario Odyssey - Nintendo Switch",
    ) < 60,
  );
});

test("no title cannot be verified, so it never counts as a match", () => {
  assert.equal(productMatchConfidence("anything at all", null), 0);
});

test("stopwords alone can't manufacture a match", () => {
  assert.equal(productMatchConfidence("the a of for", "Completely Unrelated Item"), 0);
});

// Real Creators API results from 2026-11-30 for past reply queries.
test("platform abbreviations and format words match the spelled-out title", () => {
  for (const [query, title] of [
    ["stellar blade ps5 disc", "Stellar Blade - PlayStation 5"],
    ["grand theft auto v ps5", "Grand Theft Auto V - PlayStation 5"],
    ["ghost of yotei ps5", "Ghost of Yōtei Standard Edition - PlayStation 5"],
    ["animal crossing new horizons nintendo switch", "Animal Crossing: New Horizons - Nintendo Switch"],
    ["burr coffee grinder", "OXO Brew Conical Burr Electric Coffee Bean Grinder - 12 Oz, Silver"],
  ] as const) {
    const score = productMatchConfidence(query, title);
    assert.ok(score >= 80, `${query} → ${title}: got ${score}`);
  }
});

test("a different game on the same platform is not a match", () => {
  // The 2026-11-30 bug: the biggest discount won, whatever it was.
  const score = productMatchConfidence(
    "stellar blade ps5 disc",
    "Like a Dragon: Infinite Wealth - PlayStation 5",
  );
  assert.ok(score < 60, `expected a miss, got ${score}`);
});

test("a disc query does not match a download code", () => {
  const score = productMatchConfidence("stellar blade ps5 disc", "Stellar Blade PS5 - Digital Code");
  assert.ok(score <= 35, `expected format veto, got ${score}`);
  assert.ok(productMatchConfidence("stellar blade ps5", "Stellar Blade PS5 - Digital Code") >= 80);
});

// Live search rows from 2026-11-30, round two.
test("sequel numbers must agree, Roman or Arabic", () => {
  const gta6 = productMatchConfidence("grand theft auto v ps5", "Grand Theft Auto VI - PlayStation 5 (Code in Box)");
  assert.ok(gta6 < 60, `GTA VI for a GTA V query: got ${gta6}`);
  const gta5 = productMatchConfidence("grand theft auto v ps5", "Take 2 Interactive Grand Theft Auto 5 (PS5)");
  assert.ok(gta5 >= 80, `GTA 5 for a GTA V query: got ${gta5}`);
  assert.ok(productMatchConfidence("marvel's spider-man 2 ps5", "Marvel's Spider-Man 2 - PlayStation 5") >= 80);
  assert.ok(productMatchConfidence("marvel's spider-man 2 ps5", "Marvel's Spider-Man - PlayStation 4") < 60);
  // A platform's digit is not a sequel number in either direction.
  assert.ok(productMatchConfidence("elden ring ps5", "Elden Ring - PlayStation 5") >= 80);
  assert.ok(productMatchConfidence("mario kart world switch 2", "Mario Kart World - Nintendo Switch 2") >= 80);
});

test("a title that names no platform doesn't lose the query's platform", () => {
  for (const [query, title] of [
    ["super smash bros ultimate nintendo switch", "Super Smash Bros. Ultimate - US Version"],
    ["ghost of yotei ps5", "Ghost of Yōtei™ Complete Edition"],
  ] as const) {
    const score = productMatchConfidence(query, title);
    assert.ok(score >= 80, `${query} → ${title}: got ${score}`);
  }
  // A DIFFERENT platform still costs the match.
  assert.ok(productMatchConfidence("grand theft auto v ps5", "Grand Theft Auto 5 PS4 - PlayStation 4") < 80);
  // And a different game in the same series still misses.
  assert.ok(
    productMatchConfidence("super smash bros ultimate nintendo switch", "Super Mario Bros. Wonder - Nintendo Switch") < 80,
  );
});

test("merch and peripherals named after a game are accessories", () => {
  const controller = productMatchConfidence(
    "animal crossing new horizons nintendo switch",
    "Turtle Beach Rematch Wireless Controller Animal Crossing New Horizons Edition for Nintendo Switch",
  );
  assert.ok(controller <= 35, `got ${controller}`);
  // ...unless the query asked for one, or it's a console bundle.
  assert.ok(productMatchConfidence("xbox wireless controller", "XBOX Wireless Gaming Controller | Carbon Black") >= 80);
  assert.ok(
    productMatchConfidence("ps5 console", "PlayStation 5 Console – with DualSense Wireless Controller") >= 80,
  );
});
