/**
 * An LLM pass over an ALREADY-COMPOSED skills block.
 *
 * Harsh asked for this on 2026-11-17, to solve the problem that a hand-written
 * matcher cannot: deciding which of several approved tokens actually reads best
 * for a given posting, and in what order.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * IT IS A CURATOR, NOT THE SELECTOR, AND THAT DISTINCTION IS THE WHOLE DESIGN.
 *
 * src/skills.js runs first and produces a FLOOR: every core token, plus every
 * token the posting named by exact or alias match. That floor is handed to the
 * model as already-decided, and re-imposed afterwards whether the model repeats
 * it or not. The model's only powers are to ADD approved tokens that were left
 * out, to reorder, and to drop rows it judges not worth a line.
 *
 * WHY NOT LET IT SELECT OUTRIGHT. Five keyword losses were found on 2026-11-17,
 * every one invisible until something deterministic printed what had matched:
 *   - REST unmatchable because of a skip-list, so a row he asked to be
 *     conditional never rendered (twice, in two different files).
 *   - "agentic" and "vector" matching nothing, dropping multi-agent systems and
 *     hybrid search from an AI resume applying to an AI job.
 *   - composition dropping rows under the renderer's own 4-row floor.
 *   - an ai resume rendering with no AI row at all.
 * Each was caught by comparing what matched against what should have. With a
 * model as sole selector, a dropped keyword is indistinguishable from one the
 * posting never asked for, and there is nothing to compare against. The floor
 * means the model's worst case is a cosmetically worse block, never a lost match.
 *
 * IT CANNOT INVENT A SKILL. It is given an explicit list of approved token names
 * per category and anything it returns that is not on that list is discarded
 * before rendering. verifyNoFabrication then checks the rendered rows per token
 * against the bank regardless, so this is the second of two independent guards.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { complete } from "./llm.js";
import { parseRow, tokenNames, renderRow, resolveCore } from "./skills.js";

export const CURATOR_SCHEMA = {
  type: "object",
  required: ["rows"],
  properties: {
    rows: {
      type: "array",
      maxItems: 7,
      items: {
        type: "object",
        required: ["category", "tokens"],
        properties: {
          category: { type: "string" },
          tokens: { type: "array", maxItems: 14, items: { type: "string" } },
        },
      },
    },
    note: { type: "string" },
  },
};

const SYSTEM = `You are laying out the TECHNICAL SKILLS block of a one-page resume for ONE specific posting. You return JSON only.

You are NOT deciding what the candidate knows. Every token you may use is given to you, already approved. You choose which of them appear, under which given category name, and in what order.

Two things are fixed and you must include them exactly as given:
- MUST_KEEP tokens. These are non-negotiable or the posting named them. Never drop one.
- Category names. Use only the names provided. Never invent, merge or rename a category.

Judge like a recruiter scanning for 7 seconds, left to right, top down:
- The first row should be the one this posting is screening for.
- Within a row, the tokens the posting names come first.
- A row carrying one lonely token reads as the whole of what they know about that category; prefer to give it company from the available tokens, or drop the row.
- Four to six rows. Fewer, fuller rows beat many thin ones.
- Do not pad with tokens that have nothing to do with the posting just to fill a line.

Return every row you want rendered, in the order you want them read.`;

/** The curator's view of what is available, and what it may not touch. */
export function buildCuratorInput({ job, composedRows, famRows, core, family }) {
  const coreNames = new Set(
    resolveCore(core, family).map((c) => String(c).toLowerCase()),
  );
  const cats = [];
  for (const [cat, bankValue] of Object.entries(famRows || {})) {
    const available = parseRow(bankValue).flatMap(tokenNames);
    const onPage = composedRows[cat]
      ? parseRow(composedRows[cat]).flatMap(tokenNames)
      : [];
    // MUST_KEEP is the deterministic floor: anything core, plus anything the
    // composer already put on the page (which is core or a posting match).
    const mustKeep = available.filter(
      (t) => coreNames.has(t.toLowerCase()) || onPage.some((o) => o.toLowerCase() === t.toLowerCase()),
    );
    // bankValue is carried so regroup() can restore "AWS (S3, Lambda)" grouping
    // rather than emitting three loose names. Without it grouping silently
    // degraded to a flat list - cosmetic, but wrong, and it was wrong on the
    // first write of this file.
    cats.push({ cat, available, mustKeep, bankValue });
  }
  return cats;
}

