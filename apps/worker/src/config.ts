import { existsSync } from "node:fs";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import {
  envBool,
  envInt,
  envString,
  parseDealPostStyle,
  requireEnv,
  resolveAffiliateTags,
} from "@trendcart/shared";

// Load the repo-root .env whether we're run from the repo root or apps/worker.
for (const candidate of [
  path.resolve(process.cwd(), ".env"),
  path.resolve(process.cwd(), "../../.env"),
]) {
  if (existsSync(candidate)) {
    loadEnv({ path: candidate });
    break;
  }
}

export type ReplyMode = "dry_run" | "manual" | "auto";

function parseReplyMode(raw: string): ReplyMode {
  if (raw === "dry_run" || raw === "manual" || raw === "auto") return raw;
  throw new Error(`REPLY_MODE must be dry_run | manual | auto, got: ${raw}`);
}

const useFakeLlm = envBool("USE_FAKE_LLM", false);
const creatorsApiClientId = envString("CREATORS_API_CLIENT_ID", "");
const creatorsApiClientSecret = envString("CREATORS_API_CLIENT_SECRET", "");
let dryRun = envBool("DRY_RUN", true);
// Fail-safe: heuristic fake verdicts must never post to real people. A
// leftover USE_FAKE_LLM=true forces dry-run rather than trusting env-var
// discipline across three independent variables.
if (useFakeLlm && !dryRun) {
  console.warn("USE_FAKE_LLM=true forces DRY_RUN=true — fake verdicts never post live.");
  dryRun = true;
}

/* MASTER SWITCH for every reply to a post where nobody asked for the bot:
   trending-search replies (incl. the PLAYFUL lane) and the daily trending
   banter. OFF by default (2026-12-17): Bluesky removed the account for
   unsolicited affiliate-link replies to strangers. While off, discovery stops
   pulling trending posts, the classifier only sees mentions and operator
   injections, and any trending/banter reply already queued or approved is
   skipped before it can post. Mentions (someone tagged the bot) and the
   operator's own injections still get answered. Deliberately a NEW variable
   so no existing config var can switch this back on by accident. */
const unsolicitedRepliesEnabled = envBool("UNSOLICITED_REPLIES_ENABLED", false);

