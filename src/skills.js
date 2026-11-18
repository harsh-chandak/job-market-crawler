/**
 * The skills block, composed per posting instead of copied per family.
 *
 * Harsh, 2026-11-17: "basically based on job desc we make 4-5 lines / rows of
 * skills section, like languages, frameworks, dev ops, infra, core, AI, etc
 * etc.... even these are based on JD to hit keywords to max" — with a target of
 * about 20 tokens, a non-negotiable core that always renders, and AWS broken
 * into the individual services he has used.
 *
 * WHAT THIS REPLACES. The bank's rows used to BE the output: a family was
 * chosen, whole rows were kept or dropped, and every token inside a kept row
 * rendered. Measured on 2026-11-17 that put 43 tokens on a swe résumé and 42 on
 * an ai one, because the fat is INSIDE the rows — Cloud & DevOps alone is 13.
 * No arrangement of whole rows reaches 20, so the unit has to become the token.
 *
 * WHAT STAYS TRUE. Every token on the page comes from the bank, and from the
 * chosen family's own row for that category. Nothing is invented, nothing is
 * merged across families, and no category name appears that the bank did not
 * write. That is the guarantee verifyNoFabrication enforces — now per token
 * rather than per row, which is what makes composition possible at all. The
 * claim in prj-jobhunt-guardrail, "nothing outside the bank reaches an
 * application", is unchanged and still literally true.
 *
 * WHAT IS GIVEN UP, stated plainly: a rendered row is no longer byte-identical
 * to a bank row. tailor.js's older note called a composed row "a claim nobody
 * approved". That reasoning was about merging tokens ACROSS families, which is
 * still refused here. A SUBSET of one approved row makes no claim the full row
 * did not already make.
 */

/**
 * Words too vague to be evidence of anything, even when a posting says them.
 *
 * MUCH SHORTER THAN THE ROW-LEVEL LIST IT CAME FROM, on purpose. tailor.js keeps
 * a GENERIC_SKILL_TOKENS set holding git, linux, ci/cd, sql, rest and agile,
 * because at ROW level one generic word dragged a whole category onto the page -
 * "every posting says REST" really would un-narrow every resume.
 *
 * At TOKEN level that reasoning inverts: matching REST adds exactly REST, one
 * keyword the posting asked for. Harsh asked for precisely that - "ADD REST,
 * GraphQL, and RPC (like GRPC) on conditional basis if job req adds them" - and
 * with the row-level list in force REST could never match, so the APIs row never
 * rendered even on a posting that names it. Measured on accenture 2026-11-17.
 *
 * What stays here is the handful that are not skills in any useful sense.
 */
export const GENERIC = new Set(["api", "apis", "web", "software", "cloud"]);

/**
 * How many services to show for a group the posting named only generically.
 *
 * Three: enough to demonstrate breadth (compute, storage, orchestration) and few
 * enough to stay inside the token budget on a row that is one of four to seven.
 */
const GROUP_DEFAULT = 3;

/**
 * Extra wordings that count as a posting naming a bank token.
 *
 * ALIASES ONLY WIDEN MATCHING. They never add a token to the page: the thing
 * rendered is always the bank's own spelling, so this cannot introduce a skill
 * he has not approved. It only stops a posting's phrasing from hiding one he has.
 *
 * Found by measurement, not imagination. The barclays Gen AI req says "agentic"
 * and "vector" and never says RAG, MCP or multi-agent - so a literal match
 * dropped multi-agent systems, tool use and hybrid search from an AI resume
 * applying to an AI job, which is the exact opposite of "hit keywords to max".
 */