/**
 * Curate. Returns { rows, model, note, changed } or null when it cannot run or
 * the result is unusable — callers keep the deterministic block in that case.
 */
export async function curateSkills({
  job,
  composedRows,
  famRows,
  core,
  family,
  budget = 22,
  llm,
} = {}) {
  if (!composedRows || !Object.keys(composedRows).length) return null;
  const cats = buildCuratorInput({ job, composedRows, famRows, core, family });
  if (!cats.length) return null;

  const user = [
    `POSTING: ${job?.companyName || job?.companyToken || ""} | ${job?.title || ""}`,
    String(job?.description || "").slice(0, 6000) || "(no description)",
    "",
    "AVAILABLE TOKENS, by category. Use only these spellings.",
    ...cats.map(
      (c) =>
        `- ${c.cat}\n    available: ${c.available.join(", ")}\n    MUST_KEEP: ${c.mustKeep.join(", ") || "(none)"}`,
    ),
    "",
    "The deterministic draft, for reference:",
    ...Object.entries(composedRows).map(([k, v]) => `  ${k}: ${v}`),
  ].join("\n");

  let res;
  try {
    res = await complete({
      stage: "skills",
      system: SYSTEM,
      user,
      schema: CURATOR_SCHEMA,
      maxTokens: 700,
      stubFactory: () => ({
        rows: Object.entries(composedRows).map(([category, v]) => ({
          category,
          tokens: parseRow(v).flatMap(tokenNames),
        })),
        note: "stub",
      }),
      ...llm,
    });
  } catch {
    // A curator that fails must never cost a resume. The deterministic block is
    // already correct; this pass only ever tried to make it read better.
    return null;
  }

  const rows = filterCuration(res?.data, cats, composedRows, budget);
  if (!rows || !Object.keys(rows).length) return null;
  return {
    rows,
    model: res?.model || null,
    note: String(res?.data?.note || "").slice(0, 200),
    changed: JSON.stringify(rows) !== JSON.stringify(composedRows),
  };
}

/**
 * Everything the model said, filtered in code.
 *
 * In order: unknown categories are dropped, unknown tokens are dropped, a
 * category's MUST_KEEP set is re-imposed whether the model kept it or not, and
 * the group structure is rebuilt from the bank so "AWS (S3, Lambda)" renders as
 * a group rather than three loose names.
 *
 * The re-imposition is the important line. Asking a model not to drop something
 * is a request; adding it back is a guarantee.
 */
