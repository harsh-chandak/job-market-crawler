/**
 * Resume tailoring.
 *
 * The safety model is structural, not prompt-based: the model is asked to return
 * BULLET IDS, never text. Rendering looks each id up in resume/bullets.yaml and
 * emits the approved string verbatim. A model that hallucinates simply produces
 * an id that does not exist, which is caught and dropped — it cannot invent an
 * employer, a date, or a metric, because it never writes prose at all.
 *
 * That is what makes it safe to develop against a 3B local model, and it is why
 * fabrication is impossible rather than merely discouraged. Lying on a job
 * application is a real problem in general and a worse one during a visa
 * process, so this is enforced in code.
 *
 * The model's actual job is small and well-posed: pick the variant, choose which
 * pre-written bullets to include, and order them.
 */

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { createHash } from "node:crypto";
import { completeWithFallback as complete } from "./llm.js";
import { composeSkills, rowIsApproved, namesSkill, GENERIC, parseRow, tokenNames } from "./skills.js";
import { curateSkills } from "./skills-curator.js";

/** Every selectable name in a skills row, groups expanded. */
const parseRowNames = (v) => parseRow(v).flatMap(tokenNames);

const HERE = dirname(fileURLToPath(import.meta.url));
const BANK_PATH = join(HERE, "..", "resume", "bullets.yaml");

export async function loadBank(path = BANK_PATH) {
  return YAML.parse(await readFile(path, "utf8"));
}

/** Flat id -> {text, families, tags, section} index over the whole bank. */
export function indexBullets(bank) {
  const idx = new Map();
  for (const exp of bank.experience || []) {
    for (const b of exp.bullets || []) {
      idx.set(b.id, {
        ...b,
        section: "experience",
        parent: exp.id,
        company: exp.company,
        cap: exp.max_bullets ?? null,
      });
    }
  }
  for (const prj of bank.projects || []) {
    for (const b of prj.bullets || []) {
      idx.set(b.id, {
        ...b,
        section: "projects",
        parent: prj.id,
        project: prj.name,
        cap: prj.max_bullets ?? null,
        // What the project IS, and whether it shipped. The selector was shown
        // only "name, up to N" and so ranked projects blind: on 2026-10-21,
        // with two slots open, it put the GRADED COURSE PROJECT on three of six
        // resumes ahead of two published npm packages, because nothing in the
        // catalogue said which was which.
        what: prj.what ?? null,
        context: prj.context ?? null,
        showProjects: bank.render?.max_projects ?? null,
        fillProjects: bank.render?.fill_projects ?? null,
      });
    }
  }
  return idx;
}

export const SELECT_SCHEMA = {
  type: "object",
  required: ["family", "bulletIds"],
  properties: {
    family: { type: "string", enum: ["swe", "ai"] },
    bulletIds: { type: "array", maxItems: 24, items: { type: "string" } },
    skillCategories: { type: "array", maxItems: 6, items: { type: "string" } },
    rationale: { type: "string" },
  },
};

const SYSTEM = `You select resume content. You return JSON only.

You are given a job posting and a list of AVAILABLE BULLET IDs with their text.
Choose which bullets belong on the resume for THIS job, and in what order.

HARD RULES
- Return ONLY ids from the provided list. Never write or edit bullet text.
- Never invent an id. If unsure, omit it.
- Keep bullets from the same employer contiguous, ordered most-relevant-first.
- Choose "family" as the best-matching variant: swe or ai.

HOW MANY
- Each employer and project shows its cap in the catalogue ("walnutech, up to
  6"). The current role carries the most weight. Pick up to the cap, best
  first; the renderer trims from the end if the page runs over.
- Projects: the PROJECTS header says how many show. Each shown project needs at
  least three bullets; give it its best three, strongest first.
- PROJECT PRIORITY, in this order, and fit to the posting breaks ties WITHIN a
  tier, never across them:
    1. The published tools — shadowjoin and Concord Engine. These are installable
       software other people can run. At least one belongs on the page.
    2. The job market crawler. Real and his own, but unpublished, and it is the
       project every resume already leans on.
    3. The graded course project, last. Give it a slot only when the posting's
       own subject is what that project is about — a streaming or graph role —
       and never ahead of a published tool.
  A resume that leads on a course project while two published packages sit
  unused reads as a student's page. That happened on three of six resumes on
  2026-10-21 and the catalogue's own context line alone did not stop it.
- Selecting fewer than the target is better than padding with a weak bullet.

WHAT TO PREFER
- A bullet whose MECHANISM matches the posting beats one whose keywords match.
  "cut reranker latency by index-keying the scoring path" beats a bullet that
  merely contains the word "latency".
- A bullet carrying a number beats one that does not, when both are relevant.
- Impact on the product beats a task. Prefer a bullet that says what changed
  for the people using the product (students, counselors, clients) or for the
  business over one that describes routine engineering work: deploying a
  service, using a tool, a count of PRs, "built the frontend and backend".
  Those task bullets carry keywords the skills section already carries. Use at
  most one per employer, and only when the posting asks for that exact thing.
- For the current role, lead with its strongest outcome bullets unless the
  posting's subject rules them out.
- Drop a bullet whose subject the posting never mentions, however impressive it
  is. A resume that answers a different question reads as a mismatch.

ORDER: THE ROLE MUST READ AS ONE ACCOUNT, NOT A PILE
A reader goes down an employer's bullets in order. Ordering by relevance alone
produces lines that each make sense and together say nothing. Build each
employer's block so it reads as a single account of the work:
- Open with what he owned or changed for the people using the product. That is
  the bullet the recruiter actually reads; it has to stand alone.
- Follow it with how, or at what scale. The second bullet should answer the
  question the first one raises.
- Put correctness, reliability and recovery work AFTER the thing it protected,
  so the reader already knows what was at stake when they reach it. A bullet
  about stopping double writes means little before the reader knows what was
  being written.
- End the block on the bullet that lands hardest for THIS posting.
- No two adjacent bullets may make the same point. If two cover the same system,
  keep the stronger and spend the slot on a different facet of the work.
- Across employers, later roles must not re-prove what an earlier one already
  established. The page should read as a progression, not three versions of the
  same engineer.

In "rationale", state the through-line in one sentence: what this ordering is
meant to make the reader conclude. If no through-line can be stated, the
selection is a pile and should be reordered before returning it.

SKILLS
- Return "skillCategories": choose ONLY from the SKILL CATEGORIES list given
  below the bullets, copied exactly. Name the ones worth showing for THIS job,
  in priority order, and omit any the posting gives no reason to include.
- A crowded skills block reads as a list of everything ever touched. Four
  categories is plenty; three is fine.

Return JSON:
{"family":"...","bulletIds":[...],"skillCategories":[...],"rationale":"..."}`;

/**
 * Does a `requires`-gated bullet apply to this posting?
 *
 * Some material is true and worth keeping but only worth SAYING when the employer
 * asked for it. Fluency with AI coding agents reads as substance to a team that
 * lists Claude Code in the job description and as filler to one that does not, and
 * a resume that volunteers it unprompted spends a line to look less focused.
 *
 * A bullet with no `requires` behaves exactly as before. One with `requires` is
 * invisible unless the posting mentions at least one of its terms.
 *
 * Absent job text excludes gated bullets rather than including them. A render with
 * nothing to match against cannot know the gate opens, and silently defaulting to
 * "show it" would make the gate meaningless in exactly the paths that skip it —
 * tests, previews, the stub selector.
 */
/**
 * `allowWhenNoJob` exists for a CV that has no posting behind it.
 *
 * "No posting text" and "the posting did not ask for this" are not the same
 * fact, and this function treated them as one. Only three of the bank's 38
 * bullets carry `requires:`, and on a forwardable CV all three were withheld:
 * the fabrication guardrail, the Concord refusal gate, and the LLM cost work.
 * Those are three of the strongest lines he has, two of them the clearest
 * evidence of judgement about models rather than enthusiasm for them, and no
 * resume handed to a person had ever carried any of them.
 *
 * It also left a dangling reference on the page. `prj-concord-loop` says "Grew
 * it from a refusal gate into the whole run" while `prj-concord-refusal`, the
 * bullet that says what the refusal gate is, was gated off — so a reader met the
 * term with nothing behind it.
 *
 * Opt-in, not a flipped default. With a posting in hand the gate is doing
 * exactly what it was built for and nothing here changes that: callers that pass
 * jobLower are unaffected, and so is every posting-driven resume.
 */
export function gatePasses(bullet, jobLower, { allowWhenNoJob = false } = {}) {
  const req = bullet.requires;
  if (!req || !req.length) return true;
  if (!jobLower) return allowWhenNoJob;
  return req.some((term) => jobLower.includes(String(term).toLowerCase()));
}