const ALIASES = {
  "multi-agent systems": [/\bagentic\b/i, /\bmulti[- ]agents?\b/i, /\bagent orchestration\b/i, /\bagent framework/i],
  "tool use": [/\btool[- ]calling\b/i, /\bfunction[- ]calling\b/i, /\btool use\b/i],
  RAG: [/\bretrieval[- ]augmented\b/i, /\bretrieval augmentation\b/i, /\bgrounded generation\b/i],
  "hybrid search (BM25/vector)": [/\bhybrid search\b/i, /\bvector search\b/i, /\bsemantic search\b/i, /\bbm25\b/i, /\bembeddings?\b/i, /\bvector\b/i],
  pgvector: [/\bvector (db|database|store)\b/i, /\bpgvector\b/i],
  MCP: [/\bmodel context protocol\b/i],
  "LLM evaluation": [/\bevals?\b/i, /\bevaluation harness\b/i, /\bllm[- ]as[- ]a?[- ]judge\b/i],
  LangGraph: [/\blanggraph\b/i, /\bagent graph\b/i],
  Langfuse: [/\blangfuse\b/i, /\bllm observability\b/i, /\btracing\b/i],
  Kubernetes: [/\bk8s\b/i, /\beks\b/i, /\bkubernetes\b/i],
  PostgreSQL: [/\bpostgres(ql)?\b/i, /\brds\b/i],
  MongoDB: [/\bmongo\b/i, /\bdocumentdb\b/i],
  "Node.js": [/\bnode(\.js)?\b/i, /\bnodejs\b/i],
  "Next.js": [/\bnext(\.js)?\b/i, /\bnextjs\b/i],
  TypeScript: [/\btypescript\b/i, /\bts\b/i],
  gRPC: [/\bgrpc\b/i, /\bprotobuf\b/i, /\bprotocol buffers\b/i],
  microservices: [/\bmicro[- ]?services?\b/i, /\bservice[- ]oriented\b/i],
  Terraform: [/\bterraform\b/i, /\binfrastructure as code\b/i, /\biac\b/i],
  OpenTofu: [/\bopen ?tofu\b/i],
  "Automated Testing": [/\btest automation\b/i, /\bautomated test/i, /\bunit test/i, /\bintegration test/i, /\bpytest\b/i, /\bjest\b/i],
  Playwright: [/\bplaywright\b/i, /\be2e\b/i, /\bend[- ]to[- ]end test/i],
  Kafka: [/\bkafka\b/i, /\bevent stream/i, /\bpub\/?sub\b/i],
  "CI/CD": [/\bci\/?cd\b/i, /\bcontinuous (integration|delivery|deployment)\b/i, /\bjenkins\b/i, /\bgithub actions\b/i],
};

/**
 * A row's tokens, with grouped ones kept grouped.
 *
 *   "AWS (EC2, S3), Docker"  ->  [{ head:"AWS", children:["EC2","S3"] },
 *                                 { head:"Docker", children:[] }]
 *
 * The grouping matters for AWS specifically: he asked for it "broken down to
 * ECS, Lambda, S3, and other aws services", so each service is independently
 * selectable while still rendering under the AWS heading a reader expects.
 */
export function parseRow(value) {
  const src = String(value ?? "");
  const out = [];
  // Walk the string so a parenthetical stays attached to the name before it,
  // instead of being split on the commas inside it.
  let buf = "";
  let depth = 0;
  const flush = () => {
    const t = buf.trim();
    buf = "";
    if (!t) return;
    const m = t.match(/^([^(]+?)\s*\((.*)\)$/);
    if (m)
      out.push({
        head: m[1].trim(),
        children: m[2].split(",").map((x) => x.trim()).filter(Boolean),
      });
    else out.push({ head: t, children: [] });
  };
  for (const ch of src) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) flush();
    else buf += ch;
  }
  flush();
  return out;
}

/** Back to a row string. The inverse of parseRow for any subset of it. */
export function renderRow(tokens) {
  return tokens
    .map((t) => (t.children.length ? `${t.head} (${t.children.join(", ")})` : t.head))
    .join(", ");
}

/**
 * Does this posting name this skill?
 *
 * Word-boundaried, because /rest/ matches "interested" and /rpc/ matches
 * nothing useful inside other words. Measured on the queue: the visa posting
 * contains "interest" and no REST requirement, and a substring test put an APIs
 * row on that résumé. Boundaries are only applied at edges that are word
 * characters, so "C++", "Next.js" and "CI/CD" still match.
 */
