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
];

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
  const covered = queryTokens.filter(
    (t) =>
      titleTokens.has(t) ||
      titleLower.includes(t) ||
      (TOKEN_ALIASES[t] ?? []).some((alias) => titleLower.includes(alias)),
  ).length;
  let score = Math.round((covered / queryTokens.length) * 100);

  // Accessory veto: the listing sells a companion item we never asked about.
  // Capped rather than zeroed — an operator reviewing it may still disagree.
  const accessoryInTitle = ACCESSORY_MARKERS.find((m) => titleLower.includes(m));
  if (accessoryInTitle && !queryLower.includes(accessoryInTitle)) {
    score = Math.min(score, 35);
  }

  // Format veto: asked for a disc / physical copy, listing is a download code.
  const wantsPhysical = /\b(disc|physical)\b/.test(queryLower);
  if (wantsPhysical && DIGITAL_MARKERS.some((m) => titleLower.includes(m))) {
    score = Math.min(score, 35);
  }

  return Math.max(0, Math.min(100, score));
}