function bulletCatalogue(idx, family, jobLower) {
  // Employers and projects were rendered identically — every row read
  // `id [walnutech] (tags): text`, with nothing to say that walnutech is a job
  // and jobhunt is a side project. The HOW MANY rules give employers a target of
  // 4/4/5 and projects 1-2, and the model was being asked to apply them to
  // categories it could not see. Measured over 51 selections: the job-hunt
  // project appeared on 13, telemetry on 4, kafka-neo4j on 2, and one resume ran
  // Walnutech to 12 bullets because nothing bounded it. Labelling the two groups
  // is the whole fix.
  const employer = [], project = [];
  const caps = new Map();
  for (const [id, b] of idx) {
    if (!caps.has(b.parent)) caps.set(b.parent, { section: b.section, cap: b.cap, what: b.what ?? null, context: b.context ?? null, show: b.showProjects ?? null, fill: b.fillProjects ?? null });
    /**
     * RETIRED IS A REMOVAL, NOT A FAMILY VARIANT, so it is unconditional.
     *
     * The family check below cannot cover it: selectBullets chooses the family
     * AND the bullet ids in one call, so `family` is undefined when this prompt
     * is built unless a caller forced one. Retired bullets were therefore still
     * offered to the selector on every real run.
     *
     * The renderer refuses to render them (see the family gate in pickFor), so
     * nothing retired reached a page - but the selector spent picks on them. On
     * the 2026-11-17 regen the JPMC selection used FOUR of its five Vantion
     * picks on retired lines (wal-mobile, wal-inbox-nudges, wal-durable,
     * wal-chat-outage); with three further lines in avoidIds there were too few
     * live candidates left and Vantion rendered four bullets instead of five.
     *
     * Not offering them is the fix. Nine bullets are retired in this bank.
     */
    if ((b.families || []).includes("retired")) continue;
    // Show the family-appropriate variants plus anything universal.
    if (family && b.families?.length && !b.families.includes(family)) continue;
    // Withhold gated bullets the posting did not ask for, so the model cannot
    // select what the renderer would then have to drop.
    if (!gatePasses(b, jobLower)) continue;
    (b.section === "projects" ? project : employer).push(
      `${id} [${b.parent}] (${(b.tags || []).join(",")}): ${b.text}`,
    );
  }
  // Each role's weight on the page, so the selector ranks within it instead of
  // picking twelve from the current role for the renderer to throw away.
  const capsFor = (section) =>
    [...caps]
      .filter(([, v]) => v.section === section && v.cap)
      .map(([p, v]) => {
        const note = [v.what, v.context].filter(Boolean).join(" — ");
        return `${p}, up to ${v.cap}${note ? ` (${note})` : ""}`;
      })
      .join("; ");
  const head = (label, section, extra = "") => {
    const parts = [extra, capsFor(section)].filter(Boolean).join("; ");
    return parts ? `${label} (${parts}):` : `${label}:`;
  };
  const show = [...caps.values()].find((v) => v.section === "projects" && v.show)?.show;
  const fill = [...caps.values()].find((v) => v.section === "projects" && v.fill)?.fill;
  return [
    head("EMPLOYERS", "experience"),
    ...employer,
    "",
    head("PROJECTS", "projects", show ? `show ${show}${fill > show ? `, ${fill} if the page has room` : ""}` : ""),
    ...project,
  ].join("\n");
}