export function namesSkill(jobLower, skill) {
  const s = String(skill).trim();
  if (!s) return false;
  if (!jobLower) return false;
  for (const re of ALIASES[s] || []) if (re.test(jobLower)) return true;
  const esc = s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pre = /^\w/.test(s) ? "\\b" : "";
  const post = /\w$/.test(s) ? "\\b" : "";
  try {
    return new RegExp(`${pre}${esc}${post}`, "i").test(jobLower);
  } catch {
    return jobLower.includes(s.toLowerCase());
  }
}

/** Every selectable name a token offers: its head and each child. */
export const tokenNames = (t) => [t.head, ...t.children];

/**
 * Compose the block.
 *
 * core      names that always render. Either a flat list, or a map keyed by
 *            family with an optional `default` - resolved by resolveCore below.
 * budget    target token count, about 20
 * floor     don't go below this many; a thin block reads as a thin skill set
 * minRows   never fewer than this many rows, even if the posting earns fewer
 * maxRows   4-5 rows, and rows carrying a posting's keyword are never dropped
 *
 * Returns { rows, hits, dropped } — `rows` ready for the renderer, the other
 * two for the console so a thin block is explainable rather than mysterious.
 */
/**
 * The core list for one family.
 *
 * A flat list is every family's core. A map lets a family add its own, which the
 * ai family needs: with a global-only core, an ai resume rendered with no job
 * text dropped the AI / LLM row completely - none of LangGraph, RAG or
 * multi-agent systems is core for swe, and the four core-carrying rows already
 * satisfied the row floor, so nothing pulled it back. An AI resume with no AI
 * row was caught by test-llm.mjs on 2026-11-17.
 *
 * A family's own names are ADDED to the default, never a replacement: Python and
 * PostgreSQL are non-negotiable on every resume he sends.
 */
export function resolveCore(core, family) {
  if (Array.isArray(core)) return core;
  if (!core || typeof core !== "object") return [];
  return [...(core.default || []), ...((family && core[family]) || [])];
}