export const config = {
  databaseUrl: requireEnv("DATABASE_URL"),

  bluesky: {
    handle: envString("BOT_ACCOUNT_HANDLE", ""),
    appPassword: envString("BOT_APP_PASSWORD", ""),
  },

  llm: {
    anthropicApiKey: envString("ANTHROPIC_API_KEY", ""),
    model: envString("ANTHROPIC_MODEL", "claude-haiku-4-5"),
    /* Deterministic fake client for pipeline testing without API spend */
    useFake: useFakeLlm,
    /* 50/h clears a discovery burst in ~1 day — at lower caps the July
       insights showed candidates expiring in the eval backlog (81% of all
       reply skips) before the reply loop ever saw them. */
    maxEvalsPerHour: envInt("MAX_LLM_EVALS_PER_HOUR", 50),
    /* Trending floor: a firehose post must reach this engagement score
       (likes + 3*reposts + 2*replies + 3*quotes) after maturing, or the LLM
       never sees it. Mentions and manual injections are exempt. */
    minEngagementScore: envInt("MIN_ENGAGEMENT_SCORE", 10),
    /* Low-signal gate: a STATEMENT post (no question / no ask) needs
       floor × this multiplier engagement to justify LLM spend. Enthusiast
       posts are usually statements, so keep this modest. */
    lowSignalMultiplier: envInt("LOW_SIGNAL_MULTIPLIER", 2),
  },

  /* Multimodal context for classification + reply. Both gated so cost stays
     predictable; thumbnails + free public reads keep it well under $1/day. */
  vision: {
    /* Send post image THUMBNAILS to the model as vision input so it can see a
       game screenshot / physical edition instead of guessing from hashtags.
       Thumbnails (not full-size) keep it ~$0.10/day at the eval cap. */
    enabled: envBool("VISION_ENABLED", true),
    /* Hard cap on images per LLM call (a Bluesky post carries up to 4). */
    maxImagesPerCall: envInt("VISION_MAX_IMAGES", 2),
  },
  comments: {
    /* Pull the post's top replies (public API — free, no auth) and give them
       to the classifier + reply as untrusted conversation context. */
    enabled: envBool("COMMENTS_ENABLED", true),
    /* Top-N replies by like count; bounds prompt size. */
    max: envInt("COMMENTS_MAX", 5),
    /* Drop replies shorter than this — "lol"/emoji add noise, not signal. */
    minLength: envInt("COMMENTS_MIN_LENGTH", 15),
  },

  /* Pre-publication fact check: every non-operator reply (self-approved or
     queued for approval) gets one LLM call with Anthropic's server-side
     web_search tool — does the product exist and is it orderable, are the
     reply's claims right? Fail-safe: any failure or low-confidence verdict
     demotes the reply to the manual-approval queue instead of auto-posting.
     Cost: ≤1 call + ~1-3 searches per reply (~$0.01-0.04 each). Searches are
     $10/1,000 on every model — after Haiku 5.5 they are most of the bill. */
  factCheck: {
    enabled: envBool("FACTCHECK_ENABLED", true),
    /* Web searches the checker may run per reply (cost bound). Replies make
       several claims (product, edition, platform floor), so they keep 3. */
    maxSearches: envInt("FACTCHECK_MAX_SEARCHES", 3),
    /* Searches per deal CORROBORATION check (existence + orderability of one
       ASIN). One search finds the listing; prod averaged 2.25 at a cap of 3
       (Aug–Sep, 552 checks), and the extra searches only re-found it. The
       strict sale gate, when enabled, still gets maxSearches. */
    dealMaxSearches: envInt("FACTCHECK_DEAL_MAX_SEARCHES", 1),
    /* A passing/failing corroboration verdict for an ASIN is reused for this
       long: the same product resurfaces across overlapping Slickdeals feeds
       and curator reposts, and "does this listing exist" doesn't change hourly. */
    dealCacheHours: envInt("FACTCHECK_DEAL_CACHE_HOURS", 6),
    /* Verdict confidence floor: below this, auto-posting demotes to manual. */
    minConfidence: envInt("FACTCHECK_MIN_CONFIDENCE", 60),
    /* Auto-REJECT floor: a verdict that is inaccurate AND at least this
       confident is adequate evidence the reply is wrong (product missing /
       unorderable / claim contradicted) — the reply is auto-rejected rather
       than queued, and the evidence feeds the learning loop. Higher than the
       demote floor: a merely-unverified check (low confidence, or errored)
       still routes to a human, never auto-rejects. */
    disproofConfidence: envInt("FACTCHECK_DISPROOF_CONFIDENCE", 80),
    /* Rewrites a FLAGGED self-approving reply gets before it costs the
       operator a review: the verdict's findings go back to the generator as
       corrections and the rewrite is fact-checked again. Each attempt is one
       generation + one web-search check, so 1 (rewrite once, then queue it)
       is the intended setting; 0 disables the repair pass. */
    repairAttempts: envInt("FACTCHECK_REPAIR_ATTEMPTS", 1),
  },

  site: {
    /* Base tracking ID. Gates whether links are minted at all; the tag a link
       actually carries comes from affiliateTags below. */
    amazonAssociateTag: envString("AMAZON_ASSOCIATE_TAG", ""),
    /* Per-channel tracking IDs (AMAZON_TAG_REPLY, AMAZON_TAG_DEAL_RSS, …),
       each falling back to AMAZON_ASSOCIATE_TAG. Amazon only reports sales
       per tracking ID, so this split is what lets the Insights page say which
       channel converts. See packages/shared/src/affiliate-tags.ts. */
    affiliateTags: resolveAffiliateTags(),
  },

  /* Click tracking: route posted affiliate links through a first-party
     /r/<id> redirect so clicks can be counted (the one revenue-proximate
     signal Amazon never gives per-post). ON by default when PUBLIC_BASE_URL
     is present; explicitly disable to send links straight to Amazon. */
  clickTracking: {
    enabled: envBool("CLICK_TRACKING_ENABLED", true),
    /* Public origin of the web app (no trailing slash) where /r/<id> lives,
       e.g. https://trend-cart-xxxx.herokuapp.com. Empty disables tracking
       regardless of the flag — a link with no reachable redirect is worse
       than an untracked-but-working one. */
    baseUrl: envString("PUBLIC_BASE_URL", "").replace(/\/+$/, ""),
  },

  /* Operator notifications: an EMAIL (via Resend) when actionable items land
     in the approval queues. Ships dark until RESEND_API_KEY and NOTIFY_EMAIL_TO
     are both set. NOTE: the default from-address (onboarding@resend.dev) only
     delivers to your own Resend account email; set NOTIFY_EMAIL_FROM to a
     verified-domain address to reach any other inbox. */
  notify: {
    resendApiKey: envString("RESEND_API_KEY", ""),
    emailTo: envString("NOTIFY_EMAIL_TO", ""),
    emailFrom: envString("NOTIFY_EMAIL_FROM", "TrendCart <onboarding@resend.dev>"),
    /* Rate limit: at most one ping per this many hours. */
    minIntervalHours: envInt("NOTIFY_MIN_INTERVAL_HOURS", 4),
    /* Optional dashboard link included in the email. */
    dashboardUrl: envString("DASHBOARD_URL", ""),
  },

  /* Trending banter: one humorous reply per day on a popular post under
     Bluesky's trending topics — the organic-growth surface (no link, no ad;
     it exists to draw people to the bot's deal feed). The bot reads the
     post's top-liked replies to sense the room, then writes its OWN take. */
  banter: {
    /* Banter replies to strangers' posts, so it also needs
       UNSOLICITED_REPLIES_ENABLED — BANTER_ENABLED alone can't turn it on. */
    enabled: unsolicitedRepliesEnabled && envBool("BANTER_ENABLED", false),
    /* Posts per day (DB-derived, restart-proof). */
    perDay: envInt("BANTER_PER_DAY", 1),
    /* LLM judgments per run — how many candidate posts it may consider
       before giving up for the day (cost + quality bound). */
    maxCandidates: envInt("BANTER_MAX_CANDIDATES", 3),
    /* A candidate post must have at least this many likes — banter belongs
       on posts with an audience. */
    minLikes: envInt("BANTER_MIN_LIKES", 50),
    /* Confidence floor from the humor judge: below this, stay silent
       (silence beats cringe — the operator's 👎s taught us that). */
    minConfidence: envInt("BANTER_MIN_CONFIDENCE", 70),
    maxLength: envInt("BANTER_MAX_LENGTH", 240),
  },

  ingest: {
    minPostLength: envInt("MIN_POST_LENGTH", 40),
    requireEnglish: envBool("REQUIRE_ENGLISH", true),
    /* Never ingest a post older than this. Candidates expire 24h after the
       post; ones discovered near that wall burn an LLM eval and die in the
       reply queue (15 of the first 51 expiries were discovered >18h old), and
       a reply that late lands on a dead thread anyway. */
    maxCandidateAgeHours: envInt("MAX_CANDIDATE_AGE_HOURS", 16),
    /* How often to poll Bluesky search for trending candidates */
    discoverIntervalMinutes: envInt("DISCOVER_INTERVAL_MINUTES", 15),
    rehydrateIntervalMinutes: envInt("REHYDRATE_INTERVAL_MINUTES", 15),
    rehydrateMaxAgeHours: envInt("REHYDRATE_MAX_AGE_HOURS", 24),
  },

  bot: {
    dryRun,
    replyMode: parseReplyMode(envString("REPLY_MODE", "manual")),
    /* See the comment on unsolicitedRepliesEnabled above. */
    unsolicitedRepliesEnabled,
    /* Link-quality floor: a recommended search query below this confidence is
       never linked (the category fallback or a skip happens instead). */
    minLinkConfidence: envInt("MIN_LINK_CONFIDENCE", 75),
    /* Autonomous mode (dashboard toggle) self-approves only replies clearing
       BOTH bars; anything weaker still queues for manual approval. Defaults
       match the posting floors (MIN_PRODUCT_INTENT_SCORE / MIN_LINK_CONFIDENCE)
       on purpose: the classifier clusters at 85 for "worth replying", so a
       higher bar left autonomous mode effectively off. The pre-publication
       web-search fact check is the real backstop — it demotes any self-approved
       reply whose product it can't verify as existing/orderable. */
    autoMinIntentScore: envInt("AUTO_MIN_INTENT_SCORE", 85),
    autoMinLinkConfidence: envInt("AUTO_MIN_LINK_CONFIDENCE", 75),
    /* PLAYFUL (joke-first) replies are high-variance — the operator 👎'd two
       earnest attempts at this genre — so they queue for manual approval even
       in autonomous mode until this is flipped on. */
    playfulAutoApprove: envBool("PLAYFUL_AUTO_APPROVE", false),
    /* Replies are the SECONDARY channel (own-profile deal posts carry
       the volume): a trending reply must be rare and excellent. Caps apply to
       unsolicited replies only — mentions and operator injections are exempt. */
    maxRepliesPerHour: envInt("MAX_REPLIES_PER_HOUR", 1),
    maxRepliesPerDay: envInt("MAX_REPLIES_PER_DAY", 3),
    replyMaxLength: envInt("REPLY_MAX_LENGTH", 240),
    minProductIntentScore: envInt("MIN_PRODUCT_INTENT_SCORE", 85),
    /* Sale gate (operator rule 2026-08-05): when the AUTHOR already named the
       product, a reply only earns its place if the item is actually
       discounted — recommending Zelda to someone posting about Zelda adds
       nothing at full price. When the BOT identified the product (figure
       photography, an unnamed gadget), the reply carries its own value and
       goes out at any price. FAIL-OPEN: if Amazon won't tell us the price
       (no credentials, API down, eligibility pending), the gate stands down
       rather than silencing the bot. */
    /* MASTER SWITCH for direct /dp/<ASIN> product links, price clauses, and the
       sale gate. OFF by default on purpose: the moment Amazon grants Creators
       API access the catalog starts answering, and without this the bot would
       silently change what every reply looks like with nobody having checked
       the first one. Flip it on deliberately after verifying a resolved offer
       by hand. While off, replies behave exactly as they do today (specific
       product SEARCH links) and no catalog calls are made. */
    productLinksEnabled: envBool("REPLY_PRODUCT_LINKS_ENABLED", false),
    /* A resolved ASIN must score at least this on productMatchConfidence to
       post unreviewed. A search page is forgiving; a direct product link is a
       confident assertion, and a wrong one is worse than no link. Below this,
       the reply still goes out — to the manual queue. */
    minProductMatch: envInt("REPLY_MIN_PRODUCT_MATCH", 80),
    requireSaleWhenAuthorNamed: envBool("REPLY_REQUIRE_SALE", true),
    /* Ignore trivial markdowns — a 2% cut isn't a reason to interrupt. */
    minSavingPercent: envInt("REPLY_MIN_SAVING_PERCENT", 10),
    authorCooldownHours: envInt("AUTHOR_COOLDOWN_HOURS", 168),
    categoryCooldownMinutes: envInt("CATEGORY_COOLDOWN_MINUTES", 120),
    globalReplyCooldownMinutes: envInt("GLOBAL_REPLY_COOLDOWN_MINUTES", 90),
  },

  /* Deal tracker: standalone deal-alert posts to the bot's own profile.
     Whole feature ships dark behind DEALS_ENABLED; DRY_RUN still gates all
     posting. Caps are deliberately tighter than replies — a standalone promo
     post on the bot's profile is more spam-prone than a contextual reply. */
  deals: {
    enabled: envBool("DEALS_ENABLED", false),
    /* Soft daily Creators API call cap. */
    maxApiCallsPerDay: envInt("DEAL_MAX_API_CALLS_PER_DAY", 4_000),
    /* Minimum gap between posts for the SAME listing (restart-proof). */
    perListingCooldownHours: envInt("DEAL_PER_LISTING_COOLDOWN_HOURS", 168),
    /* PROFILE-WIDE ceiling across every automated channel (RSS, curator,
       eBay, Creators API feeds, price watch) on top of each channel's own
       budget — added 2026-12-17 after the account was removed for posting
       too much. Rolling 24h; operator "post deal now" posts are exempt. New
       variable names on purpose, so no existing config var loosens it. */
    profileMaxPostsPerDay: envInt("DEAL_PROFILE_MAX_POSTS_PER_DAY", 4),
    /* Minimum gap between ANY two automated deal posts, so the day's few
       posts spread out instead of landing in a burst. */
    profileMinGapMinutes: envInt("DEAL_PROFILE_MIN_GAP_MINUTES", 180),
    /* Global caps on standalone deal posts. */
    maxPostsPerDay: envInt("DEAL_MAX_POSTS_PER_DAY", 3),
    globalCooldownMinutes: envInt("DEAL_GLOBAL_COOLDOWN_MINUTES", 60),
    /* Amazon price-freshness: never post a price snapshot older than this. */
    maxPriceAgeHours: envInt("DEAL_MAX_PRICE_AGE_HOURS", 1),
    postMaxLength: envInt("DEAL_POST_MAX_LENGTH", 300),
    apiBaseBackoffMs: envInt("DEAL_API_BASE_BACKOFF_MS", 60_000),
    apiMaxBackoffMs: envInt("DEAL_API_MAX_BACKOFF_MS", 3_600_000),
    /* "wario" = terse deal-account copy, the price phrase is the link;
       "classic" = the original lead-in format on the fixed anchor. */
    postStyle: parseDealPostStyle(envString("DEAL_POST_STYLE", "wario")),

    /* Deal-feed discovery: Creators API searchItems polls each active DealFeed
       for products currently on sale (approval-gated unless
       DEAL_FEED_AUTOPOST=true). Needs DEALS_ENABLED + Creators API credentials. */
    discovery: {
      intervalMinutes: envInt("DEAL_DISCOVERY_INTERVAL_MINUTES", 30),
      /* Feeds polled per tick (each = 1 SearchItems call/page); the rest wait
         their turn, oldest-run first, so quota spreads across feeds. */
      feedsPerTick: envInt("DEAL_DISCOVERY_FEEDS_PER_TICK", 4),
      /* SearchItems pages per feed run (10 items each, 1 call per page). */
      pagesPerFeed: envInt("DEAL_DISCOVERY_PAGES_PER_FEED", 1),
      /* true = discovered deals post without operator approval (the real
         Wario64 mode). false = they queue as PENDING_APPROVAL and expire when
         the price snapshot goes stale. DRY_RUN overrides either way. */
      autopost: envBool("DEAL_FEED_AUTOPOST", false),
      /* Daily budget for DISCOVERED posts only — keep it under
         DEAL_MAX_POSTS_PER_DAY so feed finds can't starve the RSS channel. */
      maxPostsPerDay: envInt("DEAL_FEED_MAX_POSTS_PER_DAY", 2),
    },

    /* Price-drop watch (retooled watchlist): re-reads the most-clicked
       posted products plus WATCHLIST rows through the Creators API and posts
       an Amazon-sold price cut. Shares the RSS/feed gap and daily cap. */
    priceWatch: {
      enabled: envBool("DEAL_PRICE_WATCH_ENABLED", true),
      intervalMinutes: envInt("DEAL_PRICE_WATCH_INTERVAL_MINUTES", 60),
      maxListings: envInt("DEAL_PRICE_WATCH_MAX_LISTINGS", 100),
      /* Below the last price the watch saw. */
      minDropPercent: envInt("DEAL_PRICE_WATCH_MIN_DROP_PERCENT", 10),
      /* Below Amazon's own list price. */
      minDiscountPercent: envInt("DEAL_PRICE_WATCH_MIN_DISCOUNT_PERCENT", 20),
      maxPostsPerDay: envInt("DEAL_PRICE_WATCH_MAX_POSTS_PER_DAY", 3),
    },

    /* RSS deal channel: the no-Amazon-API Wario64 bridge, fully AUTOMATED. Polls
       deal RSS feeds (Deals page → Deal sources), lane-gates the items,
       corroborates each survivor with a web-search fact check, and self-posts
       PRICE-FREE copy ("spotted via Slickdeals") — no third-party price is
       ever advertised, honoring ADR-0013's attestation rule without a human
       in the loop. Needs no Amazon keys; Creators API feeds replace it with real
       attested prices once credentials exist. */
    suggestions: {
      enabled: envBool("DEAL_SUGGESTIONS_ENABLED", true),
      /* Master switch for autonomous RSS deal posts. Off = the RSS loop only
         records what it WOULD post (audit rows), nothing publishes. */
      autopost: envBool("DEAL_RSS_AUTOPOST", false),
      /* Daily budget for RSS-sourced posts — keep under DEAL_MAX_POSTS_PER_DAY
         so RSS finds can't starve future Creators API feed finds. */
      maxPostsPerDay: envInt("DEAL_RSS_MAX_POSTS_PER_DAY", 2),
      intervalMinutes: envInt("DEAL_SUGGEST_INTERVAL_MINUTES", 30),
      sourcesPerTick: envInt("DEAL_SUGGEST_SOURCES_PER_TICK", 2),
      /* Newest-first cap per fetch — bounds first-run floods. */
      maxItemsPerFetch: envInt("DEAL_SUGGEST_MAX_ITEMS_PER_FETCH", 30),
      /* Suggestion audit rows older than this auto-expire (deals rot fast). */
      expireHours: envInt("DEAL_SUGGEST_EXPIRE_HOURS", 6),
      /* Topical-gate floor: below this confidence an item is off-lane. */
      minTopicConfidence: envInt("DEAL_SUGGEST_MIN_TOPIC_CONFIDENCE", 70),
      /* LLM lane judgments per tick across all sources (cost bound). */
      maxLlmPerTick: envInt("DEAL_SUGGEST_MAX_LLM_PER_TICK", 20),
      /* Stage first, then let candidates across sources compete before the
         best one spends a posting slot or a web-search fact check. */
      stagingMinutes: envInt("DEAL_RSS_STAGING_MINUTES", 5),
      candidatePoolSize: envInt("DEAL_RSS_CANDIDATE_POOL_SIZE", 100),
      minCandidateScore: envInt("DEAL_RSS_MIN_CANDIDATE_SCORE", 65),
      /* Exact-ASIN matching floor before a candidate can enter the queue. */
      minAmazonMatchConfidence: envInt("DEAL_RSS_MIN_AMAZON_MATCH_CONFIDENCE", 80),
      /* Expensive strict sale-verification calls attempted per worker tick. */
      maxFactChecksPerTick: envInt("DEAL_RSS_MAX_FACTCHECKS_PER_TICK", 3),
      /* Sale-verification strictness.
         - true (the 2026-07-21 gate): the web-search verifier must cite a
           search-returned Amazon page with the exact ASIN AND a separate
           current-sale page dated within maxSaleEvidenceAgeHours. In practice
           web search almost never satisfies this, so it blocked ~100% of
           posts — a genuine deal a human can see on Slickdeals still fails.
         - false (default; the pre-07-21 corroboration): web-search fail-closed
           on EXISTENCE + ORDERABILITY only. The posts are price-free and
           Slickdeals-attributed ("spotted via Slickdeals — see the deal on
           Amazon"), so the bot never itself asserts a price; the sale is
           Slickdeals' attributed claim and ADR-0013's price-free inversion
           holds. The verifier still kills dead/unorderable/nonexistent links. */
      strictSaleVerification: envBool("DEAL_RSS_STRICT_SALE_VERIFICATION", false),
      /* External evidence must explicitly confirm a current Amazon sale
         inside this window. The poster then enforces a shorter verification
         TTL so a staged deal cannot publish much later. */
      maxSaleEvidenceAgeHours: envInt("DEAL_RSS_SALE_EVIDENCE_MAX_AGE_HOURS", 6),
      verificationTtlMinutes: envInt("DEAL_RSS_VERIFICATION_TTL_MINUTES", 60),
    },

    /* Curator-account channel (ADR-0017): a deal source whose URL is a
       bsky.app profile (e.g. Wario64) is polled through the public Bluesky
       API, its amzn.to links resolved to an ASIN, and survivors self-post
       PRICE-FREE copy with OUR tag. Rides the RSS loop (DEAL_SUGGESTIONS_
       ENABLED) but keeps its own cadence and budget, since curators post far
       more often than RSS feeds refresh. LLM steps (lane gate, fact check,
       copy) run whenever credit is available and fall back to keyword lanes,
       the curator's fresh post as evidence, and a template when it isn't. */
    curated: {
      /* Off = audit-only: DRY_RUN rows record what WOULD post. */
      autopost: envBool("DEAL_CURATED_AUTOPOST", false),
      intervalMinutes: envInt("DEAL_CURATED_INTERVAL_MINUTES", 3),
      maxPostsPerDay: envInt("DEAL_CURATED_MAX_POSTS_PER_DAY", 12),
      /* Gap between curated posts (independent of the RSS/Creators API gap). */
      cooldownMinutes: envInt("DEAL_CURATED_COOLDOWN_MINUTES", 20),
      /* A curator post older than this is not evidence of a live deal. */
      maxSourceAgeMinutes: envInt("DEAL_CURATED_MAX_AGE_MINUTES", 120),
      /* Newest posts read per poll (Bluesky caps a page at 100). */
      postsPerFetch: envInt("DEAL_CURATED_POSTS_PER_FETCH", 30),
      /* With credit: web-search existence/orderability check before posting. */
      factCheck: envBool("DEAL_CURATED_FACTCHECK", true),
      /* With credit: LLM-written lead sentence instead of the template. */
      llmCopy: envBool("DEAL_CURATED_LLM_COPY", true),
    },

    /* eBay channel (ADR-0018): single-listing eBay deals from the Slickdeals
       eBay feed, posted with our Partner Network campaign ID: priced from
       eBay's Browse API when its keys are set, PRICE-FREE otherwise. Off
       until EBAY_CAMPAIGN_ID is set. Rides the RSS loop's cadence but keeps
       its own budget and gap. */
    ebay: {
      campaignId: envString("EBAY_CAMPAIGN_ID", ""),
      /* Off = audit-only: DRY_RUN rows record what WOULD post. */
      autopost: envBool("DEAL_EBAY_AUTOPOST", true),
      maxPostsPerDay: envInt("DEAL_EBAY_MAX_POSTS_PER_DAY", 4),
      cooldownMinutes: envInt("DEAL_EBAY_COOLDOWN_MINUTES", 60),
      /* A feed item older than this is not evidence of a live deal. */
      maxSourceAgeHours: envInt("DEAL_EBAY_MAX_AGE_HOURS", 6),
      /* Browse API saved searches. Off until both keys are set. */
      /* Also post single eBay listings a curator account (Wario64) links to. */
      curatorLinks: envBool("DEAL_EBAY_CURATOR_LINKS", true),
      appId: envString("EBAY_APP_ID", ""),
      certId: envString("EBAY_CERT_ID", ""),
      minDiscountPercent: envInt("DEAL_EBAY_MIN_DISCOUNT_PERCENT", 20),
      minSellerFeedbackPercent: envInt("DEAL_EBAY_MIN_SELLER_FEEDBACK_PERCENT", 98),
      minSellerFeedbackScore: envInt("DEAL_EBAY_MIN_SELLER_FEEDBACK_SCORE", 500),
    },
  },

  /* Impact Partner API: read-only conversion reporting for eBay posts. */
  impact: {
    accountSid: envString("IMPACT_ACCOUNT_SID", ""),
    authToken: envString("IMPACT_AUTH_TOKEN", ""),
    ebayProgramId: envString("IMPACT_EBAY_PROGRAM_ID", "9356"),
  },

  /* Amazon Creators API — successor to PA-API 5.0, whose endpoint was switched
     off 2026-05-15. Credentials are a Credential ID/Secret pair from
     affiliate-program.amazon.com/creatorsapi (NOT AWS keys); `version` picks
     the regional OAuth token endpoint (3.1 = NA, 3.2 = EU, 3.3 = FE). */
  creatorsApi: {
    clientId: creatorsApiClientId,
    clientSecret: creatorsApiClientSecret,
    version: envString("CREATORS_API_VERSION", "3.1"),
    partnerTag: envString("CREATORS_API_PARTNER_TAG", "") || envString("AMAZON_ASSOCIATE_TAG", ""),
    marketplace: envString("CREATORS_API_MARKETPLACE", "www.amazon.com"),
    enabled: Boolean(creatorsApiClientId && creatorsApiClientSecret),
  },
} as const;