function stubFactory(seed, user) {
  const ids = [...user.matchAll(/^([a-z0-9-]+) \[/gm)].map((m) => m[1]);
  return {
    family: ["swe", "ai"][seed % 2],
    bulletIds: ids.slice(0, 12),
    rationale: "stub selector — deterministic",
  };
}

/**
 * Ask the model which bullets to use.
 * Returns { family, bulletIds, dropped } where `dropped` records any id the
 * model produced that does not exist — the fabrication signal.
 */
// Bullet selection only needs enough JD to judge relevance. The full 5k chars
// pushed each call to ~5k tokens, which exhausts a free-tier TPM budget in two
// requests and turns every subsequent call into a multi-minute 429 wait.
const TAILOR_DESC_CHARS = Number(process.env.TAILOR_DESC_CHARS || 2200);

/**
 * A requirements HEADING, not any mention of the words.
 *
 * A bare /skills|responsibilities/ matches boilerplate prose — Scout Motors says
 * "respect" and "hard work" in a paragraph about 1960s trucks and tripped an
 * earlier version of this pattern at character 300, which then reported the
 * requirements as "found" and changed nothing. A heading sits at a line start or
 * after a period, and is followed by a colon, a newline, or the end of a short
 * line.
 */
const REQUIREMENTS_RE = new RegExp(
  String.raw`(^|
|\.\s{1,3})\s*(?:basic |minimum |preferred |required )?` +
    String.raw`(qualifications|requirements|responsibilities|what you.{0,3}ll (?:do|need|bring)` +
    String.raw`|what we.{0,3}re looking for|who you are|about the role)` +
    String.raw`\s*[:
]`,
  "i",
);

/**
 * The slice of a posting worth spending tokens on.
 *
 * Taking the first N characters assumes a posting opens with the job. Many open
 * with the company: Scout Motors leads an AI Infrastructure Engineer posting with
 * two paragraphs on electric powertrains and a gas range extender. Across the 84
 * approved jobs, 18 keep their requirements past character 2200 — for those the
 * selector was choosing bullets from boilerplate alone, having never read a
 * single requirement.
 *
 * When the requirements start late, keep a short head for role framing and spend
 * the rest of the budget from the requirements onward. Same token budget, just
 * aimed at the half of the posting that decides which bullets belong.
 */
/**
 * Signals that a stretch of text is telling you what the job needs, rather than
 * what the company believes about itself.
 */
/**
 * Words that mean a passage is stating what the job needs.
 *
 * Note what is NOT here: a raw bullet marker. Counting "-" and "•" made every
 * list look like requirements, and benefits, relocation policy and equal-
 * opportunity statements are the most bullet-dense parts of a posting. Scoring
 * on markers sent Scout Motors' excerpt to its office-attendance policy.
 */
const REQ_SIGNAL =
  /\bexperience\b|\byears?\b|\bproficien|\bfamiliar|\bdegree\b|\bbachelor|\bmaster|\bknowledge of\b|\bability to\b|\byou (will|have|should)\b|\bstrong\b|\bexpertise\b|\bbuild|\bdesign|\bdevelop|\bpython\b|\bjava\b|\btypescript\b|\bsql\b|\baws\b|\bapi\b|\bkubernetes\b|\bllm\b|\bmachine learning\b|\bdistributed\b/gi;

/** Passages that are dense but worthless: pay, perks, policy, legal. */
const BOILERPLATE_SIGNAL =
  /\bequal opportunity\b|\bbenefits?\b|\b401\(?k\)?|\bpto\b|\bpaid time off\b|\bsalary range\b|\bcompensation\b|\bin the office\b|\bdays per week\b|\brelocation\b|\bvisa\b|\bbackground check\b|\bdisability\b|\bveteran\b|\breasonable accommodation\b|\bheadquarters\b|\bperks?\b|\binsurance\b/gi;

const density = (s) => {
  const per1k = (re) => ((s.match(re) || []).length) / (s.length / 1000 || 1);
  // Boilerplate counts double against, because a passage that is both is a
  // benefits list that happens to say "experience" once.
  return per1k(REQ_SIGNAL) - 2 * per1k(BOILERPLATE_SIGNAL);
};

/**
 * Sentences that decide whether he is eligible at all, wherever they sit.
 *
 * BOILERPLATE_SIGNAL counts `\bvisa\b` DOUBLE AGAINST a window, so the excerpt
 * was not losing the sponsorship clause by accident — it was engineered to drop
 * it, along with the benefits and EEO prose it usually sits in. For most readers
 * that is right. For an F-1 candidate it throws away the one sentence that
 * decides everything.
 *
 * Measured: Roblox's "Software Engineer, Ads Platform" scored 75 on the excerpt
 * and 20 on the full text, and the model said why — "posting explicitly states
 * they may not support H-1B sponsorship". The excerpt's own gap list said
 * "posting silent on visa sponsorship". It was not silent. The sentence was 2,035
 * characters past the cut.
 *
 * So these sentences are now carried out of band and appended whole, paid for out
 * of the same budget rather than added to it.
 */
const CONSTRAINT_RE =
  /[^.\n]{0,200}\b(sponsor\w*|work authorization|work authorisation|visa status|security clearance|citizens?h?i?p?|green card|permanent resident|export control|itar|us person)\b[^.\n]{0,200}[.\n]?/gi;
const CONSTRAINT_BUDGET = 600;

function constraintLines(d) {
  CONSTRAINT_RE.lastIndex = 0;
  const seen = new Set();
  let out = "";
  let m;
  while ((m = CONSTRAINT_RE.exec(d)) !== null) {
    const line = m[0].replace(/\s+/g, " ").trim();
    if (line.length < 20 || seen.has(line)) continue;
    seen.add(line);
    if (out.length + line.length + 1 > CONSTRAINT_BUDGET) break;
    out += (out ? "\n" : "") + line;
  }
  return out;
}

export function jobExcerpt(description = "", limit = TAILOR_DESC_CHARS) {
  const d = String(description || "");
  if (d.length <= limit) return d;
  // Reserved first, so the excerpt still honours its budget. A posting with no
  // eligibility language pays nothing.
  const constraints = constraintLines(d);
  if (constraints) limit = Math.max(600, limit - constraints.length - 24);
  const HEAD = Math.min(600, Math.floor(limit / 3));
  const BODY = limit - HEAD;

  // Three candidate windows, and the densest wins.
  //
  // An earlier version let a heading short-circuit everything, which put us back
  // where we started: Scout Motors matches a heading pattern early, inside two
  // paragraphs about 1960s trucks, so the rule fired, returned the opening, and
  // reported success. A heading is good evidence, not proof — score it like any
  // other candidate.
  const candidates = [{ at: 0, text: d.slice(0, limit) }];

  const m = d.match(REQUIREMENTS_RE);
  if (m) {
    const at = m.index + (m[1] ? m[1].length : 0);
    candidates.push({ at, text: d.slice(at, at + BODY) });
  }
  for (let i = 0; i + BODY <= d.length; i += 200) {
    candidates.push({ at: i, text: d.slice(i, i + BODY) });
  }

  let best = candidates[0], bestScore = density(candidates[0].text);
  for (const c of candidates.slice(1)) {
    const sc = density(c.text);
    // Strictly densest wins. The earlier-window bias this used to carry was
    // guarding against benefits and EEO sections, which BOILERPLATE_SIGNAL now
    // subtracts directly — and the bias was costing real hits: Scout Motors
    // keeps its Kubernetes and Python requirements in the last 400 characters,
    // and an office-attendance paragraph held the lead by less than the margin.
    if (sc > bestScore) { bestScore = sc; best = c; }
  }
  const body = best.at === 0 ? d.slice(0, limit) : `${d.slice(0, HEAD)}\n…\n${best.text}`;
  // Appended even when the chosen window already contains one of them: a second
  // copy costs a few tokens, and a missed one costs a wrong answer on the only
  // question with no second chance.
  return constraints ? `${body}\n…\n[eligibility statements from the full posting]\n${constraints}` : body;
}

export async function selectBullets(job, bank, opts = {}) {
  const idx = indexBullets(bank);
  // Lines a reviewer judged weak for this posting are not offered again.
  for (const id of opts.avoidIds || []) idx.delete(id);
  const catalogue = bulletCatalogue(
    idx,
    null,
    [job.title, job.description].filter(Boolean).join("\n").toLowerCase(),
  );

  // ORDER MATTERS FOR COST, NOT JUST READABILITY.
  //
  // Prompt caching is a prefix match: everything before the last cache
  // breakpoint is reusable, everything after it is not. The catalogue is ~2,500
  // tokens and byte-identical on every call; the job posting is a few hundred
  // and different every time. With the posting first — as this was written —
  // the catalogue sat behind volatile bytes and nothing could ever cache.
  //
  // Catalogue first, posting last. The catalogue is now a cacheable prefix that
  // bills at a tenth of the input rate from the second call onward.
  // The category names go in the cacheable prefix with the bullets. They are
  // identical on every call, so they cost a tenth of the input rate from the
  // second call onward — and without them the model was being asked to name
  // categories from a list it had never been shown. It guessed "Backend & APIs",
  // "Databases" and "Cloud & Infrastructure" against a bank holding
  // "Frameworks", "Data" and "Cloud & DevOps"; 30 of 48 selections matched too
  // few names and silently fell back to rendering every category, which is the
  // crowded skills block the rule exists to prevent.
  const categories = [
    ...new Set(Object.values(bank.skills || {}).flatMap((v) => Object.keys(v || {}))),
  ];
  const cachePrefix = [
    `AVAILABLE BULLETS:`,
    catalogue,
    ``,
    `SKILL CATEGORIES (copy names exactly):`,
    categories.join(" | "),
    ``,
  ].join("\n");

  const user = [
    `JOB POSTING:`,
    `Company: ${job.companyName || job.companyToken}`,
    `Title: ${job.title}`,
    `Location: ${(job.locations || []).slice(0, 3).join(" | ")}`,
    `Description:\n${jobExcerpt(job.description) || "(unavailable)"}`,
    ``,
    ...(opts.hint ? [`REVIEWER NOTE ON THE FIRST DRAFT: ${opts.hint}`, ``] : []),
    // Must list every field the SYSTEM prompt asks for. This line is the last
    // thing the model reads and it used to omit skillCategories, which is
    // optional in the schema — so three of 51 selections simply dropped it and
    // validated clean.
    `Return JSON: {"family": "...", "bulletIds": [...], "skillCategories": [...], "rationale": "..."}`,
    `Keep rationale to one sentence, 200 characters or fewer.`,
  ].join("\n");

  const res = await complete({
    stage: "tailor",
    system: SYSTEM,
    cachePrefix,
    user,
    schema: SELECT_SCHEMA,
    // Bullet selection is a constrained pick-from-a-fixed-list with a schema, and
    // Sonnet 5 thinks by default. Measured on one posting: adaptive thinking spent
    // 1,570 output tokens to return 14 ids; thinking off spent 204 to return 13.
    // Output is the largest line item in this pipeline, so that was 87% of the
    // bill buying one extra id.
    //
    // It also caused a failure, not just cost. Thinking tokens count against
    // max_tokens, so a verbose reasoning pass ran the 2,000 ceiling and truncated
    // the JSON mid-object — the ROBLOX resume was lost to exactly that.
    thinkingDisabled: true,
    // Headroom, not generosity: output bills only what is produced, and a reply
    // clipped at the ceiling is a lost resume. Sonnet writes ~1,050 tokens here.
    maxTokens: 2000,
    stubFactory,
    ...opts.llm,
  });

  const requested = res.data.bulletIds || [];
  const kept = [];
  const dropped = [];
  const seen = new Set();
  for (const id of requested) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (idx.has(id)) kept.push(id);
    else dropped.push(id); // hallucinated id — never rendered
  }

  return {
    family: res.data.family,
    bulletIds: kept,
    skillCategories: res.data.skillCategories || null,
    dropped,
    rationale: res.data.rationale || null,
    _meta: {
      provider: res.provider,
      model: res.model,
      attempts: res.attempts,
      // Surface the fallback. It was silent, and silence hid the actual cause of
      // thin tailoring for a whole session: Groq rate-limits with a 2230s
      // retry-after once the free tier is spent, every call quietly drops to a
      // local 7B, and a 7B returns about a quarter of the ids asked for.
      fellBackFrom: res.fellBackFrom || null,
      fallbackReason: res.fallbackReason || null,
    },
  };
}

/**
 * Render a resume from ids. Text comes exclusively from the bank.
 *
 * `fallbackToFamily` guarantees a usable resume even when the model returns
 * garbage: any employer left with no selected bullets falls back to that
 * employer's default bullets for the chosen family. A tailored resume is a
 * nice-to-have; having *a* resume is not optional if we are going to submit.
 */
/**
 * How well one bank bullet answers one posting, 0..n.
 *
 * Tags are worth more than prose words because they were assigned deliberately,
 * and a tag appearing in the posting is a direct statement that the posting asks
 * for that thing. Prose overlap is a weaker signal but catches vocabulary the
 * tags do not carry.
 *
 * Stopwords are excluded and only words of 5+ characters count, because "with",
 * "built" and "across" appear in every posting and every bullet and would drown
 * the signal.
 */