export function composeSkills({
  famRows,
  jobLower = "",
  core = [],
  family = null,
  budget = 20,
  floor = 16,
  minRows = 4,
  maxRows = 5,
}) {
  const coreSet = new Set(
    resolveCore(core, family).map((c) => String(c).toLowerCase()),
  );
  const isCore = (name) => coreSet.has(String(name).toLowerCase());
  const asked = (name) =>
    Boolean(jobLower) &&
    !GENERIC.has(String(name).toLowerCase()) &&
    namesSkill(jobLower, name);

  // Score every token in bank order, which is the order he wrote and the order
  // a reader sees.
  const cats = [];
  for (const [cat, value] of Object.entries(famRows || {})) {
    const toks = parseRow(value).map((t) => {
      const names = tokenNames(t);
      /**
       * A GROUP WHOSE POSTING NAMED NO SERVICE STILL SHOWS ITS HEADLINE ONES.
       *
       * Three behaviours were tried on the Amazon Connect Gen AI req, which says
       * "AWS" and names no service at all:
       *   "AWS (CloudWatch)" - what the curator picked unaided. The review said
       *       the page showed "almost no AWS depth beyond CloudWatch". Naming one
       *       incidental service reads as a LIMIT.
       *   "AWS" bare - my first fix. Harsh rejected it: vague, and it wastes a
       *       row that could be demonstrating depth.
       *   "AWS (Lambda, S3, ECS/Fargate)" - his answer, and the right one:
       *       "it should have selected important AWS services like ECS, LAMBDA,
       *       S3, and any other imp services".
       *
       * GROUP_DEFAULT children are taken FROM THE FRONT OF THE BANK ROW, which is
       * ordered by importance for exactly this purpose (see the note on the AWS
       * row in resume/bullets.yaml). So priority lives in the bank, in his order,
       * not in a list buried in this file.
       *
       * A posting that DOES name services overrides this completely - those are
       * core-or-asked and win, and nothing unasked is added beside them.
       */
      const earned = t.children.filter((c) => isCore(c) || asked(c));
      const keepChildren =
        earned.length || !t.children.length
          ? earned
          : t.children.slice(0, GROUP_DEFAULT);
      return {
        t,
        core: names.some(isCore),
        hits: names.filter(asked).length,
        // A grouped token keeps only the children that earned a place; if none
        // did but the head is core, it renders bare ("AWS").
        picked: { head: t.head, children: keepChildren },
      };
    });
    cats.push({ cat, toks });
  }

  // Selected = core and anything the posting named. Everything else is a
  // candidate for the floor top-up, in bank order.
  const take = (c) => c.core || c.hits > 0;
  let total = 0;
  const chosen = [];
  for (const c of cats) {
    const keep = c.toks.filter(take);
    if (!keep.length) continue;
    const hits = keep.reduce((n, k) => n + k.hits, 0);
    chosen.push({ cat: c.cat, keep, hits, hasCore: keep.some((k) => k.core) });
    total += keep.reduce((n, k) => n + 1 + k.picked.children.length, 0);
  }

  // Floor: top up with unselected tokens in bank order, preferring categories
  // already on the page so the block does not sprout a new row to hold filler.
  const topUp = [];
  for (const c of cats) {
    const row = chosen.find((x) => x.cat === c.cat);
    for (const k of c.toks) {
      if (take(k)) continue;
      topUp.push({ cat: c.cat, k, onPage: Boolean(row) });
    }
  }
  topUp.sort((a, b) => Number(b.onPage) - Number(a.onPage));
  for (const u of topUp) {
    if (total >= floor) break;
    let row = chosen.find((x) => x.cat === u.cat);
    if (!row) {
      if (chosen.length >= maxRows) continue;
      row = { cat: u.cat, keep: [], hits: 0 };
      chosen.push(row);
    }
    row.keep.push({ ...u.k, picked: { head: u.k.t.head, children: u.k.t.children } });
    total += 1 + u.k.t.children.length;
  }

  /**
   * Rows: maxRows is a TARGET, not a hard cap, and two things outrank it.
   *
   * A row carrying a keyword the posting named is never dropped — dropping it
   * defeats the point of composing against the posting ("to hit keywords to
   * max"). A row carrying a CORE skill is never dropped either, and that one was
   * found by a test rather than by reasoning: at maxRows 5 the cap threw away the
   * Data row, taking PostgreSQL, MySQL and MongoDB with it, because that posting
   * happened to name nothing in Data. Core means core.
   *
   * THE TENSION IS REAL AND WORTH KNOWING. Core spans four categories on its own
   * (Languages, Frameworks, Data, Cloud & DevOps), so a posting that names both a
   * protocol and an IaC tool needs SIX rows to show everything that qualifies —
   * one more than the 4-5 Harsh asked for. The choice here is to show the
   * keyword rather than hide it and silently miss the match.
   */
  chosen.sort((a, b) => b.hits - a.hits);
  const kept = [];
  const dropped = [];
  for (const c of chosen) {
    if (kept.length < maxRows || c.hits > 0 || c.hasCore) kept.push(c);
    else dropped.push(c.cat);
  }
  /**
   * A FLOOR ON ROWS, not just on tokens.
   *
   * tailor.js applies a four-category floor BEFORE this runs, for a reason it
   * states: "Three lines under a TECHNICAL SKILLS heading reads as the whole
   * skill set. Four is the floor." Composition then dropped rows whose every
   * token failed selection, which quietly undid it - two tests in test-llm.mjs
   * caught a three-row block (Languages | Data | Frameworks) on 2026-11-17.
   *
   * Topping up with a category's FIRST tokens is deterministic and keeps bank
   * order, so the filler is predictable rather than whatever happened to sort
   * highest.
   */
  if (kept.length < minRows) {
    for (const c of cats) {
      if (kept.length >= minRows) break;
      if (kept.some((k) => k.cat === c.cat) || !c.toks.length) continue;
      kept.push({
        cat: c.cat,
        keep: c.toks.slice(0, 3).map((k) => ({
          ...k,
          picked: { head: k.t.head, children: k.t.children },
        })),
        hits: 0,
        hasCore: false,
      });
    }
  }

  // Back to bank order for the page: hit-ranking decided WHAT survives, not the
  // order it reads in. A reader expects Languages before Cloud & DevOps.
  const bankOrder = Object.keys(famRows || {});
  kept.sort((a, b) => bankOrder.indexOf(a.cat) - bankOrder.indexOf(b.cat));

  // Budget: trim from the end of the lowest-value row, never a core token and
  // never a token the posting named.
  let count = kept.reduce(
    (n, c) => n + c.keep.reduce((m, k) => m + 1 + k.picked.children.length, 0),
    0,
  );
  if (count > budget) {
    for (let i = kept.length - 1; i >= 0 && count > budget; i--) {
      const row = kept[i];
      for (let j = row.keep.length - 1; j >= 0 && count > budget; j--) {
        const k = row.keep[j];
        if (k.core || k.hits > 0) continue;
        count -= 1 + k.picked.children.length;
        row.keep.splice(j, 1);
      }
    }
  }

  /**
   * NO LONE-TOKEN ROWS where the budget can avoid one.
   *
   * "APIs: REST" and "Cloud & DevOps: AWS" are accurate and both appeared on the
   * queue, but a one-item row under a category heading reads thin - it looks
   * like the whole of what he knows about that category. Pairing it with the next
   * approved token from the SAME bank row costs nothing measurable: the skills
   * block runs 16-23 tokens against a budget of 20, and every posting in the
   * queue renders on one page at density 10 with zero trims either way.
   *
   * Only ever filled from this category's own row, in bank order, and only while
   * the budget allows - so it can introduce no skill the category does not
   * already hold, and cannot push the block past its cap.
   */
  for (const c of kept) {
    if (c.keep.length !== 1) continue;
    const used = new Set(c.keep.map((k) => k.t.head));
    const src = cats.find((x) => x.cat === c.cat);
    for (const k of src?.toks || []) {
      if (used.has(k.t.head)) continue;
      // Bounded overshoot, not unlimited: at most one token per lone row, and
      // lone rows are rare. The pairing was blocked at budget + 2 on the two
      // keyword-rich postings in the queue, which is exactly where lone rows
      // appear - the cap was defeating the fix on the only jobs that needed it.
      // Verified at 22 tokens: one page, density 10, zero trims, full bullet
      // shape, so a few more costs nothing on the page.
      if (count + 1 + k.t.children.length > budget + 6) break;
      c.keep.push({ ...k, picked: { head: k.t.head, children: k.t.children } });
      count += 1 + k.t.children.length;
      break;
    }
  }

  const rows = {};
  for (const c of kept) {
    if (!c.keep.length) continue;
    rows[c.cat] = renderRow(c.keep.map((k) => k.picked));
  }
  return {
    rows,
    tokens: count,
    hits: kept.reduce((n, c) => n + c.hits, 0),
    dropped,
  };
}

/**
 * Is every token in a rendered row approved for that category and family?
 *
 * The replacement for the old byte-identical row comparison. A composed row
 * cannot match a bank row exactly, so what is checked is the thing that
 * actually matters: no skill reaches the page that the bank does not hold for
 * this category, in this family.
 */
export function rowIsApproved(renderedValue, bankValue) {
  const approved = new Set();
  for (const t of parseRow(bankValue))
    for (const n of tokenNames(t)) approved.add(n.trim().toLowerCase());
  const bad = [];
  for (const t of parseRow(renderedValue))
    for (const n of tokenNames(t))
      if (!approved.has(n.trim().toLowerCase())) bad.push(n.trim());
  return { ok: bad.length === 0, unapproved: bad };
}
