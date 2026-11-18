/**
 * The two-level résumé audit, as a graph rather than a retry loop.
 *
 *                      ┌── atsAudit ──────────┐
 *                      │   deterministic      │
 *   tailor v1 ─────────┤   coverage.js        ├──→ join ──→ tailor v2 ──→ finalAudit ──→ send
 *                      │                      │   suggestions                  │   gaps_only
 *                      └── reviewResume ──────┘                                └── block
 *                          LLM, 7.4s screen
 *
 * WHY A GRAPH AND NOT tailorWithReview's LOOP. That function is tailor →
 * review → if "fix", re-tailor → review again: one node re-run and hoped over,
 * with the deterministic ATS half absent from the path entirely. coverage() was
 * computed by the CALLERS, printed, and thrown away, so half of the audit the
 * résumé was supposed to pass never touched the résumé. Four differences that
 * matter:
 *
 *   1. The two audits are SIBLINGS, not stages. One is string matching over the
 *      posting's named tools and costs nothing; the other is a model call. They
 *      fan out from the same draft and run concurrently.
 *   2. The JOIN is where the engineering is. Each audit emits a different kind
 *      of signal and both must be reduced to one constraint object before the
 *      re-tailor can use either.
 *   3. v2 IS NOT ASSUMED BETTER. The loop returned whichever draft came last.
 *      This scores both and keeps the better one, so a revision that makes the
 *      page worse is discarded rather than shipped.
 *   4. The FINAL AUDIT ASKS A DIFFERENT QUESTION from the first one. v1's review
 *      asks "does this survive a pile". The final audit asks "did v2 satisfy
 *      what v1 flagged, and is it still fabrication-clean". Same function, new
 *      question, and a distinct node because its three outcomes are the gate.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * THE GATE ACTS ON THE RÉSUMÉ, NEVER ON THE JOB. Non-negotiable, and the reason
 * this module writes nothing and returns a verdict instead.
 *
 * Harsh, 2026-11-17: "primary goal is to make resume stronger for a particular
 * job by this 2 level audit, not narrowing the scope by much" and "mannually
 * verify if it is not hiding any valid job". A `block` means the RÉSUMÉ is
 * withheld and the job stays queued, flagged, for him to look at. It must never
 * mark a job unfit, un-approve it, drop it from the queue, or feed back into
 * screening. A posting that wants Go and Java is a readout about the résumé, not
 * evidence the job is wrong.
 *
 * The coverage percentage in particular MUST NOT become a filter on jobs. It is
 * a deterministic count of tool names and it says nothing about whether he can
 * do the work.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { tailorForJob, indexBullets, verifyNoFabrication } from "./tailor.js";
import { reviewResume, splitKeywords } from "./resume-review.js";
import { coverage } from "./coverage.js";

/**
 * NODE: the deterministic half. coverage() finds the tool names the posting
 * asks for and which reached the page; splitKeywords sorts the misses into
 * fixable and not, by the same rule the recruiter half uses.
 *
 * No model, no network. Free, so it runs on every draft including the final
 * one, where the LLM half is the only thing that costs anything.
 */
export function atsAudit(job, rendered, bank) {
  const cov = coverage(job.description || "", rendered);
  const { haveNotShown, gaps } = splitKeywords(cov.missing, rendered, bank);
  const asked = (cov.asked || []).length;
  return {
    asked,
    covered: (cov.covered || []).length,
    // A posting that names no tools is 1.0, not 0: there was nothing to miss,
    // and scoring it 0 would make every such draft look like the worst in the
    // queue and trip any threshold built on this number.
    pct: asked ? (cov.covered || []).length / asked : 1,
    haveNotShown,
    gaps,
    requiredOnly: Boolean(cov.requiredOnly),
  };
}

/**
 * NODE: the join. Both audits in, one constraint object out.
 *
 * `avoidIds` is the only lever that changes the page, and it can only REMOVE an
 * approved line from the candidate pool - it never writes one. `hint` is prose
 * for the selector and is built from the two SAFE signals: the reviewer's note,
 * and the union of both audits' haveNotShown.
 *
 * GAPS ARE DELIBERATELY NOT IN THE HINT. A gap is a keyword absent from the
 * bank, so telling the selector to surface it is telling it to invent a skill.
 * verifyNoFabrication would catch the result, but the right place to stop it is
 * before the model is asked.
 */
