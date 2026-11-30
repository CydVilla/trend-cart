/**
 * How confident are we that a resolved Amazon listing is actually the product
 * the reply meant?
 *
 * A search link is forgiving: land a reader on roughly the right results page
 * and they finish the job themselves. A direct product link is not — it is a
 * confident assertion, and asserting the WRONG product (a phone case instead
 * of the phone, a sticker instead of the game) is worse than never linking.
 * So every resolved ASIN is scored here before it can be posted unreviewed.
 *
 * Deterministic on purpose: no model call, no cost, same answer every run, and
 * testable against the failure modes that actually happen.
 */

/** Words that carry no identifying signal, so their absence proves nothing. */
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "for", "with", "on", "in", "to", "by",
  "amazon", "new", "official", "ver", "version", "edition", "figure", "game",
  // Format words a search query carries but an Amazon title almost never
  // does ("stellar blade ps5 disc" → "Stellar Blade - PlayStation 5"). The
  // disc-vs-digital distinction is enforced separately, below.
  "disc", "physical",
]);

/**
 * Abbreviations a query uses for what a title spells out. A query token is
 * covered when the title contains the token itself OR any of its spellings.
 */
const TOKEN_ALIASES: Record<string, string[]> = {
  ps5: ["playstation 5", "playstation5"],
  ps4: ["playstation 4", "playstation4"],
  xsx: ["xbox series x"],
  xbsx: ["xbox series x"],
  ns2: ["switch 2"],
  ns: ["nintendo switch"],
  "3ds": ["nintendo 3ds"],
  "4k": ["4k uhd", "ultra hd"],
};

/** A query asking for a disc must not resolve to a download code. */
const DIGITAL_MARKERS = ["digital code", "download code", "online game code", "[digital]", "- digital"];

/**
 * Companion junk. When the TITLE advertises one of these and the QUERY never
 * asked for it, the match is an accessory riding the product's keywords —
 * the single most common way a search's top hit is confidently wrong.
 */
const ACCESSORY_MARKERS = [
  "case", "cover", "skin", "sticker", "decal", "poster", "keychain", "keyring",
  "lanyard", "screen protector", "grip", "carrying", "pouch", "sleeve",
  "replacement part", "mount", "stand for", "charger for", "cable for",
  "strap", "wallpaper", "magnet", "pin badge", "patch", "guide book",
  "walkthrough", "art print",
  // Merch and peripherals that ride a game's name ("Animal Crossing" Turtle
  // Beach controller for an Animal Crossing query, 2026-11-30).
  "controller", "headset", "amiibo", "plush", "t-shirt", "funko", "mug",
  "soundtrack", "vinyl record", "strategy guide",
];

/** Peripherals a console bundle lists in its title ("PS5 Console with
 *  DualSense Wireless Controller") — not an accessory THERE. */
const BUNDLE_SAFE_MARKERS = new Set(["controller", "headset"]);
const BUNDLE_RE = /\b(console|bundle)\b/;

/** Query tokens that name a platform. A title that names NO platform (e.g.
 *  "Super Smash Bros. Ultimate - US Version") can't contradict them, so they
 *  are left out of the score; a title naming a different platform still
 *  loses them. */
const PLATFORM_TOKENS = new Set([
  "ps5", "ps4", "playstation", "xbox", "series", "switch", "nintendo", "pc",
  "steam", "xsx", "xbsx", "ns", "ns2", "3ds",
]);
const TITLE_PLATFORM_RE = /playstation|\bps[45]\b|xbox|switch|nintendo|\bpc\b|steam|\b3ds\b/;

/** Platform and spec phrases whose digits are not sequel numbers. */
const NON_SEQUEL_NUMBER_RE =
  /playstation ?\d|\bps\d\b|switch 2|xbox series [xs]|xbox one|\b3ds\b|\b\d+ ?(k|gb|tb|oz|mm|cm|in|inch|ft|lb|lbs|pc|pcs|pack|piece|pieces|player|players|hz|w)\b/g;
const ROMAN: Record<string, number> = {
  ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10,
  xi: 11, xii: 12, xiii: 13, xiv: 14, xv: 15, xvi: 16,
};

/** Sequel/version numbers in a text, Roman numerals normalized (V → 5). */
function sequelNumbers(folded: string): Set<number> {
  const out = new Set<number>();
  for (const token of folded.replace(NON_SEQUEL_NUMBER_RE, " ").split(/[^a-z0-9]+/)) {
    if (/^\d{1,2}$/.test(token)) out.add(Number(token));
    else if (token in ROMAN) out.add(ROMAN[token] as number);
  }
  return out;
}

/** Lowercase with accents folded ("Yōtei" → "yotei") so spellings compare. */
function fold(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function tokenize(text: string): string[] {
  return fold(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

/**
 * 0–100 confidence that `title` is the product `query` was looking for.
 *
 * 0 means "cannot verify" (no title) as well as "definitely wrong" — both are
 * disqualifying for an unreviewed post, which is the only decision this feeds.
 */
export function productMatchConfidence(query: string, title: string | null): number {
  if (!title) return 0; // nothing to check against — never assert a match
  const queryTokens = tokenize(query).filter((t) => !STOPWORDS.has(t));
  if (queryTokens.length === 0) return 0;

  const titleTokens = new Set(tokenize(title));
  const titleLower = fold(title);
  const queryLower = fold(query);

  // Coverage: how much of what we asked for actually shows up in the listing.
  // A title naming no platform can't contradict the query's platform, so
  // those tokens leave the score entirely (never count as free hits).
  const scored = TITLE_PLATFORM_RE.test(titleLower)
    ? queryTokens
    : queryTokens.filter((t) => !PLATFORM_TOKENS.has(t));
  if (scored.length === 0) return 0;
  const covered = scored.filter(
    (t) =>
      titleTokens.has(t) ||
      titleLower.includes(t) ||
      (TOKEN_ALIASES[t] ?? []).some((alias) => titleLower.includes(alias)),
  ).length;
  let score = Math.round((covered / scored.length) * 100);

  // Accessory veto: the listing sells a companion item we never asked about.
  // Capped rather than zeroed — an operator reviewing it may still disagree.
  const isBundle = BUNDLE_RE.test(titleLower);
  const accessoryInTitle = ACCESSORY_MARKERS.find(
    (m) => titleLower.includes(m) && !(isBundle && BUNDLE_SAFE_MARKERS.has(m)),
  );
  if (accessoryInTitle && !queryLower.includes(accessoryInTitle)) {
    score = Math.min(score, 35);
  }

  // Sequel veto: a number the query names must be the title's number too.
  // "grand theft auto v ps5" is not "Grand Theft Auto VI - PlayStation 5".
  const wantedNumbers = sequelNumbers(queryLower);
  if (wantedNumbers.size > 0) {
    const titleNumbers = sequelNumbers(titleLower);
    if ([...wantedNumbers].some((n) => !titleNumbers.has(n))) score = Math.min(score, 50);
  }

  // Format veto: asked for a disc / physical copy, listing is a download code.
  const wantsPhysical = /\b(disc|physical)\b/.test(queryLower);
  if (wantsPhysical && DIGITAL_MARKERS.some((m) => titleLower.includes(m))) {
    score = Math.min(score, 35);
  }

  return Math.max(0, Math.min(100, score));
}
