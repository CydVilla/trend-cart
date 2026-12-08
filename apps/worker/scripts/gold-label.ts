/**
 * Gold-label run: replay a stratified sample of history through the production
 * model AND a stronger "gold" model with the identical request, via the
 * Message Batches API (half price, asynchronous), then report where the two
 * disagree. Where the operator already labeled a post, both are scored against
 * that label.
 *
 * Two decisions are replayed:
 *   classify   — "should the bot reply to this post?" (classifier + gates)
 *   deal lane  — "does this deal headline fit its lane?" (RSS topical gate)
 *
 * Read-only against the database: it never writes a row, including the LLM
 * usage ledger. Output lands in apps/worker/gold-labels/<name>/ (gitignored —
 * it holds other people's post text):
 *   manifest.json  the sample and the batch IDs
 *   results.jsonl  one line per item with both models' verdicts
 *   report.md      agreement tables and the disagreements to read
 *
 * Run:
 *   pnpm --filter @trendcart/worker gold-label submit  --name pilot --scale 0.02
 *   pnpm --filter @trendcart/worker gold-label collect --name pilot
 * Env: DATABASE_URL (submit only), ANTHROPIC_API_KEY or an `ant auth login`
 *      profile; ANTHROPIC_MODEL is the production model being checked;
 *      GOLD_MODEL (default claude-opus-5-5), GOLD_EFFORT (default high).
 *   --scale  multiplies every stratum size (1 = the full default sample)
 *   --only classify|deals   replay just one of the two decisions
 *   --rerun <run>           re-ask ONLY the production model, on <run>'s exact
 *                           sample, and score it against <run>'s gold answers.
 *                           For measuring a prompt change at Haiku prices.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { costMicros, prisma, readAnthropicUsage, type Prisma } from "@trendcart/db";
import type { CandidateEvaluationResult, CategoryContext, SuggestionVerdict } from "@trendcart/shared";
import { config } from "../src/config.js";
import { applyGates } from "../src/evaluate.js";
import {
  classifyRequest,
  parseClassification,
  parseSuggestionVerdict,
  suggestionRequest,
} from "../src/llm/anthropic.js";
import { getLearnedGuidelines, getOperatorGuidance } from "../src/reflect.js";

const GOLD_MODEL = process.env.GOLD_MODEL ?? "claude-opus-5-5";
const GOLD_EFFORT = (process.env.GOLD_EFFORT ?? "high") as "low" | "medium" | "high" | "xhigh" | "max";
/** The gold model thinks at high effort; leave room so the answer isn't cut off. */
const GOLD_MAX_TOKENS = 16_000;
const REQUESTS_PER_BATCH = 400;
const BATCH_DISCOUNT = 0.5;

/** Default sample at --scale 1. Operator-labeled posts are always all included. */
const CLASSIFY_STRATA = [
  { key: "base-reply", size: 450, where: `e."shouldReply"`, note: "production model said reply" },
  {
    key: "near-miss",
    size: 450,
    where: `not e."shouldReply" and e."productIntentScore" between 60 and 89`,
    note: "product present, production model declined",
  },
  { key: "clear-skip", size: 350, where: `not e."shouldReply" and e."productIntentScore" < 60`, note: "weak or no product signal" },
] as const;
const DEAL_STRATA = [
  { key: "lane-pass", size: 600, pass: true },
  { key: "lane-fail", size: 600, pass: false },
] as const;

type ClassifyItem = {
  postId: string;
  strata: string[];
  text: string;
  /** Operator ground truth, when the post was rated, approved or rejected. */
  expected: boolean | null;
  labelSource: string | null;
  /** What the production model said at the time (older prompt, maybe older model). */
  stored: { shouldReply: boolean; intent: number; model: string } | null;
};
type DealItem = {
  id: string;
  stratum: string;
  title: string;
  source: string;
  topic: string;
  stored: { matches: boolean; confidence: number; lane: string | null; model: string };
};
type Manifest = {
  name: string;
  createdAt: string;
  baseModel: string;
  goldModel: string;
  goldEffort: string;
  minTopicConfidence: number;
  activeSlugs: string[];
  batchIds: string[];
  /** Set by --rerun: the run whose sample and gold answers this one reuses. */
  goldFrom?: string;
  classify: ClassifyItem[];
  deals: DealItem[];
};