export function join(ats, rec, bank) {
  const byText = new Map([...indexBullets(bank)].map(([id, b]) => [b.text, id]));
  /**
   * A ROLE'S SCOPE BULLET IS NOT EXCLUDABLE, so it never enters avoidIds.
   *
   * The pin in tailor.js is unconditional: a role section is a list of results
   * and results need a subject, and there is nothing in the bank to put in its
   * place. Asking the selector to avoid it therefore cannot work, and used to
   * produce one of two bad outcomes depending on the day - either the line came
   * back anyway and `revised: true` was a lie, or the pin gave way and the role
   * opened on a bare result with no subject (which shipped on three of six
   * resumes on 2026-11-17 before Harsh caught it).
   *
   * Filtering here keeps `actionable` honest: a review whose only complaint is
   * the scope line has nothing the pipeline can act on, so no second draft is
   * paid for and the terminal is a readout rather than a block.
   *
   * scope_bullet may be a plain id or a per-family map, and every value is
   * protected regardless of the family being rendered.
   */
  const pinned = new Set();
  for (const e of bank.experience || []) {
    const sb = e.scope_bullet;
    if (typeof sb === "string") pinned.add(sb);
    else if (sb && typeof sb === "object")
      for (const v of Object.values(sb)) if (typeof v === "string") pinned.add(v);
  }
  const avoidIds = [
    ...new Set(
      (rec.weakLines || [])
        .map((w) => byText.get(w.line))
        .filter((id) => id && !pinned.has(id)),
    ),
  ];
  // Both audits can name the same keyword; de-duplicate case-insensitively but
  // keep the first spelling, which is the posting's.
  const seen = new Set();
  const haveNotShown = [];
  for (const k of [...(rec.haveNotShown || []), ...(ats.haveNotShown || [])]) {
    const lk = k.toLowerCase();
    if (seen.has(lk)) continue;
    seen.add(lk);
    haveNotShown.push(k);
  }
  const gapSeen = new Set();
  const gaps = [];
  for (const k of [...(rec.gaps || []), ...(ats.gaps || [])]) {
    const lk = k.toLowerCase();
    if (gapSeen.has(lk)) continue;
    gapSeen.add(lk);
    gaps.push(k);
  }
  const hint = [
    rec.note || "",
    haveNotShown.length
      ? `The candidate has these and the draft did not show them: ${haveNotShown.join(", ")}.`
      : "",
    avoidIds.length
      ? "Lines judged weak for this posting have been removed from the options."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    avoidIds,
    hint,
    haveNotShown,
    gaps,
    // Nothing to act on means no second draft. A "fix" verdict with no weak
    // line and nothing the bank can surface is a complaint about facts the bank
    // does not have, and re-tailoring cannot answer it - it would just spend a
    // model call to produce the same page.
    actionable: avoidIds.length > 0 || haveNotShown.length > 0,
  };
}

/**
 * How good is a draft, for picking between v1 and v2. Higher is better.
 *
 * Ordered by how much each thing costs him: a "fix" verdict is the screen
 * saying it would bin the page, a weak line is a wasted position in the part
 * that gets read, and coverage is a keyword count that only matters at the
 * margin. Fabrication is not here because it is a hard stop, not a score.
 */
export function scoreDraft(ats, rec) {
  return (
    (rec.verdict === "send" ? 100 : 0) -
    (rec.weakLines || []).length * 10 +
    ats.pct * 5
  );
}

/**
 * Run the graph for one job. Returns the chosen draft and a terminal verdict.
 * Writes nothing: callers decide what to do with a `block`.
 *
 * opts: { cachedSelection, llm, reviewLlm, revise:false to stop after v1 }
 */