export function bulletRelevance(bullet, jobTextLower) {
  if (!jobTextLower) return 0;
  let score = 0;
  for (const tag of bullet.tags || [])
    if (jobTextLower.includes(String(tag).toLowerCase())) score += 3;
  const words = new Set(
    String(bullet.text || "")
      .toLowerCase()
      .match(/[a-z][a-z+.#/-]{4,}/g) || [],
  );
  for (const w of words) if (jobTextLower.includes(w)) score += 1;
  return score;
}

export function renderResume(
  bank,
  { family, bulletIds },
  // 4, not 5. The Vantion rewrite took that employer from 11 bullets to 17, and
  // at 5-per-employer the SWE variant spills to a second page that the
  // trim-until-fits loop cannot recover — it ran 13 trims and still overflowed.
  // One page is the constraint the whole renderer exists to satisfy, so the cap
  // moves rather than the page count.
  // 6, not 4: the user wants 4-6 bullets per role, and the renderer now enforces
  // a floor of 4 rather than trimming to one, so handing it more to work with is
  // safe. maxProjects caps the projects section — two strong projects read
  // better than three thin ones, and it is the cheapest page space to reclaim.
  {
    // Per-role caps in the order the employers appear: 4, 4, 5. The most recent
    // role gets fewer because its bullets are longer and denser; the oldest gets
    // more because breadth is what it is there to show. Falls back to
    // maxPerEmployer for any role beyond the list.
    // 6/6/6 and two projects, matching the target resume supplied by the
    // candidate. This supersedes an earlier 4/4/5 instruction: the PDF is the
    // concrete artefact and it fits on one page, so there is no reason to give
    // up six bullets of evidence.
    perRoleCaps = [6, 6, 6],
    maxPerEmployer = 6,
    maxProjects = 2,
    // A ceiling over each project's own max_bullets, which defaults to 2.
    //
    // Raised 3 -> 5 so the BANK governs project depth rather than this constant
    // silently overriding it. Setting the crawler project's max_bullets to 5 in
    // bullets.yaml changed nothing while this was 3, because the two meet as
    // Math.min(5, 3) — the bank said five, the page rendered three, and the only
    // way to notice was to count the bullets on a rendered page.
    //
    // 5 is not arbitrary: it is the largest bullet count any project in the bank
    // has written, so this no longer clips any project, and a project with fewer
    // still renders what it has. renderPdf still has the final say on whether the
    // page fits at 10pt, so this raises the ceiling without forcing a second page.
    maxPerProject = 5,
    skillCategories = null,
    // The posting text, so top-up can rank by relevance instead of bank order.
    jobText = null,
    exclude = null,
    fallbackToFamily = true,
    // For a CV with no posting behind it. See gatePasses.
    allowGatedWithoutJob = false,
  } = {},
) {
  const idx = indexBullets(bank);
  const order = new Map(bulletIds.map((id, i) => [id, i]));
  const jobLower = jobText ? String(jobText).toLowerCase() : null;
  // Bullets a review took out of this resume; top-up must not put them back.
  const excluded = new Set(exclude || []);

  /**
   * Selected bullets first, then TOP UP to the cap from the family defaults.
   *
   * The previous version only fell back when a role had ZERO selected bullets,
   * which made partial selection strictly worse than none: a selector returning
   * three ids for the whole resume gave the newest role one bullet while the two
   * older roles, having none, each got the full six. A one-bullet current role
   * reads as a thin career, and the cause was never the bank or the layout — it
   * was trusting the selector for completeness as well as for ranking.
   *
   * The selector ranks. The renderer guarantees the shape. Local models in
   * particular return far fewer ids than asked for — qwen2.5:7b averaged 5.2
   * against the 22 a full resume needs — and a resume must not degrade because a
   * 7B model was terse.
   *
   * Top-up is ordered by relevance to the posting, not by bank order. With the
   * selector supplying about a quarter of the bullets, bank order meant three
   * quarters of every resume was identical regardless of the job — the shape was
   * right and the tailoring was theatre.
   */
  const pickFor = (parentId, available, cap = maxPerEmployer, minBullets = 0) => {
    /**
     * THE FAMILY GATE, APPLIED TO EXPLICITLY SELECTED BULLETS TOO.
     *
     * This is the gate that makes `families: [retired]` mean anything, and until
     * 2026-11-17 it did not exist on this path. Only the TOP-UP below filtered by
     * family; a bullet the selector named by id went straight through, so the
     * retirement idiom this bank uses everywhere was decorative.
     *
     * Measured the day nine bullets were retired: a regen of all six queued
     * resumes selected a retired bullet on SIX OF SIX. wal-mobile rendered on two
     * pages and the recruiter review flagged it as a weak line both times -
     * "Made the authenticated student app usable on phones and iPad" on an Oracle
     * ERP req and a JPMC treasury req. wal-durable, wal-chat-outage,
     * wal-inbox-nudges, wal-advisor-containment and nm-statutory were selected
     * too. The note on wal-mobile claimed families "is what keeps it off every
     * render". It was not.
     *
     * WHY THE SELECTOR CANNOT BE THE FIX. selectBullets chooses the FAMILY and
     * the bullet ids in one call, so at prompt-build time there is no family to
     * filter by (the filter at the prompt builder only fires when a caller forced
     * one). The renderer knows the family for certain. This is the right place.
     *
     * An EMPTY families list still means available everywhere - that idiom is
     * load-bearing and documented on several bullets - so only a NON-EMPTY list
     * that excludes this family is filtered out.
     */
    if (family)
      available = available.filter(
        (b) => !b.families?.length || b.families.includes(family),
      );
    if (excluded.size) available = available.filter((b) => !excluded.has(b.id));
    const chosen = available
      .filter((b) => gatePasses(b, jobLower, { allowWhenNoJob: allowGatedWithoutJob }))
      .filter((b) => order.has(b.id))
      .sort((a, b) => order.get(a.id) - order.get(b.id))
      .slice(0, cap);
    if (!fallbackToFamily) return chosen;

    if (chosen.length >= cap) return chosen;
    const taken = new Set(chosen.map((b) => b.id));
    const ranked = available
      .filter(
        (b) =>
          !taken.has(b.id) &&
          (b.families || []).includes(family) &&
          gatePasses(b, jobLower, { allowWhenNoJob: allowGatedWithoutJob }),
      )
      .map((b) => ({ b, r: bulletRelevance(b, jobLower) }))
      .sort((x, y) => y.r - x.r);

    // Top up to the cap with bullets that match the posting, but only down to
    // FLOOR with ones that do not. The selector's own instructions say
    // "selecting fewer than the target is better than padding with a weak
    // bullet", and the top-up was overriding that: on the Amazon MSK and OpenAI
    // FDE postings it reached six by adding e-way-bill tax filing and ERP
    // accounting, both scoring zero against the posting. A role still never
    // renders thin — four is the floor the page was tuned around — but the
    // fifth and sixth lines now have to earn their place.
    // A role's own min_bullets raises the floor; nothing, a review included,
    // takes it below that.
    const FLOOR = Math.max(4, minBullets || 0);
    const relevant = ranked.filter((x) => x.r > 0).map((x) => x.b);
    const filler = ranked.filter((x) => x.r === 0).map((x) => x.b);
    const withRelevant = [...chosen, ...relevant].slice(0, cap);
    if (withRelevant.length >= Math.min(FLOOR, cap)) return withRelevant;
    return [...withRelevant, ...filler].slice(0, Math.min(FLOOR, cap));
  };

  /**
   * Put the role's scope bullet first, inside the cap it already has.
   *
   * If the selector already chose it, it moves to the front and nothing is
   * displaced. If it did not, it takes position one and the weakest-ranked
   * chosen bullet — the last one — makes room, so the role's bullet count and
   * the page budget are unchanged.
   */
  const scopeFirst = (exp, chosen) => {
    /**
     * THE PIN CAN BE PER-FAMILY, because a subject line that helps on one kind
     * of posting is dead weight on another.
     *
     *   scope_bullet: nm-erp-ownership      -> pinned for every family
     *   scope_bullet: { swe: nm-erp-ownership }  -> pinned for swe, no pin for ai
     *   scope_bullet: { default: x, ai: y } -> y for ai, x for everything else
     *
     * A bare string still means "all families", so nothing that was configured
     * before this change behaves differently.
     *
     * WHY, measured rather than assumed. On 2026-11-17 the recruiter review was
     * run over the queue and flagged nm-erp-ownership as a weak line on TWO of
     * three postings, both AI reqs: "Leads a block with ERP/accounting work that
     * has nothing to do with GenAI, agents, or LLMs, burning attention right
     * where the recruiter is scanning" (barclays Gen AI Engineer), and "First
     * bullet of a block spent on non-AI ERP work; off-topic for a Gen AI SDE
     * role and competes with the LangGraph/RAG content for attention" (Amazon
     * SDE Gen AI). On the third, an Oracle ERP req, the SAME bullet is the most
     * relevant line on the page and the reviewer complained the AI projects were
     * crowding it out.
     *
     * So the bullet is not the problem and neither is the pin. Pinning it
     * UNCONDITIONALLY was. Before this, the only lever was the exclusion below,
     * which needs a reviewer to have already objected on that specific posting -
     * the page was wrong by default on every AI req and only right if something
     * caught it afterwards.
     */
    const sb = exp.scope_bullet;
    const id =
      typeof sb === "string"
        ? sb
        : sb && typeof sb === "object"
          ? (family && sb[family]) || sb.default || null
          : null;
    if (!id) return chosen;
    /**
     * THE PIN OUTRANKS AN EXCLUSION. Reverted 2026-11-17, same day it changed.
     *
     * THIS LINE USED TO READ `if (excluded.has(id)) return chosen;` and the
     * reasoning for it was: the pin bypassed the `excluded` filter, so a flagged
     * scope bullet stayed in position one while the caller was told
     * `revised: true` - the loop lied about what it had done, and two tests had
     * been red on it since d70a84f (2026-11-10).
     *
     * The bug was real. The lever was wrong. Letting an exclusion drop the pin
     * sacrificed the PAGE to make the bookkeeping honest, and the page lost
     * badly: on the 2026-11-17 regen the reviewer excluded wal-scope on three of
     * six postings - accenture, visa and JPMC - and each of those roles then
     * opened on a bare result with no subject. That is precisely the failure the
     * pin was created to prevent, and the bank says so in wal-scope's own note:
     * "without it the role opens on 'fixed a critical bug at canonicalization
     * step' and a reader meets a bug in a system nobody has introduced."
     *
     * Harsh caught it by reading three resumes on the dashboard: "this bullet
     * should be pinned 1st, but this did not come in these".
     *
     * BOTH PROBLEMS ARE FIXED, in two places. The pin is unconditional again
     * here, and resume-graph.js's join() now refuses to put a role's scope
     * bullet into avoidIds at all - so the revision loop never believes it
     * removed something it cannot remove. Nothing lies and nothing is dropped.
     *
     * A reviewer judging the scope line off-topic is still useful information;
     * it just is not an actionable instruction, because there is nothing to put
     * in its place. The answer to "this role's subject does not fit the posting"
     * is a different bullet in the bank, not a role with no subject.
     */
    const scope = (exp.bullets || []).find((b) => b.id === id);
    if (!scope) return chosen;
    const rest = chosen.filter((b) => b.id !== id);
    const had = rest.length !== chosen.length;
    return [scope, ...(had ? rest : rest.slice(0, Math.max(0, chosen.length - 1)))];
  };

  const experience = (bank.experience || []).map((exp, i) => ({
    company: exp.company,
    role: exp.role,
    location: exp.location,
    locationNote: exp.location_note || null,
    dates: exp.dates,
    // maxPerEmployer is a CEILING over the per-role caps, not an alternative to
    // them. An explicit caller value was previously ignored whenever
    // perRoleCaps had an entry for that index, which is surprising and was
    // caught by the render test rather than by review.
    /**
     * A PINNED SCOPE BULLET, when the role names one.
     *
     * A role section is a list of results, and results need a subject. Read
     * Vantion's five bullets in selection order and the first one is "fixed a
     * critical bug at canonicalization step in the matching engine" — a reader
     * meets a bug in a system nobody has introduced. Neuromonk does not have
     * that problem, because its first line happens to say what he owned and how
     * big it was, and every line after it is about that thing.
     *
     * `scope_bullet` makes that deliberate rather than lucky: the named id is
     * always first and always present, and the selector tailors the REST. It
     * costs one of the role's slots, which is the real price — a five-bullet
     * role gives the model four to match the posting with instead of five. Worth
     * it, because scope is relevant to every posting and a tailored bullet is
     * relevant to one.
     *
     * Not droppable by accident: renderPdf trims TRAILING bullets, so position
     * one is safe by construction rather than by a special case.
     *
     * The id must be a bullet of this role. A typo or a moved id is ignored
     * rather than silently rendering someone else's line.
     */
    bullets: scopeFirst(
      exp,
      pickFor(
      exp.id,
      exp.bullets || [],
      // The bank's max_bullets is the role's weight on the page; perRoleCaps
      // remains for callers and tests that set shape explicitly.
      Math.min(exp.max_bullets ?? perRoleCaps[i] ?? maxPerEmployer, maxPerEmployer),
      /**
       * min_bullets can be PER-FAMILY, the same shape scope_bullet takes:
       *
       *   min_bullets: 5                -> every family
       *   min_bullets: { swe: 5, ai: 4 } -> 5 on swe, 4 on ai
       *
       * Harsh, 2026-11-17, on Neuromonk: "no keep neuromonk to 5, given it was
       * my longest JOB, or we can do that conditional, if job is AI leaning then
       * min 4, if job is backend swe sde leaning which needs nm then 5".
       *
       * Which is the right shape for the reason he gives. Neuromonk is the role
       * an SDE or backend req is actually buying, so it keeps five lines there.
       * On an AI req it is supporting evidence and four is enough - and after the
       * 2026-11-17 merges the role has only six live bullets, so a floor of five
       * leaves one line of slack and any two exclusions breaks it.
       */
      typeof exp.min_bullets === "object" && exp.min_bullets
        ? ((family && exp.min_bullets[family]) ?? exp.min_bullets.default ?? 0)
        : exp.min_bullets,
    ),
    ).map((b) => idx.get(b.id).text),
  }));

  const projects = (bank.projects || [])
    .map((prj) => ({
      name: prj.name,
      stack: prj.stack,
      // What the project IS, which the page never said. An employer row carries
      // it ("Vantion (AI college counseling platform)") and a project row did
      // not, so the header gave the reader the stack and the bullets opened mid
      // story: "Found 428 matches an exact join was dropping" without ever
      // saying that measuring dropped matches is the whole point of the tool.
      //
      // `context` was authored on kafka-neo4j and read by nothing — it reached
      // neither tailor nor the template, so "course project (graded)" has never
      // appeared on a page. Both travel now.
      what: prj.what,
      context: prj.context,
      /**
       * PROJECTS TAKE A scope_bullet TOO, as of 2026-11-18.
       *
       * They did not before. scopeFirst was called in exactly one place, the
       * experience mapping, so a scope_bullet written on a project was accepted
       * by the YAML and silently ignored - I told Harsh it already worked here
       * and it did not.
       *
       * The need is the same one it solves for roles: a project's bullets are a
       * list of findings and findings need a subject. prj-shadowjoin-recovery
       * opens "Recovered 428 matches an exact join was dropping between S&P 500
       * and NYSE/Nasdaq listings" - a reader meets a number before learning the
       * tool measures dropped matches for a living. The project header carries
       * the name and stack, and `what` carries the one-line description, so the
       * pressure is lower than on a role, which is why no project sets one yet.
       *
       * Same shape as a role's: a bare id pins for every family, or a map keyed
       * by family. The same trap applies - a map with a missing key means NO pin
       * for that family, which is how Neuromonk lost its subject line earlier
       * this week.
       */
      bullets: scopeFirst(
        prj,
        pickFor(prj.id, prj.bullets || [], Math.min(prj.max_bullets ?? 2, maxPerProject)),
      ).map((b) => idx.get(b.id).text),
    }))
    // A project with fewer than the bank's minimum bullets reads as filler.
    .filter((p) => p.bullets.length >= (bank.render?.min_project_bullets ?? 1));

  /**
   * Rank projects by fit to THIS posting, then cap.
   *
   * This sorted by bullet count and called it "the projects the model ranked
   * highest". It was neither. pickFor tops every project up to maxPerProject, so
   * all of them end with an identical count, the comparator returns 0 for every
   * pair, and slice() silently keeps whichever two happen to come first in the
   * bank. Bank order is authoring order — nothing to do with the job.
   *
   * The cost was not theoretical: the most recent and most relevant project in
   * this bank sits third and therefore appeared on no resume at all, across every
   * application sent. A ranking function that cannot distinguish its inputs is
   * worse than no ranking, because it looks deliberate.
   *
   * Rank on the model's own ordering first — an id it placed early is an explicit
   * judgement that this project matters here — then on relevance to the posting,
   * and only then on length.
   */
  const projectScore = (prj) => {
    let earliest = Infinity;
    for (const b of prj.bullets || [])
      if (order.has(b.id)) earliest = Math.min(earliest, order.get(b.id));
    const relevance = (prj.bullets || []).reduce(
      (m, b) => Math.max(m, bulletRelevance(b, jobLower)),
      0,
    );
    return { earliest, relevance };
  };
  const byId = new Map((bank.projects || []).map((p) => [p.name, p]));
  const rankedAll = projects
    .map((p) => ({ p, s: projectScore(byId.get(p.name) || {}) }))
    .sort(
      (a, b) =>
        a.s.earliest - b.s.earliest ||
        b.s.relevance - a.s.relevance ||
        b.p.bullets.length - a.p.bullets.length,
    )
    .map((x) => x.p);
  // The shown projects, plus the next-best held back for renderPdf, which adds
  // them only when the page has room (bank render.fill_projects). Blank space
  // at the foot of a one-page resume is a project that could have been there.
  const showProjects = bank.render?.max_projects ?? maxProjects;
  const ranked = rankedAll.slice(0, showProjects);
  const spareProjects = rankedAll.slice(showProjects, Math.max(showProjects, bank.render?.fill_projects ?? showProjects));

  // Skills: show only what the posting gives a reason to show. A crowded block
  // reads as a list of everything ever touched rather than a specialism, and an
  // unrelated category is worse than a missing one — it invites the reader to
  // discount the rest.
  // Some skill categories are only worth SAYING when the employer asked.
  //
  // "AI Tooling: Claude Code, GitHub Copilot" was gated at the bullet level and
  // nowhere else, so it rendered as a skills line on 51 resumes — 27 of them to
  // employers whose posting never mentioned AI tooling, and eight to rival labs.
  // Three went to OpenAI naming a competitor's product as a skill. A gate that
  // covers bullets and not the skills block is not a gate.
  //
  // "ai-driven development" was added 2026-11-05. Smart Immigrant's posting
  // opens "You must be a pro at AI-driven development" — its single hard
  // requirement — and the gate did not fire, because the list named the TOOLS
  // (claude, copilot, cursor) and the phrase "ai-assisted", but not the way an
  // employer describes the PRACTICE. The resume went out with no AI row at all.
  // That is the gate failing in the other direction from the incident above:
  // the employer did ask, and the row was hidden anyway.
  //
  // Scoped to development words on purpose. "AI-driven" alone is how half the
  // market describes its product ("our AI-driven matching engine"), and that is
  // a posting about the product, not about how the team writes code. Measured
  // over the 14,799 postings with a body: 22 already matched the old gate, and
  // 21 newly match — ordinary employers, no rival labs, two of them already
  // submitted and therefore untouched.
  const GATED_CATEGORIES = {
    "AI Tooling": /\bclaude\b|copilot|cursor|codeium|windsurf|ai[- ]assisted|ai[- ]driven (dev|engineering|coding)|ai (coding|dev(eloper)?) tool|coding assistant|\bllm\b tooling/i,
    /**
     * Added 2026-11-17 with the two conditional skills rows.
     *
     * REST and GraphQL used to live in Frameworks and rendered on every resume.
     * Harsh asked for them "on conditional basis if job req adds them, these are
     * simply communication API protocols", and the measured reason is the count:
     * a swe resume carried 43 skill tokens against a target of about 20, so the
     * default has to shrink and the posting has to earn the rest.
     *
     * \brest\b, not /rest/ - otherwise "interested", "restaurant" and
     * "restructure" all match. Same for \brpc\b.
     */
    APIs: /\brest(ful)?\b|graphql|\bgrpc\b|protobuf|protocol buffers|\brpc\b|openapi|swagger/i,
    /**
     * NOT gated on "agile" or "scrum". Almost every posting says one of them, so
     * gating on either would pull Terraform and microservices onto resumes that
     * asked for neither - and an "Agile/SDLC" line was already cut from this bank
     * once because "every resume claims them and a reviewer reads past them"
     * (resume/bullets.yaml, above the skills block). Agile is a passenger on this
     * row, never the reason it renders.
     */
    "Architecture & IaC":
      /microservice|terraform|opentofu|open tofu|\biac\b|infrastructure as code|service mesh|\bhelm\b|cloudformation|\bcdk\b/i,
  };
  const allSkills = Object.fromEntries(
    Object.entries((bank.skills || {})[family] || {}).filter(([k]) => {
      const gate = GATED_CATEGORIES[k];
      if (!gate) return true;
      // No job text means no evidence the employer asked — same rule the bullet
      // gate uses, and for the same reason.
      return jobLower ? gate.test(jobLower) : false;
    }),
  );
  /**
   * A category the POSTING names is never dropped.
   *
   * VolkScience asks for "Familiarity with cloud platforms (AWS, GCP, or Azure)"
   * and the scorer's own reasons listed AWS as a match. The selector then picked
   * four categories and Cloud & DevOps was not among them, so the resume went out
   * with no AWS, no Docker and no Kubernetes on it — hiding the exact thing the
   * employer asked for, from a bank that has it.
   *
   * Narrowing is still right: a crowded skills block reads as a list of
   * everything ever touched. But "show only what the posting gives a reason to
   * show" has to run in BOTH directions, and it was only ever running in one.
   *
   * Generic tokens are excluded from the test — every posting says git, SQL and
   * REST, and matching on those would un-narrow every resume.
   */
  /**
   * SHARED WITH src/skills.js AS OF 2026-11-17, and much shorter than it was.
   *
   * This list used to hold git, linux, ci/cd, sql, rest, agile and the rest,
   * because at row level one generic word dragged a whole category onto the page
   * - "every posting says REST" really would have un-narrowed every resume.
   *
   * Token-level composition removed that risk: restoring a row now costs only
   * the tokens that earned it, not the whole row. Leaving the long list in place
   * actively HID rows the posting named, and it was measured doing so. On the
   * Amazon Connect Gen AI req the selector did not pick the APIs category, the
   * posting names REST, and askedFor could not restore it because "rest" was in
   * here - ATS coverage went from 2/2 to 1/2 on that job while REST sat in the
   * bank. Same bug class as the one in skills.js, in the other half of the
   * pipeline.
   */
  const GENERIC_SKILL_TOKENS = GENERIC;
  /**
   * The askedFor test runs across EVERY family, not just the chosen one.
   *
   * It only ever looked inside `allSkills`, which is one family. So a category
   * the posting named but the chosen family does not carry could not come back,
   * because the test could not see it. Measured 2026-11-13 over the ten queued
   * applications that had not been sent: three were missing a token the posting
   * named and the bank already holds — Pura and Abnormal Security both wanted
   * RAG, which lives only in the ai family's "AI / LLM" row, and both resumes
   * were swe-family and therefore had no AI row at all.
   *
   * This is the same cross-family resolution `picked` already does for a
   * category the SELECTOR names, applied to a category the POSTING names. The
   * chosen family wins a name clash, so a resume keeps its own family's wording
   * of "Frameworks" or "Data" and only gains a row that family does not have.
   *
   * It does NOT merge tokens into an existing row. A row the bank did not write
   * is a claim nobody approved, and the whole point of this file is that the
   * page says only what the bank says. A token that exists only inside another
   * family's same-named row therefore still will not render — that case is a
   * bank edit and it needs his word, exactly as adding REST to the ai row did.
   */
  const crossSkills = { ...allSkills };
  for (const [fam, rows] of Object.entries(bank.skills || {})) {
    if (fam === family) continue;
    for (const [k, v] of Object.entries(rows || {})) {
      if (k in crossSkills) continue;
      const gate = GATED_CATEGORIES[k];
      if (gate && !(jobLower ? gate.test(jobLower) : false)) continue;
      crossSkills[k] = v;
    }
  }
  /**
   * A category the posting named, matched the way skills.js matches.
   *
   * It used to lowercase, split on [,/()] and substring-test. Three problems,
   * all measured on 2026-11-17:
   *   - substring: the visa posting contains "interest" and no REST requirement.
   *   - no aliases: the barclays Gen AI req says "agentic" and "vector" and
   *     never says RAG, MCP or multi-agent, so the AI / LLM row could not be
   *     restored onto a resume by the words the posting actually used.
   *   - splitting on "/" broke "ECS/Fargate" and "BM25/vector" into fragments.
   * namesSkill handles all three, with word boundaries and the alias map.
   */
  const askedFor = !jobLower
    ? []
    : Object.entries(crossSkills)
        .filter(([, v]) =>
          parseRowNames(v).some(
            (t) => !GENERIC_SKILL_TOKENS.has(t.toLowerCase()) && namesSkill(jobLower, t),
          ),
        )
        .map(([k]) => k);

  let skills = allSkills;
  if (skillCategories?.length) {
    // The selector is shown every family's category names, so it copies real
    // ones instead of inventing "Backend & APIs". But it picks a family and its
    // categories in one shot and cannot know which names that family carries,
    // and matching only inside the chosen family dropped the rest without a
    // word. An ai resume asking for "AI / Agentic" and "Testing & Monitoring"
    // rendered two lines, Languages and AI / LLM, with Cloud, Frameworks and
    // Data gone. 96 of 271 sent applications went out like that.
    //
    // Resolve each name in the chosen family, then to a same-family
    // equivalent, then from whichever family defines it. The gate applies
    // wherever a category comes from.
    const ALIASES = {
      "AI / Agentic": ["AI Engineering", "AI / LLM"],
      "AI Engineering": ["AI / Agentic", "AI / LLM"],
      "AI / LLM": ["AI Engineering", "AI / Agentic"],
      "Testing & Monitoring": ["Security & Reliability"],
      "Security & Reliability": ["Testing & Monitoring"],
    };
    const gateOk = (name) => {
      const gate = GATED_CATEGORIES[name];
      return !gate || (jobLower ? gate.test(jobLower) : false);
    };
    const famSkills = (bank.skills || {})[family] || {};
    const exact = (obj, name) =>
      Object.keys(obj || {}).find((k) => k.toLowerCase() === String(name).toLowerCase().trim());
    const picked = {};
    for (const raw of skillCategories) {
      let key = exact(famSkills, raw);
      let value = key ? famSkills[key] : undefined;
      for (const alt of key ? [] : ALIASES[raw] || []) {
        const k = exact(famSkills, alt);
        if (k) { key = k; value = famSkills[k]; break; }
      }
      for (const other of key ? [] : Object.values(bank.skills || {})) {
        const k = exact(other, raw);
        if (k) { key = k; value = other[k]; break; }
      }
      if (!key) {
        // Last resort, the old behaviour: a near-miss spelling in this family.
        const w = String(raw).toLowerCase().trim();
        const k = Object.keys(famSkills).find((x) => x.toLowerCase().includes(w) || w.includes(x.toLowerCase()));
        if (k) { key = k; value = famSkills[k]; }
      }
      if (key && value && !(key in picked) && gateOk(key)) picked[key] = value;
    }
    // A floor, not a fallback to everything: a thin skills block reads as a thin
    // skill set, and the whole family reads as everything ever touched.
    // allSkills is already gate-filtered, so the top-up respects the gate.
    //
    // The floor was three, and three is what the SonarSource resume shipped:
    // AI / LLM, Languages and Frameworks, with Cloud & DevOps and Data sitting
    // in the bank unused. Nothing was dropped and askedFor had nothing to pull
    // back, because that posting names almost no tools by name — narrowing has
    // nothing to bite on, so the selector's count goes through unchallenged and
    // the floor is the only guard. Three lines under a TECHNICAL SKILLS heading
    // reads as the whole skill set. Four is the floor; more only when the
    // selector or the posting asks for more.
    if (Object.keys(picked).length < 4) {
      for (const [k, v] of Object.entries(allSkills)) {
        if (Object.keys(picked).length >= 4) break;
        if (!(k in picked)) picked[k] = v;
      }
    }
    // Whatever the selector chose, a category the posting named comes back in.
    // APPENDED, not merged in bank order: the selector's order is the resume's
    // order and three tests pin it, and sorting by the bank also silently
    // dropped the cross-family categories that are not in this family's list.
    for (const k of askedFor) if (!(k in picked) && k in crossSkills) picked[k] = crossSkills[k];
    if (Object.keys(picked).length) skills = picked;
  }

  /**
   * TOKEN-LEVEL COMPOSITION, added 2026-11-17 at Harsh's instruction: "based on
   * job desc we make 4-5 lines / rows of skills section ... even these are based
   * on JD to hit keywords to max", with a target of about 20 tokens and a
   * non-negotiable core that always renders.
   *
   * It runs AFTER everything above rather than replacing it. The category-level
   * machinery - the selector's own picks, the askedFor restore, the gates, the
   * cross-family resolution - is load-bearing and pinned by tests, so this takes
   * whatever categories survived and selects WITHIN them. Measured before it
   * ran: 43 tokens on a swe resume and 42 on an ai one, because the fat is
   * inside the rows (Cloud & DevOps alone is 13).
   *
   * src/skills.js holds the rules and the reasoning. The short version: core
   * always renders, anything the posting names renders, a row carrying either is
   * never dropped, and the rest fills to a floor so the block never reads thin.
   */
  if (skills && Object.keys(skills).length) {
    const composed = composeSkills({
      famRows: skills,
      jobLower: jobLower || "",
      core: bank.skills_core || [],
      family,
      budget: Number(process.env.SKILLS_BUDGET || 20),
      floor: Number(process.env.SKILLS_FLOOR || 16),
      // Four, matching the category floor applied above it. Without this,
      // composition could drop a row the floor had just added.
      minRows: Number(process.env.SKILLS_MIN_ROWS || 4),
      maxRows: Number(process.env.SKILLS_MAX_ROWS || 5),
    });
    if (Object.keys(composed.rows).length) skills = composed.rows;
  }

  return {
    profile: bank.profile,
    // No summary. It is the one place a resume states its own theme ("engineer
    // who ships fast systems"), the pattern StoryScope found most reliably in
    // generated text (narrator states the theme: 77% AI, 52% human). It was on
    // every one of 271 sent resumes, so it could not be tested against the
    // rejections, and the candidate cut it from both referral resumes by hand.
    // The text stays in the bank; summaries are just no longer rendered.
    education: bank.education,
    skills,
    experience,
    projects: ranked,
    spareProjects,
    minProjectBullets: bank.render?.min_project_bullets ?? null,
    family,
  };
}

/**
 * The fabrication check. Every rendered string must appear verbatim in the bank.
 * This is belt-and-braces — rendering already only emits bank text — but it is
 * the assertion that would catch a future refactor quietly introducing
 * model-authored prose.
 */
export function verifyNoFabrication(rendered, bank) {
  const approved = new Set();
  for (const s of Object.values(bank.summaries || {}))
    approved.add(String(s).trim());
  for (const exp of bank.experience || [])
    for (const b of exp.bullets || []) approved.add(b.text.trim());
  for (const prj of bank.projects || [])
    for (const b of prj.bullets || []) approved.add(b.text.trim());

  const violations = [];
  if (rendered.summary && !approved.has(String(rendered.summary).trim())) {
    violations.push({
      field: "summary",
      text: String(rendered.summary).slice(0, 80),
    });
  }
  for (const exp of rendered.experience || []) {
    for (const t of exp.bullets) {
      if (!approved.has(String(t).trim()))
        violations.push({
          field: `experience:${exp.company}`,
          text: t.slice(0, 80),
        });
    }
  }
  // Spare projects are checked too: renderPdf may put them on the page.
  for (const prj of [...(rendered.projects || []), ...(rendered.spareProjects || [])]) {
    for (const t of prj.bullets) {
      if (!approved.has(String(t).trim()))
        violations.push({ field: `project:${prj.name}`, text: t.slice(0, 80) });
    }
  }
  /**
   * EVERY VISIBLE FIELD, not just the bullets.
   *
   * This checked the summary and the bullet text and nothing else, which is
   * narrower than the guarantee the project bullet makes ("nothing outside the
   * bank reaches an application") and narrower than the gate this file already
   * argues for 200 lines up: "AI Tooling: Claude Code, GitHub Copilot" was
   * gated at the bullet level and nowhere else and rendered as a skills line on
   * 51 resumes, 27 of them to employers who never asked and three to OpenAI.
   * The conclusion recorded there — a gate that covers bullets and not the
   * skills block is not a gate — applies equally to titles, dates, employers,
   * education and project headers, none of which were checked at all.
   *
   * Scalar fields are allowlisted against EVERY string in the bank rather than
   * against their own field, which is deliberate: the failure that matters is a
   * string reaching the page that the bank never approved anywhere. Matching
   * per-field would also reject legitimate reuse (a location that is both a
   * profile field and a role field) and buy nothing.
   */
  const anyApproved = new Set();
  (function walk(v) {
    if (typeof v === "string") {
      const t = v.trim();
      if (t) anyApproved.add(t);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  })(bank);
  // Category NAMES are YAML keys, not values, so the value walk above never
  // reaches them. "Languages" and "Cloud & DevOps" are as much approved content
  // as the rows they label, and the renderer prints them.
  for (const fam of Object.values(bank.skills || {}))
    for (const cat of Object.keys(fam || {})) anyApproved.add(String(cat).trim());

  const field = (name, val) => {
    if (val == null || val === "") return;
    const t = String(val).trim();
    if (!t || anyApproved.has(t)) return;
    violations.push({ field: name, text: t.slice(0, 80) });
  };

  for (const [k, v] of Object.entries(rendered.profile || {}))
    if (k !== "work_auth") field(`profile:${k}`, v);

  for (const [i, e] of (rendered.education || []).entries())
    for (const k of ["school", "degree", "detail", "location", "dates"])
      field(`education[${i}]:${k}`, e?.[k]);

  for (const e of rendered.experience || [])
    for (const k of ["company", "role", "location", "locationNote", "dates"])
      field(`experience:${e?.company}:${k}`, e?.[k]);

  for (const prj of [...(rendered.projects || []), ...(rendered.spareProjects || [])])
    for (const k of ["name", "stack", "what", "description"])
      field(`project:${prj?.name}:${k}`, prj?.[k]);

  /**
   * SKILLS ARE CHECKED PER TOKEN, not as a byte-identical row.
   *
   * Changed 2026-11-17 with token-level composition, which Harsh approved
   * explicitly after being shown exactly what it gives up. A row composed for
   * one posting cannot match a bank row exactly, so an exact comparison would
   * fail every resume - but the guarantee that matters was never "rows are
   * verbatim", it is that NO SKILL REACHES THE PAGE THAT THE BANK DOES NOT HOLD.
   * That is what this checks, and it keeps prj-jobhunt-guardrail's claim
   * literally true.
   *
   * TOKENS MUST COME FROM THIS CATEGORY IN THE RENDERED FAMILY, not from any
   * family. The older note in this file is right that assembling a row out of
   * two families' versions would put a combination nobody approved on the page -
   * an ai resume reading "Data: PostgreSQL, Neo4j" when the ai Data row holds no
   * Neo4j. Any-family is used only when the rendered object carries no family,
   * which is the case for hand-built test fixtures.
   */
  for (const [cat, row] of Object.entries(rendered.skills || {})) {
    field(`skills:category`, cat);
    const value = Array.isArray(row) ? row.join(", ") : row;
    const fam = rendered.family;
    const famRow = fam ? (bank.skills || {})[fam]?.[cat] : undefined;
    const candidates = famRow
      ? [famRow]
      : Object.values(bank.skills || {})
          .map((f) => (f || {})[cat])
          .filter(Boolean);
    if (!candidates.length) {
      field(`skills:${cat}`, value);
      continue;
    }
    const best = candidates
      .map((c) => rowIsApproved(value, c))
      .sort((a, b) => a.unapproved.length - b.unapproved.length)[0];
    if (!best.ok)
      violations.push({
        field: `skills:${cat}`,
        text: best.unapproved.join(", ").slice(0, 80),
      });
  }

  return { ok: violations.length === 0, violations };
}

/**
 * Cache key for a selection: the job text plus the bank content.
 *
 * Re-rendering the approved queue re-tailors every job, which means an LLM call
 * per job per run even when neither the posting nor the bullet bank has changed.
 * Four runs over a twelve-job queue is forty-eight calls to do twelve jobs' work.
 * A selection is a pure function of (posting, bank, prompt, MODEL), so it is safe
 * to reuse only when all four are identical. The SYSTEM prompt is in the hash so
 * editing the prompt invalidates every entry.
 *
 * The model belongs in the key and its absence was a real bug: a selection made
 * by qwen2.5:7b returning four ids is not interchangeable with one from Sonnet
 * returning twenty-two. Without the model in the key, switching providers would
 * have silently reused every 7B selection and made zero calls to the model that
 * was just paid for — the upgrade would have appeared to work and changed
 * nothing.
 */
// Bump when the user-message template changes. SYSTEM is hashed below, but the
// per-job template is assembled inline and is not — so a change to it would
// otherwise reuse selections made under the old wording, which is what happened
// when the rationale cap was added and every job came back "cached".
// 5: the catalogue now labels employers vs projects and lists the skill
// category names, and the closing instruction asks for skillCategories. A
// selection cached under the old prompt was produced without any of that, so
// reusing it would keep serving resumes with an empty projects section and a
// crowded skills block long after the fix.
const PROMPT_VERSION = 8;

export function selectionKey(job, bank, { provider, model } = {}) {
  const h = createHash("sha256");
  h.update(String(PROMPT_VERSION));
  h.update(String(job.title || ""));
  h.update(String(job.description || ""));
  h.update(SYSTEM);
  h.update(JSON.stringify(bank));
  h.update(String(provider ?? process.env.LLM_PROVIDER ?? ""));
  h.update(String(model ?? process.env.LLM_MODEL ?? ""));
  return h.digest("hex").slice(0, 32);
}

export async function tailorForJob(job, bank, opts = {}) {
  // A caller may hand us a previously computed selection for this exact
  // (posting, bank, prompt) triple. Reusing it skips the model entirely.
  const selection = opts.cachedSelection || (await selectBullets(job, bank, opts));
  // A revision's exclusions travel with the selection, so re-rendering a cached
  // selection later cannot top the removed lines back in.
  if (opts.avoidIds?.length) selection.avoidIds = opts.avoidIds;

  /**
   * Fall back to the SCREEN's family before falling back to swe.
   *
   * renderResume resolves an absent family as `summaries?.[family] || summaries.swe`,
   * so a job with no family silently became a software-engineering resume. That is
   * not hypothetical: twelve applications went out unscored — approved straight from
   * the queue, so llmScore never existed — and four of them were AI roles that the
   * deterministic title classifier had already labelled `ai`. Cengage AI/ML Engineer,
   * Altera AI Engineer, Leidos AI Engineer and Allstate Applied ML Engineer all
   * received the generic variant while the right answer sat unread on the same
   * document.
   *
   * classifyRoleFamily is free, deterministic and ran at ingest. Preferring the
   * model's judgement when it exists and the screen's when it does not costs nothing
   * and is right far more often than a hardcoded default.
   */
  if (!selection.family && job.screen?.roleFamily) {
    selection.family = job.screen.roleFamily;
    selection.familySource = "screen";
  }
  // Pass the posting through so top-up ranks by relevance rather than bank order.
  // Without this the render options decide three quarters of the resume with no
  // knowledge of the job it is for.
  // The selector's skill categories have to be handed over explicitly. They
  // never were: every sent resume printed the family's full 6-7 skill lines,
  // "CS Fundamentals" included, whatever the selector chose.
  const rendered = renderResume(bank, selection, {
    jobText: [job.title, job.description].filter(Boolean).join("\n"),
    skillCategories: selection.skillCategories,
    exclude: selection.avoidIds,
    ...opts.render,
  });
  /**
   * THE SKILLS CURATOR, an optional model pass over an already-correct block.
   *
   * Runs BEFORE verifyNoFabrication on purpose, so the check below validates
   * what the curator produced rather than what the composer did. That makes the
   * curator subject to the same per-token guard as everything else, which is the
   * second of two independent guards - src/skills-curator.js filters its output
   * against an explicit allowed list first.
   *
   * It only ever runs with job text: with nothing to curate against it would be
   * a model call deciding layout by taste. On any failure it returns null and
   * the deterministic block stands, because a curator must never cost a resume.
   *
   * SKILLS_CURATOR=false disables it. The measured cost is the review stage's
   * rate, about $0.0004 a resume (logs/tokens.jsonl, 2026-11-17).
   */
  /**
   * A STORED CURATION IS REUSED RATHER THAN RE-PAID FOR, and more importantly
   * rather than RE-ROLLED.
   *
   * The curator is a model call, so it is not deterministic: the same posting
   * and the same bank produced "Security & Reliability" first on one run and
   * "Cloud & DevOps" first on the next. Without this, re-rendering a resume
   * Harsh had already reviewed could silently reshuffle its skills block - the
   * page he approved and the page that goes out would differ for no reason he
   * could see. Callers pass back what they stored (regen-queue-resumes.mjs does)
   * and the block is stable until the bank or the posting changes, which is
   * exactly when selectionKey invalidates it anyway.
   */
  const cachedSkills = opts.cachedSkills;
  if (cachedSkills && Object.keys(cachedSkills).length) {
    rendered.skills = cachedSkills;
  }
  const curatorOn =
    !cachedSkills &&
    process.env.SKILLS_CURATOR !== "false" &&
    Boolean(job?.description) &&
    opts.curate !== false;
  let curation = null;
  if (curatorOn && rendered.skills && Object.keys(rendered.skills).length) {
    curation = await curateSkills({
      job,
      composedRows: rendered.skills,
      famRows: (bank.skills || {})[rendered.family] || {},
      core: bank.skills_core || [],
      family: rendered.family,
      // Two over the composer's budget: the curator earns a little slack for
      // pairing up a lone row, but not the +65% it took unleashed.
      budget: Number(process.env.SKILLS_BUDGET || 20) + 2,
      llm: opts.curatorLlm ?? opts.llm,
    });
    if (curation?.rows) rendered.skills = curation.rows;
  }

  const check = verifyNoFabrication(rendered, bank);
  if (!check.ok) {
    throw new Error(
      `fabrication check failed: ${JSON.stringify(check.violations.slice(0, 2))}`,
    );
  }
  return { selection, rendered, check, curation };
}