export function filterCuration(data, cats, composedRows, budget = Infinity) {
  const byCat = new Map(cats.map((c) => [c.cat.toLowerCase(), c]));
  const out = {};
  const seen = new Set();
  for (const row of data?.rows || []) {
    const c = byCat.get(String(row?.category || "").trim().toLowerCase());
    if (!c || seen.has(c.cat)) continue;
    /**
     * A GROUP'S CHILDREN MAY ONLY BE ONES THE POSTING ASKED FOR.
     *
     * Measured on the Amazon Connect Gen AI req, 2026-11-17. That posting names
     * "AWS" and NOT ONE specific service - no Lambda, S3, EC2, CloudWatch,
     * DynamoDB, SQS, ECS or API Gateway. The deterministic floor therefore
     * rendered a bare "AWS". The curator added "(CloudWatch)" of its own accord
     * and the recruiter review immediately said the page "shows almost no AWS
     * depth beyond CloudWatch".
     *
     * It was right. Naming one incidental service where the posting asked for
     * none NARROWS the claim: "AWS (CloudWatch)" reads as "my AWS experience is
     * CloudWatch", which is strictly weaker than "AWS". Harsh's rule is "if job
     * posting asks for it, we give it" - this is its mirror: if it does not ask,
     * do not choose on its behalf.
     *
     * So a child token has to be in MUST_KEEP, which means core or matched by the
     * posting. A head token is unaffected and the curator can still add whole
     * tokens like Docker or Kubernetes freely.
     */
    const allowed = new Map(c.available.map((t) => [t.toLowerCase(), t]));
    const keepLower = new Set((c.mustKeep || []).map((m) => m.toLowerCase()));
    const childLower = new Set(
      parseRow(c.bankValue || "").flatMap((t) =>
        t.children.map((x) => x.toLowerCase()),
      ),
    );
    const names = [];
    for (const t of row?.tokens || []) {
      const low = String(t).trim().toLowerCase();
      const real = allowed.get(low);
      if (!real || names.includes(real)) continue;
      if (childLower.has(low) && !keepLower.has(low)) continue;
      names.push(real);
    }
    for (const m of c.mustKeep) if (!names.includes(m)) names.push(m);
    if (!names.length) continue;
    seen.add(c.cat);
    out[c.cat] = regroup(names, c);
  }
  // A category whose MUST_KEEP the model dropped entirely comes back, in bank
  // order, after whatever the model did return.
  for (const c of cats) {
    if (seen.has(c.cat) || !c.mustKeep.length) continue;
    out[c.cat] = regroup(c.mustKeep, c);
  }

  /**
   * THE BUDGET IS ENFORCED AFTER CURATION, NOT ASKED FOR IN THE PROMPT.
   *
   * Measured over the queue on 2026-11-17, the curator padded every single
   * posting past the cap: 17 tokens to 28 on Amazon Connect, 16 to 24 on SDE I
   * L4, 24 to 28 on barclays. Its own note said it "rounded out beyond the
   * MUST_KEEP" - it took whole rows it had not been asked for, TLS and Logging
   * included. Roughly 20 tokens is the spec, so the count is enforced here
   * rather than requested in the prompt, where it would be advice.
   *
   * It trims from the LAST rows first, which is the one place the curator's
   * judgment is trusted completely: it ordered the rows by relevance to this
   * posting, so the bottom of its own list is the right thing to cut. MUST_KEEP
   * is never trimmed, so no core token and no posting match can be lost to the
   * cap - the block can legitimately exceed the budget when MUST_KEEP alone does.
   */
  const names = (v) => parseRow(v).flatMap(tokenNames);
  const order = Object.keys(out);
  let count = order.reduce((n, k) => n + names(out[k]).length, 0);
  for (let i = order.length - 1; i >= 0 && count > budget; i--) {
    const cat = order[i];
    const c = cats.find((x) => x.cat === cat);
    const keepLower = new Set((c?.mustKeep || []).map((m) => m.toLowerCase()));
    const current = names(out[cat]);
    const trimmed = [];
    for (const n of current) {
      if (count > budget && !keepLower.has(n.toLowerCase())) {
        count--;
        continue;
      }
      trimmed.push(n);
    }
    if (!trimmed.length) delete out[cat];
    else out[cat] = regroup(trimmed, c);
  }

  return Object.keys(out).length ? out : null;
}

/**
 * Rebuild a row string, restoring the bank's grouping.
 *
 * The curator works with flat token names because a model handles a flat list
 * far more reliably than nested structure, so "AWS", "S3" and "Lambda" come
 * back as three names. This puts them back together as "AWS (S3, Lambda)",
 * which is how the bank writes it and how a reader expects it.
 */
export function regroup(names, cat) {
  const lower = new Set(names.map((n) => n.toLowerCase()));
  const bankToks = parseRow(cat?.bankValue ?? "");
  if (!bankToks.length) return names.join(", ");
  const picked = [];
  for (const t of bankToks) {
    const headIn = lower.has(t.head.toLowerCase());
    const kids = t.children.filter((c) => lower.has(c.toLowerCase()));
    if (headIn || kids.length) picked.push({ head: t.head, children: kids });
  }
  const grouped = new Set(
    bankToks.flatMap((t) => tokenNames(t).map((n) => n.toLowerCase())),
  );
  const leftovers = names.filter((n) => !grouped.has(n.toLowerCase()));
  return [renderRow(picked), ...leftovers].filter(Boolean).join(", ");
}
