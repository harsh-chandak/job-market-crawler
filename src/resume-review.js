/**
 * A recruiter's read of the finished resume against the posting. Advisory only.
 *
 * The model cannot change the resume: every line on the page is still chosen
 * from the bank and checked byte for byte by verifyNoFabrication. This only
 * reports, and what it reports is filtered in code:
 *   - a "weak line" must be a bullet actually on the page;
 *   - a "missing keyword" is split into ones the candidate HAS (present in the
 *     bank but not on this page, worth a second look at the selection) and real
 *     gaps (not in the bank at all, never to be added).
 * The second list is the reason this is not left to the prompt: a reviewer
 * model will happily suggest adding a skill the candidate does not have.
 */

import { complete } from "./llm.js";
import { jobExcerpt, tailorForJob, indexBullets } from "./tailor.js";

export const REVIEW_SCHEMA = {
  type: "object",
  required: ["verdict", "weakLines", "missingKeywords", "note"],
  properties: {
    verdict: { type: "string", enum: ["send", "fix"] },
    weakLines: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        required: ["line", "why"],
        properties: { line: { type: "string" }, why: { type: "string" } },
      },
    },
    missingKeywords: { type: "array", maxItems: 6, items: { type: "string" } },
    note: { type: "string" },
  },
};

// Seven seconds, not thirty. The Ladders 2018 eye-tracking study measured the
// initial screen at 7.4 seconds, and that number changes what this prompt is
// simulating: a reviewer given thirty seconds reads the whole page carefully
// and reports what a thoughtful person would think, which is not the thing
// that bins resumes. The screen is a sort, not an evaluation.
//
// The study's section findings are in the prompt because they are specific and
// they are about placement rather than prose: job titles drew the most
// attention of any element, simple layouts with clear section headings
// performed best, and missing section or job headers actively turned
// recruiters off. Attention runs top-left and down the left edge, so a bullet
// in position four is read differently from the same bullet in position one.
//
// What it must NOT do is unchanged and non-negotiable: it never rewrites a
// bullet and never suggests a claim. Its only lever is which approved lines
// appear and in what order; filterReview() enforces that in code afterwards,
// because a reviewer model will cheerfully invent a skill if merely asked not
// to.
const SYSTEM = `You are a senior technical recruiter screening for ONE specific role at ONE specific company. You return JSON only.

You get 7 seconds with this page. That is a sort, not an evaluation: you are deciding keep or bin, not whether this person is good. Read the way a screen actually goes — top-left first, then down the left edge, titles and section headings before prose. Most bullets below the first two in a block will not be read at all.

Judge it as the recruiter for THIS company and THIS title. The bar is whether this page survives your pile today, not whether the work is impressive in general.

- verdict: "send" if it survives the 7 seconds, "fix" if something on the page works against it in that window.
- weakLines: up to 3 bullets that cost the page in a 7-second read — off-topic for this posting, filler, or burning one of the first two positions in a block on something this role does not care about. Copy the bullet text exactly as it appears.
- missingKeywords: up to 6 skills, tools or domains the posting asks for that this page does not show. Short terms, as the posting words them.
- note: one plain sentence you would actually say to a hiring manager about this resume.

Do not rewrite bullets. Do not suggest new claims. You are judging selection and placement of lines that already exist.`;

/**
 * The page as a reviewer sees it.
 *
 * THIS USED TO OMIT THE ENTIRE HEADER, and the omission fought the prompt. Until
 * 2026-11-17 it sent skills rows, experience BULLETS, and project names - no
 * candidate name, no job titles, no employers, no dates, no section headings and
 * no education. The SYSTEM prompt below tells the model that "job titles drew the
 * most attention of any element", that "missing section or job headers actively
 * turned recruiters off", and to read "titles and section headings before prose".
 * So it was instructed to weigh headers and then handed a page with none.
 *
 * It said so, in the end. On the 2026-11-17 queue run the JPMC review opened
 * "No visible name, title, employer, or dates at the top of this page", and the
 * other five could not attribute a bullet to an employer at all - several called
 * the Neuromonk ERP lines off-topic without being able to see they came from a
 * 2023-24 role. Five of six postings came back "fix", and this is a large part
 * of why.
 *
 * It also distorted splitKeywords, which treats anything in this text as
 * "already on the page": two postings had "CS degree" and "Bachelor's in CS"
 * reported as REAL GAPS while an M.S. Computer Science sat on the resume.
 *
 * Exported so scripts/test-resume-graph.mjs can assert what a model is handed.
 * The omission above went unnoticed for months because nothing tested it.
 *
 * WHAT IS DELIBERATELY STILL LEFT OUT: email, phone, LinkedIn, website and
 * work_auth. A 7-second screen does not need contact details to judge a page,
 * and work authorisation must never reach a model that is scoring him.
 */