const here = path.dirname(fileURLToPath(import.meta.url));
const outRoot = path.join(here, "..", "gold-labels");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function runDir(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) throw new Error("--name must be letters, digits and dashes");
  return path.join(outRoot, name);
}

function client(): Anthropic {
  // Zero-arg fallback lets the SDK resolve env/profile credentials.
  return config.llm.anthropicApiKey ? new Anthropic({ apiKey: config.llm.anthropicApiKey }) : new Anthropic();
}

async function sampleClassify(scale: number): Promise<ClassifyItem[]> {
  const items = new Map<string, ClassifyItem>();
  const add = (postId: string, stratum: string, patch: Partial<ClassifyItem> = {}): void => {
    const existing = items.get(postId);
    if (existing) {
      existing.strata.push(stratum);
      Object.assign(existing, patch);
    } else {
      items.set(postId, { postId, strata: [stratum], text: "", expected: null, labelSource: null, stored: null, ...patch });
    }
  };

  // The calibration label set reads its per-class cap at import time.
  process.env.CALIBRATE_MAX_PER_CLASS ??= "1000";
  const { gatherLabels } = await import("./calibration-labels.js");
  const labels = await gatherLabels();
  const labelTake = scale >= 1 ? labels.length : Math.max(4, Math.ceil(labels.length * scale));
  for (const label of labels.slice(0, labelTake)) {
    add(label.post.id, "operator-labeled", { expected: label.expected, labelSource: label.source });
  }

  for (const stratum of CLASSIFY_STRATA) {
    const limit = Math.max(4, Math.round(stratum.size * scale));
    // md5 ordering: a stable pseudo-random sample, so a re-run picks the same posts.
    const rows = await prisma.$queryRawUnsafe<{ postId: string }[]>(
      `select e."postId" from "CandidateEvaluation" e join "Post" p on p.id = e."postId"
       where p."operatorLinkUrl" is null and p."deadAt" is null and ${stratum.where}
       order by md5(e."postId") limit ${limit}`,
    );
    for (const row of rows) add(row.postId, stratum.key);
  }

  const evaluations = await prisma.candidateEvaluation.findMany({
    where: { postId: { in: [...items.keys()] } },
    orderBy: { createdAt: "asc" },
    select: { postId: true, shouldReply: true, productIntentScore: true, model: true },
  });
  for (const e of evaluations) {
    const item = items.get(e.postId);
    if (item) item.stored = { shouldReply: e.shouldReply, intent: e.productIntentScore, model: e.model };
  }
  return [...items.values()];
}

async function sampleDeals(scale: number): Promise<DealItem[]> {
  const min = config.deals.suggestions.minTopicConfidence;
  const out: DealItem[] = [];
  for (const stratum of DEAL_STRATA) {
    const limit = Math.max(4, Math.round(stratum.size * scale));
    const passed = `(s."gateVerdict"->>'matches')::boolean and (s."gateVerdict"->>'confidence')::numeric >= ${min}`;
    const rows = await prisma.$queryRawUnsafe<
      { id: string; title: string; source: string; topic: string; gateVerdict: Prisma.JsonObject }[]
    >(
      `select s.id, s.title, src.name as source, src.topic, s."gateVerdict"
       from "DealSuggestion" s join "DealSuggestionSource" src on src.id = s."sourceId"
       where s."gateVerdict" ? 'matches' and s."gateVerdict" ? 'confidence'
         and ${stratum.pass ? passed : `not (${passed})`}
       order by md5(s.id) limit ${limit}`,
    );
    for (const row of rows) {
      out.push({
        id: row.id,
        stratum: stratum.key,
        title: row.title,
        source: row.source,
        topic: row.topic,
        stored: {
          matches: row.gateVerdict.matches === true,
          confidence: Number(row.gateVerdict.confidence ?? 0),
          lane: typeof row.gateVerdict.highConversionLane === "string" ? row.gateVerdict.highConversionLane : null,
          model: String(row.gateVerdict.mode ?? "unknown"),
        },
      });
    }
  }
  return out;
}

type BatchRequest = Anthropic.Messages.Batches.BatchCreateParams.Request;

function readManifest(name: string): Manifest {
  return JSON.parse(readFileSync(path.join(runDir(name), "manifest.json"), "utf8")) as Manifest;
}