export async function auditResume(job, bank, opts = {}) {
  const trace = [];
  const t0 = Date.now();

  // ── NODE: tailor v1
  const v1 = await tailorForJob(job, bank, opts);
  trace.push({ node: "tailor", draft: 1, ms: Date.now() - t0 });

  // ── NODES: both audits, concurrently. The ATS one is synchronous and free;
  // Promise.all keeps the shape honest and costs nothing.
  //
  // THE ATS HALF ALWAYS RUNS. opts.review === false turns off only the model
  // call, at Harsh's instruction on 2026-11-17 ("split RESUME_REVIEW, keep ATS
  // always on"). RESUME_REVIEW=false used to disable the review wholesale,
  // which also disabled the deterministic half - the half that costs nothing
  // and, until today, had no effect on any resume. Turning off a free audit to
  // save money on a paid one is not a trade.
  //
  // With no screen there is NO REVISION, deliberately. A revision needs a
  // reason to believe the page is wrong, and the screen is the only thing that
  // supplies one; ATS misses alone say a keyword is absent, not that the page
  // is mis-ordered. The gate then has only two reachable outcomes, `block` on
  // fabrication and `gaps_only` or `send` on keywords.
  const tA = Date.now();
  const noScreen = {
    verdict: "send",
    weakLines: [],
    haveNotShown: [],
    gaps: [],
    note: "",
    skipped: true,
  };
  const [ats1, rec1] = await Promise.all([
    Promise.resolve(atsAudit(job, v1.rendered, bank)),
    opts.review === false
      ? Promise.resolve(noScreen)
      : reviewResume(job, v1.rendered, bank, { llm: opts.reviewLlm ?? opts.llm }),
  ]);
  trace.push({ node: "audit", draft: 1, ms: Date.now() - tA, verdict: rec1.verdict, atsPct: ats1.pct });

  // ── NODE: join
  const sug = join(ats1, rec1, bank);
  trace.push({ node: "join", avoidIds: sug.avoidIds, haveNotShown: sug.haveNotShown, gaps: sug.gaps });

  const fab1 = verifyNoFabrication(v1.rendered, bank);

  // No second draft when the screen is happy, or when nothing is actionable, or
  // when the caller asked for one pass.
  if (rec1.verdict !== "fix" || !sug.actionable || opts.revise === false) {
    return terminal({
      job,
      bank,
      draft: v1,
      ats: ats1,
      rec: rec1,
      fab: fab1,
      suggestions: sug,
      revised: false,
      trace,
      alt: null,
    });
  }

  // ── NODE: tailor v2, under the join's constraints
  const tB = Date.now();
  const v2 = await tailorForJob(job, bank, {
    ...opts,
    cachedSelection: null,
    // A new selection means a new skills block: reusing the first draft's
    // curated rows here would describe a page that no longer exists.
    cachedSkills: null,
    avoidIds: [...new Set([...(v1.selection.avoidIds || []), ...sug.avoidIds])],
    hint: sug.hint,
  });
  trace.push({ node: "tailor", draft: 2, ms: Date.now() - tB });

  // ── NODE: final audit. Same two functions, different question.
  const tC = Date.now();
  const [ats2, rec2] = await Promise.all([
    Promise.resolve(atsAudit(job, v2.rendered, bank)),
    reviewResume(job, v2.rendered, bank, { llm: opts.reviewLlm ?? opts.llm }),
  ]);
  trace.push({ node: "finalAudit", draft: 2, ms: Date.now() - tC, verdict: rec2.verdict, atsPct: ats2.pct });

  const fab2 = verifyNoFabrication(v2.rendered, bank);

  // ── Keep the better draft. A revision is an attempt, not an improvement:
  // the selector is told to drop lines the reviewer disliked, and on a thin
  // family that can cost more than the weak line did.
  const s1 = scoreDraft(ats1, rec1);
  const s2 = scoreDraft(ats2, rec2);
  const v2Wins = fab2.ok && s2 >= s1;
  trace.push({ node: "pick", s1, s2, kept: v2Wins ? 2 : 1 });

  return terminal(
    v2Wins
      ? { job, bank, draft: v2, ats: ats2, rec: rec2, fab: fab2, suggestions: sug, revised: true, trace, alt: { draft: v1, ats: ats1, rec: rec1, score: s1 }, firstReview: rec1 }
      : { job, bank, draft: v1, ats: ats1, rec: rec1, fab: fab1, suggestions: sug, revised: true, revisionDiscarded: true, trace, alt: { draft: v2, ats: ats2, rec: rec2, score: s2 }, firstReview: rec1 },
  );
}

/**
 * The gate. Three terminals, and the difference between the last two is the
 * whole point of the design.
 *
 * Exported for scripts/test-resume-graph.mjs. It decides whether a resume
 * reaches an employer, so its branches are tested directly rather than only
 * through auditResume, which would need two model calls per case.
 *
 *   send       the page is clean, or its only remaining problem is cosmetic
 *   gaps_only  the ONLY thing wrong is keywords the bank does not contain.
 *              Sends anyway, with the gap printed. Harsh's call, asked
 *              directly on 2026-11-17: keep it a readout, do not block. A gap
 *              is a fact about his experience, and no amount of reselection
 *              invents it, so blocking would withhold a résumé over something
 *              nothing in this pipeline can fix.
 *   block      fabrication failed, or the screen still says "fix" after a
 *              revision that was given something real to act on. The RÉSUMÉ is
 *              withheld; the JOB stays queued and flagged.
 */