export const pageText = (r) =>
  [
    r.profile?.name || "",
    r.profile?.location || "",
    "",
    "SKILLS",
    ...Object.entries(r.skills || {}).map(
      ([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`,
    ),
    "",
    "EXPERIENCE",
    ...(r.experience || []).flatMap((e) => [
      [e.company, e.role].filter(Boolean).join(" — ") +
        [e.location, e.dates].filter(Boolean).map((x) => `  ${x}`).join(""),
      ...(e.bullets || []),
      "",
    ]),
    "PROJECTS",
    ...(r.projects || []).flatMap((p) => [
      [p.name, p.stack].filter(Boolean).join(" — "),
      ...(p.bullets || []),
      "",
    ]),
    "EDUCATION",
    ...(r.education || []).map((ed) =>
      [ed.school, ed.degree, ed.detail, ed.dates].filter(Boolean).join(", "),
    ),
  ].join("\n");

const bankText = (bank) =>
  [
    ...Object.values(bank.skills || {}).flatMap((fam) =>
      Object.values(fam || {}),
    ),
    ...(bank.experience || []).flatMap((e) =>
      (e.bullets || []).map((b) => b.text),
    ),
    ...(bank.projects || []).flatMap((p) => [
      p.stack,
      ...(p.bullets || []).map((b) => b.text),
    ]),
  ].join("\n");

/**
 * Split keywords a posting wants into the two kinds that must never be
 * confused: ones the candidate HAS but this page did not show (fixable by
 * reselection, no new claim) and real GAPS (absent from the bank, never added).
 *
 * Extracted from filterReview on 2026-11-17 so the ATS audit in
 * resume-graph.js can apply the identical rule. Two copies of this split would
 * eventually disagree, and the direction it would drift is the dangerous one:
 * a keyword wrongly called "have" becomes a hint telling the selector to
 * surface a skill that is not in the bank.
 *
 * Anything already visible on the page is dropped rather than returned - for
 * the recruiter audit that means the model misread, and for the ATS audit it
 * cannot happen, since coverage() derives `missing` from the page in the first
 * place.
 */
export function splitKeywords(keywords, rendered, bank, jobText = null) {
  const page = pageText(rendered).toLowerCase();
  const all = bankText(bank).toLowerCase();
  const posting = jobText ? String(jobText).toLowerCase() : null;
  const haveNotShown = [];
  const gaps = [];
  for (const k of keywords || []) {
    const t = String(k).trim();
    if (!t) continue;
    const lk = t.toLowerCase();
    if (page.includes(lk)) continue;
    if (all.includes(lk)) {
      /**
       * A "have, not shown" MUST ACTUALLY BE ASKED FOR BY THE POSTING.
       *
       * This list is the only one that can cause a BLOCK: resume-graph.js reads
       * it as "a better page was available from approved lines", and the gate
       * withholds a resume when a revision fails to surface it. So a keyword
       * invented by the reviewer that happens to exist in the bank creates a
       * deadlock with no way out - the composer will not add a token the posting
       * never named, so the revision CANNOT surface it, and the gate blocks
       * forever.
       *
       * That is not hypothetical. On 2026-11-18 the Amazon SDE I L4 review
       * reported CI/CD as missing. The posting contains no CI/CD, no continuous
       * integration, no Jenkins, no GitHub Actions, no pipeline, no deployment.
       * CI/CD is in the bank, so it was classified fixable, and the gate
       * withheld a perfectly good resume over a keyword the employer never
       * mentioned. It was the gate's first real block and it was wrong.
       *
       * GAPS ARE DELIBERATELY NOT FILTERED THIS WAY. They are a readout and
       * never block, and the reviewer paraphrases a posting's language more
       * often than it quotes it ("distributed systems at scale" for
       * "distributed systems"), so a strict match there would hide real gaps
       * for no benefit.
       */
      if (posting && !posting.includes(lk)) continue;
      haveNotShown.push(t);
    } else gaps.push(t);
  }
  return { haveNotShown, gaps };
}

/** Deterministic filter over what the model said. */
export function filterReview(raw, rendered, bank, jobText = null) {
  const onPage = new Set([
    ...(rendered.experience || []).flatMap((e) => e.bullets || []),
    ...(rendered.projects || []).flatMap((p) => p.bullets || []),
  ]);
  const weakLines = (raw?.weakLines || []).filter((w) =>
    onPage.has(String(w.line).trim()),
  );
  const { haveNotShown, gaps } = splitKeywords(
    raw?.missingKeywords,
    rendered,
    bank,
    jobText,
  );
  return {
    verdict: raw?.verdict === "fix" ? "fix" : "send",
    weakLines,
    haveNotShown,
    gaps,
    note: String(raw?.note || "").slice(0, 240),
  };
}

export async function reviewResume(job, rendered, bank, opts = {}) {
  const user = [
    `POSTING: ${job.companyName || job.companyToken || ""} | ${job.title || ""}`,
    jobExcerpt(job.description) || "(no description)",
    ``,
    `RESUME PAGE:`,
    pageText(rendered),
  ].join("\n");
  const res = await complete({
    stage: "review",
    system: SYSTEM,
    user,
    schema: REVIEW_SCHEMA,
    maxTokens: 700,
    stubFactory: () => ({
      verdict: "send",
      weakLines: [],
      missingKeywords: [],
      note: "stub",
    }),
    ...opts.llm,
  });
  return {
    ...filterReview(res.data, rendered, bank, [job?.title, job?.description].filter(Boolean).join("\n")),
    model: res.model || null,
    at: new Date(),
  };
}

/**
 * Tailor, review, and when the review says "fix", revise once: the flagged
 * lines leave the candidate pool, the reviewer's note goes to the selector,
 * and the page is re-picked and reviewed again. One revision, never a loop,
 * and it can only move between bank lines, never write one.
 */
export async function tailorWithReview(job, bank, opts = {}) {
  const first = await tailorForJob(job, bank, opts);
  const review = await reviewResume(job, first.rendered, bank, { llm: opts.reviewLlm ?? opts.llm });
  if (review.verdict !== "fix" || !review.weakLines.length || opts.revise === false)
    return { ...first, review, revised: false };
  const byText = new Map([...indexBullets(bank)].map(([id, b]) => [b.text, id]));
  const avoidIds = [
    ...new Set([...(first.selection.avoidIds || []), ...review.weakLines.map((w) => byText.get(w.line)).filter(Boolean)]),
  ];
  const hint = [
    review.note,
    review.haveNotShown.length ? `The candidate has these and the draft did not show them: ${review.haveNotShown.join(", ")}.` : "",
    "Lines judged weak for this posting have been removed from the options.",
  ]
    .filter(Boolean)
    .join(" ");
  const second = await tailorForJob(job, bank, { ...opts, cachedSelection: null, avoidIds, hint });
  const review2 = await reviewResume(job, second.rendered, bank, { llm: opts.reviewLlm ?? opts.llm });
  return { ...second, review: review2, firstReview: review, revised: true };
}

/** Console lines for the apply scripts. */
export function formatReview(rv) {
  if (!rv) return [];
  const out = [`  review (${rv.verdict}): ${rv.note}`];
  for (const w of rv.weakLines || [])
    out.push(`    weak: "${w.line.slice(0, 80)}" (${w.why})`);
  if (rv.haveNotShown?.length)
    out.push(
      `    you have but it is not on this page: ${rv.haveNotShown.join(", ")}`,
    );
  if (rv.gaps?.length)
    out.push(`    posting asks, you do not claim: ${rv.gaps.join(", ")}`);
  return out;
}