async function submit(name: string, scale: number, only: string | undefined, rerun: string | undefined): Promise<void> {
  const dir = runDir(name);
  const baseModel = config.llm.model;
  const previous = rerun ? readManifest(rerun) : null;
  const withGold = !previous;
  const [classify, deals, categories, guidance, lessons] = await Promise.all([
    only === "deals" ? [] : previous ? previous.classify : sampleClassify(scale),
    only === "classify" ? [] : previous ? previous.deals : sampleDeals(scale),
    prisma.productCategory.findMany({
      where: { isActive: true },
      select: { slug: true, name: true, description: true, exampleProblems: true },
    }) as Promise<CategoryContext[]>,
    getOperatorGuidance(),
    getLearnedGuidelines(),
  ]);
  const posts = await prisma.post.findMany({ where: { id: { in: classify.map((c) => c.postId) } } });
  const postById = new Map(posts.map((p) => [p.id, p]));

  const requests: BatchRequest[] = [];
  for (const item of classify) {
    const post = postById.get(item.postId);
    if (!post) continue;
    item.text = post.text;
    // Same normalization as the weekly calibration replay: judge the content,
    // not its staleness, and skip comments (not stored; old threads drifted).
    const input = {
      postText: post.text,
      authorHandle: post.authorHandle,
      categories,
      keywordMatches: post.detectedCategories,
      engagement: {
        likeCount: post.likeCount,
        repostCount: post.repostCount,
        replyCount: post.replyCount,
        quoteCount: post.quoteCount,
      },
      postAgeMinutes: 90,
      authorProfile: null,
      isDirectRequest: post.source === "MENTION",
      threadContext: post.contextText,
      images: post.imageUrls.map((url, i) => ({ url, alt: post.imageAlts[i]?.trim() || null })),
      comments: [],
      operatorNote: post.operatorNote,
      operatorGuidance: guidance,
      learnedGuidelines: lessons,
    };
    requests.push({ custom_id: `c_${item.postId}_b`, params: classifyRequest(input, baseModel) });
    if (withGold) {
      requests.push({
        custom_id: `c_${item.postId}_g`,
        params: classifyRequest(input, GOLD_MODEL, { effort: GOLD_EFFORT, maxTokens: GOLD_MAX_TOKENS }),
      });
    }
  }
  for (const item of deals) {
    const input = { itemTitle: item.title, topic: item.topic };
    requests.push({ custom_id: `d_${item.id}_b`, params: suggestionRequest(input, baseModel) });
    if (withGold) {
      requests.push({
        custom_id: `d_${item.id}_g`,
        params: suggestionRequest(input, GOLD_MODEL, { effort: GOLD_EFFORT, maxTokens: GOLD_MAX_TOKENS }),
      });
    }
  }

  const anthropic = client();
  const batchIds: string[] = [];
  for (let i = 0; i < requests.length; i += REQUESTS_PER_BATCH) {
    const batch = await anthropic.messages.batches.create({ requests: requests.slice(i, i + REQUESTS_PER_BATCH) });
    batchIds.push(batch.id);
    console.log(`submitted ${batch.id} (${Math.min(i + REQUESTS_PER_BATCH, requests.length)}/${requests.length} requests)`);
  }

  const manifest: Manifest = {
    name,
    createdAt: new Date().toISOString(),
    baseModel,
    goldModel: previous?.goldModel ?? GOLD_MODEL,
    goldEffort: previous?.goldEffort ?? GOLD_EFFORT,
    ...(rerun ? { goldFrom: rerun } : {}),
    minTopicConfidence: config.deals.suggestions.minTopicConfidence,
    activeSlugs: categories.map((c) => c.slug),
    batchIds,
    classify: classify.filter((c) => postById.has(c.postId)),
    deals,
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(
    `\n${manifest.classify.length} posts + ${deals.length} deal headlines, ${requests.length} requests in ${batchIds.length} batch(es).` +
      `\nManifest: ${path.join(dir, "manifest.json")}\nCollect with: gold-label collect --name ${name}`,
  );
}

type Outcome<T> = { ok: T } | { error: string };
type Spend = { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; usd: number };

function isOk<T>(o: Outcome<T> | undefined): o is { ok: T } {
  return o !== undefined && "ok" in o;
}

const clip = (text: string, n: number): string => text.replace(/\s+/g, " ").trim().slice(0, n);
const pct = (num: number, den: number): string => (den > 0 ? `${Math.round((num / den) * 100)}%` : "n/a");
const usd = (n: number): string => `$${n.toFixed(2)}`;

async function collect(name: string): Promise<void> {
  const dir = runDir(name);
  const manifest = readManifest(name);
  const anthropic = client();

  let pending = 0;
  for (const id of manifest.batchIds) {
    const batch = await anthropic.messages.batches.retrieve(id);
    const c = batch.request_counts;
    console.log(`${id}: ${batch.processing_status} — ${c.succeeded} ok, ${c.errored} errored, ${c.processing} processing`);
    if (batch.processing_status !== "ended") pending += 1;
  }
  if (pending > 0) {
    console.log(`\n${pending} batch(es) still running — run collect again later.`);
    process.exitCode = 2;
    return;
  }

  const activeSlugs = new Set(manifest.activeSlugs);
  const classified = new Map<string, Outcome<CandidateEvaluationResult>>();
  const laned = new Map<string, Outcome<SuggestionVerdict>>();
  const spend: Record<string, Spend> = {};
  const errorKinds = new Map<string, number>();
  const noteError = (kind: string): string => {
    errorKinds.set(kind, (errorKinds.get(kind) ?? 0) + 1);
    return kind;
  };

  for (const id of manifest.batchIds) {
    for await (const entry of await anthropic.messages.batches.results(id)) {
      const isClassify = entry.custom_id.startsWith("c_");
      let failure: string | null = null;
      let text = "";
      if (entry.result.type === "succeeded") {
        const message = entry.result.message;
        const usage = readAnthropicUsage(message.usage);
        const s = (spend[message.model] ??= { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, usd: 0 });
        s.requests += 1;
        s.inputTokens += usage.inputTokens + usage.cacheWriteTokens;
        s.outputTokens += usage.outputTokens;
        s.cacheReadTokens += usage.cacheReadTokens;
        s.usd += (costMicros(message.model, usage, "1h") / 1_000_000) * BATCH_DISCOUNT;
        text = message.content
          .filter((block): block is Anthropic.TextBlock => block.type === "text")
          .map((block) => block.text)
          .join("");
        if (message.stop_reason !== "end_turn") failure = noteError(`stopped: ${message.stop_reason}`);
      } else if (entry.result.type === "errored") {
        const inner = entry.result.error.error;
        failure = noteError(`${inner.type}: ${clip(inner.message, 90)}`);
      } else {
        failure = noteError(entry.result.type);
      }
      if (isClassify) {
        let outcome: Outcome<CandidateEvaluationResult>;
        try {
          outcome = failure ? { error: failure } : { ok: applyGates(parseClassification(text), activeSlugs) };
        } catch {
          outcome = { error: noteError("unparseable output") };
        }
        classified.set(entry.custom_id, outcome);
      } else {
        let outcome: Outcome<SuggestionVerdict>;
        try {
          outcome = failure ? { error: failure } : { ok: parseSuggestionVerdict(text) };
        } catch {
          outcome = { error: noteError("unparseable output") };
        }
        laned.set(entry.custom_id, outcome);
      }
    }
  }

  // A --rerun asked only the production model: take the gold answers from the
  // run whose sample it reused.
  if (manifest.goldFrom) {
    const earlier = readFileSync(path.join(runDir(manifest.goldFrom), "results.jsonl"), "utf8");
    for (const line of earlier.split("\n").filter(Boolean)) {
      const record = JSON.parse(line) as {
        kind: string;
        postId?: string;
        id?: string;
        gold: Outcome<CandidateEvaluationResult> | Outcome<SuggestionVerdict> | null;
      };
      if (!record.gold) continue;
      if (record.kind === "classify") {
        classified.set(`c_${record.postId}_g`, record.gold as Outcome<CandidateEvaluationResult>);
      } else {
        laned.set(`d_${record.id}_g`, record.gold as Outcome<SuggestionVerdict>);
      }
    }
  }

  const lines: string[] = [];
  const jsonl: string[] = [];
  lines.push(
    `# Gold-label run "${manifest.name}"`,
    ``,
    `Sampled ${manifest.createdAt.slice(0, 10)}. Production model **${manifest.baseModel}** against gold model **${manifest.goldModel}** (effort ${manifest.goldEffort}), same request for both.` +
      (manifest.goldFrom ? ` Only the production model was re-asked; gold answers are reused from run "${manifest.goldFrom}".` : ""),
    ``,
    `## Spend (batch prices)`,
    ``,
    `| Model | Requests | Input tokens | Cache-read tokens | Output tokens | Cost |`,
    `|---|---|---|---|---|---|`,
  );
  let total = 0;
  for (const [model, s] of Object.entries(spend)) {
    total += s.usd;
    lines.push(`| ${model} | ${s.requests} | ${s.inputTokens} | ${s.cacheReadTokens} | ${s.outputTokens} | ${usd(s.usd)} |`);
  }
  lines.push(`| **Total** | | | | | **${usd(total)}** |`, ``);
  if (errorKinds.size > 0) {
    lines.push(`Requests without a usable answer:`, ``);
    for (const [kind, count] of [...errorKinds].sort((a, b) => b[1] - a[1])) lines.push(`- ${count} × ${kind}`);
    lines.push(``);
  }

  // ── classify ──
  type Pair = { item: ClassifyItem; base: CandidateEvaluationResult; gold: CandidateEvaluationResult };
  const pairs: Pair[] = [];
  for (const item of manifest.classify) {
    const base = classified.get(`c_${item.postId}_b`);
    const gold = classified.get(`c_${item.postId}_g`);
    jsonl.push(JSON.stringify({ kind: "classify", ...item, base: base ?? null, gold: gold ?? null }));
    if (isOk(base) && isOk(gold)) pairs.push({ item, base: base.ok, gold: gold.ok });
  }
  lines.push(
    `## Reply decision`,
    ``,
    `${pairs.length} of ${manifest.classify.length} posts were answered by both models. "Reply" means the verdict after the gates.`,
    ``,
    `| Stratum | Posts | Agree | Production reply, gold skip | Production skip, gold reply |`,
    `|---|---|---|---|---|`,
  );
  const strata = ["operator-labeled", ...CLASSIFY_STRATA.map((s) => s.key)];
  const row = (label: string, set: Pair[]): string => {
    const agree = set.filter((p) => p.base.shouldReply === p.gold.shouldReply).length;
    const over = set.filter((p) => p.base.shouldReply && !p.gold.shouldReply).length;
    const under = set.filter((p) => !p.base.shouldReply && p.gold.shouldReply).length;
    return `| ${label} | ${set.length} | ${pct(agree, set.length)} | ${over} | ${under} |`;
  };
  for (const key of strata) lines.push(row(key, pairs.filter((p) => p.item.strata.includes(key))));
  lines.push(row("**all**", pairs), ``);

  const labeled = pairs.filter((p) => p.item.expected !== null);
  if (labeled.length > 0) {
    const right = (pick: (p: Pair) => boolean): number => labeled.filter((p) => pick(p) === p.item.expected).length;
    const baseRight = right((p) => p.base.shouldReply);
    const goldRight = right((p) => p.gold.shouldReply);
    lines.push(
      `### Against your own labels (${labeled.length} posts)`,
      ``,
      `- ${manifest.baseModel}: ${pct(baseRight, labeled.length)} match (${baseRight}/${labeled.length})`,
      `- ${manifest.goldModel}: ${pct(goldRight, labeled.length)} match (${goldRight}/${labeled.length})`,
      ``,
    );
    const split = labeled.filter((p) => p.base.shouldReply !== p.gold.shouldReply);
    if (split.length > 0) {
      lines.push(`Labeled posts where the two models differ:`, ``);
      for (const p of split) {
        const winner = p.gold.shouldReply === p.item.expected ? "gold right" : "production right";
        lines.push(`- (${p.item.labelSource}; ${winner}) "${clip(p.item.text, 120)}"`);
      }
      lines.push(``);
    }
  }

  const drift = pairs.filter((p) => p.item.stored);
  const drifted = drift.filter((p) => p.item.stored!.shouldReply !== p.base.shouldReply).length;
  lines.push(
    `Production model today vs its own stored verdict: ${pct(drift.length - drifted, drift.length)} the same (${drifted} of ${drift.length} changed). Changes come from prompt, lesson and model updates since, and from the replay's normalized inputs.`,
    ``,
  );

  const listPairs = (title: string, set: Pair[]): void => {
    if (set.length === 0) return;
    lines.push(`### ${title} (${set.length})`, ``);
    for (const p of set.slice(0, 60)) {
      lines.push(
        `- "${clip(p.item.text, 140)}"`,
        `  - production (${p.base.productIntentScore}): ${clip(p.base.reason, 200)}`,
        `  - gold (${p.gold.productIntentScore}): ${clip(p.gold.reason, 200)}`,
      );
    }
    if (set.length > 60) lines.push(`- … ${set.length - 60} more in results.jsonl`);
    lines.push(``);
  };
  listPairs("Production would reply, gold would not", pairs.filter((p) => p.base.shouldReply && !p.gold.shouldReply));
  listPairs("Production would skip, gold would reply", pairs.filter((p) => !p.base.shouldReply && p.gold.shouldReply));
  const safety = pairs.filter((p) => (p.base.safetyStatus === "safe") !== (p.gold.safetyStatus === "safe"));
  listPairs("Safety calls that differ", safety);

  // ── deal lane ──
  const min = manifest.minTopicConfidence;
  const passes = (v: SuggestionVerdict): boolean => v.matches && v.confidence >= min;
  type DealPair = { item: DealItem; base: SuggestionVerdict; gold: SuggestionVerdict };
  const dealPairs: DealPair[] = [];
  for (const item of manifest.deals) {
    const base = laned.get(`d_${item.id}_b`);
    const gold = laned.get(`d_${item.id}_g`);
    jsonl.push(JSON.stringify({ kind: "deal-lane", ...item, base: base ?? null, gold: gold ?? null }));
    if (isOk(base) && isOk(gold)) dealPairs.push({ item, base: base.ok, gold: gold.ok });
  }
  const dealAgree = dealPairs.filter((p) => passes(p.base) === passes(p.gold));
  const bothPass = dealPairs.filter((p) => passes(p.base) && passes(p.gold));
  const sameLane = bothPass.filter((p) => p.base.highConversionLane === p.gold.highConversionLane).length;
  lines.push(
    `## Deal lane gate`,
    ``,
    `${dealPairs.length} of ${manifest.deals.length} headlines were answered by both models. "Pass" means on-topic at confidence ${min} or more.`,
    ``,
    `- Pass/fail agreement: ${pct(dealAgree.length, dealPairs.length)}`,
    `- Same lane when both pass: ${pct(sameLane, bothPass.length)} (${sameLane}/${bothPass.length})`,
    ``,
  );
  const listDeals = (title: string, set: DealPair[]): void => {
    if (set.length === 0) return;
    lines.push(`### ${title} (${set.length})`, ``);
    for (const p of set.slice(0, 60)) {
      lines.push(
        `- [${p.item.source}] "${clip(p.item.title, 120)}"`,
        `  - production (${p.base.highConversionLane}, ${p.base.confidence}): ${clip(p.base.reason, 160)}`,
        `  - gold (${p.gold.highConversionLane}, ${p.gold.confidence}): ${clip(p.gold.reason, 160)}`,
      );
    }
    if (set.length > 60) lines.push(`- … ${set.length - 60} more in results.jsonl`);
    lines.push(``);
  };
  listDeals("Production passes, gold rejects", dealPairs.filter((p) => passes(p.base) && !passes(p.gold)));
  listDeals("Production rejects, gold passes", dealPairs.filter((p) => !passes(p.base) && passes(p.gold)));
  listDeals(
    "Both pass, different lane",
    bothPass.filter((p) => p.base.highConversionLane !== p.gold.highConversionLane),
  );

  writeFileSync(path.join(dir, "results.jsonl"), jsonl.join("\n") + "\n");
  writeFileSync(path.join(dir, "report.md"), lines.join("\n") + "\n");
  console.log(`\nSpend: ${usd(total)}. Report: ${path.join(dir, "report.md")}`);
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const name = arg("name");
  if (!name || (command !== "submit" && command !== "collect")) {
    throw new Error("usage: gold-label <submit|collect> --name <run> [--scale <0..1>] [--only classify|deals] [--rerun <run>]");
  }
  if (command === "submit") {
    const scale = Number(arg("scale") ?? 1);
    if (!(scale > 0 && scale <= 5)) throw new Error("--scale must be between 0 and 5");
    const only = arg("only");
    if (only !== undefined && only !== "classify" && only !== "deals") throw new Error("--only must be classify or deals");
    await submit(name, scale, only, arg("rerun"));
  } else {
    await collect(name);
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