export function terminal(st) {
  const { ats, rec, fab, revised } = st;
  let verdict;
  let why;
  if (!fab.ok) {
    verdict = "block";
    why = `fabrication check failed (${fab.violations.length} violation${fab.violations.length === 1 ? "" : "s"})`;
  } else if (
    rec.verdict === "fix" &&
    (rec.weakLines || []).length &&
    (st.suggestions?.haveNotShown || []).length
  ) {
    /**
     * A BLOCK MUST POINT AT SOMETHING ACTIONABLE.
     *
     * The condition used to be `verdict === "fix" && weakLines.length`, and
     * measured over the queue on 2026-11-17 that blocked 4 of 6 jobs. Every one
     * of the four had haveNotShown EMPTY: their only remaining complaints were
     * real gaps - Oracle EBS, treasury, Terraform, test automation frameworks -
     * things absent from the bank entirely. And they blocked in fit order (66,
     * 62, 55, 55) while the two that passed scored 75 and 72. The gate had
     * become a second fit screen, which is the one thing it must never be:
     *
     *   Harsh, 2026-11-17: "primary goal is to make resume stronger for a
     *   particular job by this 2 level audit, not narrowing the scope by much".
     *
     * Requiring haveNotShown makes "block" mean something a rerun can act on: a
     * better page WAS available from approved lines and this one does not show
     * it. When the screen only objects that he has not worked in treasury, no
     * amount of reselection answers it, and withholding the resume helps
     * nobody - that is what gaps_only is for.
     *
     * In three of those four the revision also scored WORSE and was discarded,
     * which is the same fact from the other direction: the bank had no better
     * page to offer.
     *
     * Fabrication above is unaffected and still blocks unconditionally.
     */
    verdict = "block";
    why = revised
      ? `a better page was available (${(st.suggestions.haveNotShown || []).join(", ")}) and one revision did not surface it`
      : `a better page is available (${(st.suggestions.haveNotShown || []).join(", ")}) and no revision was run`;
  } else if ((ats.gaps || []).length || (rec.gaps || []).length) {
    verdict = "gaps_only";
    why = `sends with a readout: the posting asks for ${[...new Set([...(ats.gaps || []), ...(rec.gaps || [])])].join(", ")}`;
  } else {
    verdict = "send";
    why = "clean";
  }
  return { ...st, verdict, why };
}

/**
 * What goes in the database. The full audit object carries BOTH rendered drafts
 * and every bullet on them, which is far too big for a job document and would
 * duplicate the bank on every row.
 */
export function auditSummary(a) {
  return {
    verdict: a.verdict,
    why: a.why,
    ats: a.ats,
    screen: {
      verdict: a.rec?.verdict ?? null,
      note: a.rec?.note ?? "",
      weakLines: a.rec?.weakLines ?? [],
      skipped: !!a.rec?.skipped,
    },
    haveNotShown: a.suggestions?.haveNotShown ?? [],
    gaps: a.suggestions?.gaps ?? [],
    revised: !!a.revised,
    revisionDiscarded: !!a.revisionDiscarded,
    trace: a.trace ?? [],
    at: new Date(),
  };
}

/** Console lines, in the shape the apply scripts already print. */
export function formatAudit(a) {
  const out = [];
  const mark = a.verdict === "block" ? "✗" : a.verdict === "gaps_only" ? "!" : "✓";
  out.push(`  ${mark} audit: ${a.verdict.toUpperCase()} — ${a.why}`);
  out.push(
    `    ats: ${a.ats.covered}/${a.ats.asked} named tools (${Math.round(a.ats.pct * 100)}%)` +
      (a.ats.requiredOnly ? " [required section only]" : ""),
  );
  out.push(
    a.rec.skipped
      ? `    screen: SKIPPED (RESUME_REVIEW=false) — ATS audit still ran`
      : `    screen: ${a.rec.verdict}${a.rec.note ? ` — ${a.rec.note}` : ""}`,
  );
  for (const w of a.rec.weakLines || [])
    out.push(`    weak: "${String(w.line).slice(0, 72)}" (${w.why})`);
  if (a.suggestions?.haveNotShown?.length)
    out.push(`    have, not on this page: ${a.suggestions.haveNotShown.join(", ")}`);
  if (a.suggestions?.gaps?.length)
    out.push(`    real gaps, never added: ${a.suggestions.gaps.join(", ")}`);
  if (a.revised)
    out.push(
      a.revisionDiscarded
        ? `    revised once, and the revision was DISCARDED (v1 scored better)`
        : `    revised once, and the revision was kept`,
    );
  return out;
}
