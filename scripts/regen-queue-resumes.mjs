/**
 * Re-tailor and re-render every resume in the approved queue.
 *
 *   node scripts/regen-queue-resumes.mjs
 *
 * Needed after a bank or renderer change: the PDFs in out/ were generated with
 * whatever the rules were at the time, and a queued job carries a resumePath
 * pointing at one. Nothing else re-renders them, so a fix to the bullet shape
 * would otherwise only apply to jobs approved after it.
 *
 * Verifies the shape it produced rather than assuming, and refuses to write a
 * resume that fails the fabrication check.
 */
import "dotenv/config";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { getDb, closeDb } from "../src/db.js";
import { resumeBasename } from "../src/resume-filename.js";
import {
  loadBank,
  tailorForJob,
  verifyNoFabrication,
  selectionKey,
} from "../src/tailor.js";
import { renderPdf } from "../src/render-pdf.js";
import { auditResume, formatAudit, auditSummary } from "../src/resume-graph.js";
import * as llm from "../src/llm.js";
import { MIN_EXPERIENCE_BULLETS, MIN_PROJECT_BULLETS } from "../src/render-pdf.js";
import { readLedger, summarize } from "../src/ledger.js";

// A bounded first run matters once calls cost money: verify on a few, read the
// real usage numbers, then do the rest.
const limArg = process.argv.indexOf("--limit");
const LIMIT = limArg > -1 ? Number(process.argv[limArg + 1]) : Infinity;

const OUT = "out";
await mkdir(OUT, { recursive: true });

const db = await getDb();
const jobs = db.collection("jobs");
const bank = await loadBank();

/**
 * BOTH un-sent buckets, not just step 3's.
 *
 * This read `submitStatus: "queued"` and so skipped every apply-by-hand job,
 * which is the other half of the un-sent work and goes stale for exactly the
 * reason in the docstring above: nothing else re-renders them either. On
 * 2026-11-13 that was five of the ten jobs waiting to go out, Microsoft and
 * Goldman Sachs among them. A job that has been SENT is left alone — that
 * artefact is a record of what the employer received.
 */
const all = await jobs
  .find({ decision: "approved", submitStatus: { $in: ["queued", "failed_no_form"] } })
  .sort({ "llmScore.fit": -1 })
  .toArray();
const queue = Number.isFinite(LIMIT) ? all.slice(0, LIMIT) : all;

console.log(
  `re-rendering ${queue.length} of ${all.length} queued resume(s)` +
    (queue.length < all.length ? `  [--limit ${LIMIT}]` : "") +
    `\nprovider: ${process.env.LLM_PROVIDER}/${process.env.LLM_MODEL}\n`,
);

let ok = 0;
let reused = 0;
const bad = [];
// Where this run's spend is measured from. See the ledger block at the bottom:
// per-call usage is read back from logs/tokens.jsonl rather than from the
// module-level llm.lastAnthropicUsage, which cannot survive concurrency.
const startedAt = Date.now();

/**
 * One job, start to finish. Writes nothing to the console directly - lines go
 * to `log` and the caller flushes them in one block, so two workers running at
 * once cannot interleave their output into an unreadable mess.
 */
const runOne = async (job, log) => {
  const tag = String(job.companyName || job.companyToken).slice(0, 18);
  try {
    // Reuse the stored selection when the posting, the bank and the prompt are
    // all unchanged. Re-rendering is free; re-selecting costs a model call.
    const key = selectionKey(job, bank);
    const cached =
      job.selectionKey === key && job.selection ? job.selection : null;
    if (cached) reused++;
    // Audited, NOT gated. The gate lives in submit-queue.mjs, the only place a
    // resume reaches an employer; this script's job is keeping the PDFs current.
    // A page that would be blocked is still rendered here and the block is
    // re-derived at the exit, so there is exactly one thing that can withhold a
    // resume.
    // A stored skills block is reused when the posting and bank are unchanged, so
    // a re-render cannot reshuffle a page already reviewed - the curator is a
    // model call and not deterministic.
    const cachedSkills =
      job.selectionKey === key && job.resumeSkills ? job.resumeSkills : null;
    const audited = await auditResume(job, bank, {
      cachedSelection: cached,
      cachedSkills,
      review: process.env.RESUME_REVIEW === "false" ? false : undefined,
    });
    const t = audited.draft;
    const r = t.rendered ?? t;
    // Report degraded selection rather than hiding it behind a healthy-looking
    // shape. The renderer now guarantees 6/6/6 either way, so without this line a
    // resume tailored by a 7B fallback is indistinguishable from a good one.
    const sel = t.selection || {};
    /**
     * PER-JOB SPEND ACCOUNTING REMOVED 2026-11-17, when this script gained a
     * worker pool.
     *
     * It read llm.lastAnthropicUsage, a MODULE-LEVEL `export let` overwritten by
     * every call in the process. Sequentially that is fine. With workers in
     * flight it reads whichever job answered last, so the totals would be
     * confidently wrong rather than obviously missing.
     *
     * The ledger already records every call at the moment it is billed
     * (src/ledger.js, called from llm.js before the refusal check), so this
     * run's spend is read back from there at the bottom. Same numbers, no race,
     * and it also catches calls this loop never saw.
     */
    const degraded = sel._meta?.fellBackFrom
      ? ` [selector fell back to ${sel._meta.model}: ${String(sel._meta.fallbackReason).slice(0, 40)}]`
      : "";
    const ids = (sel.bulletIds || []).length;
    const check = audited.fab ?? verifyNoFabrication(r, bank);
    if (!check.ok) {
      bad.push(`${tag}: fabrication check failed`);
      log(`  ✗ ${tag.padEnd(18)} FABRICATION — ${check.violations.length} violation(s), not written`);
      return;
    }
    const safe = await resumeBasename(db, job);
    const pdfPath = join(OUT, `${safe}.pdf`);
    const pdf = await renderPdf(r, pdfPath);

    /**
     * THIN IS PER ROLE, not one global number.
     *
     * A role may declare its own min_bullets, and ASU declares 3: it is part-time
     * alongside the M.S., the page says so in its location note, and three
     * measured bullets there read as proportionate rather than sparse. The global
     * floor of 4 flagged it as THIN on three of six resumes on 2026-11-17, which
     * sent me hunting a defect that was not there.
     *
     * min_bullets may be per-family (Neuromonk is { swe: 5, ai: 4 }), so it is
     * resolved against the family actually rendered.
     */
    const fam = t.selection?.family || r.family;
    const roleMin = (bank.experience || []).map((e) => {
      const m =
        typeof e.min_bullets === "object" && e.min_bullets
          ? ((fam && e.min_bullets[fam]) ?? e.min_bullets.default)
          : e.min_bullets;
      return m > 0 ? m : MIN_EXPERIENCE_BULLETS;
    });
    const thin =
      pdf.bulletsPerRole.some((n, i) => n < (roleMin[i] ?? MIN_EXPERIENCE_BULLETS)) ||
      pdf.bulletsPerProject.some((n) => n < MIN_PROJECT_BULLETS);
    log(
      `  ${thin ? "!" : "✓"} ${tag.padEnd(18)} ${pdf.pages}p @${String(pdf.density).padEnd(4)} ` +
        `roles=[${pdf.bulletsPerRole}] prj=[${pdf.bulletsPerProject}] ${String(ids).padStart(2)} ids` +
        `${thin ? "  ← THIN" : ""}${cached ? "  (cached, no LLM call)" : ""}${degraded}`,
    );
    if (thin) bad.push(`${tag}: thin (${pdf.bulletsPerRole})`);
    // Surfaced here, enforced at the exit. "would be withheld" is the honest
    // wording: this script does not withhold anything.
    if (audited.verdict !== "send") {
      bad.push(`${tag}: audit ${audited.verdict} — ${audited.why}`);
      for (const l of formatAudit(audited)) log(l);
    }
    await jobs.updateOne(
      { _id: job._id },
      {
        $set: {
          resumePath: pdfPath,
          resumeRenderedAt: new Date(),
          selection: t.selection,
          selectionKey: key,
          resumeAudit: { ...auditSummary(audited), selectionKey: key },
          // The skills block as rendered, so the next re-render matches this one.
          resumeSkills: r.skills,
        },
      },
    );
    if (!thin) ok++;
  } catch (e) {
    bad.push(`${tag}: ${e.message.slice(0, 60)}`);
    log(`  ✗ ${tag.padEnd(18)} ${String(e.message).slice(0, 60)}`);
  }
};

/**
 * A BOUNDED WORKER POOL.
 *
 * Six jobs at up to six model calls each, with the selector pinned to Opus, ran
 * 10-15 minutes strictly sequentially - and the jobs are completely
 * independent: separate posting, separate selection, separate PDF, separate
 * document updated by _id.
 *
 * THE CLAIM PROTOCOL is `next++`, and that is the whole of it. Node runs one
 * task at a time and there is no await between that read and its write, so the
 * increment cannot interleave: two workers can never be handed the same index.
 * No locks, no queue mutation, no double work.
 *
 * Two real hazards had to be fixed before this was safe, and neither was the
 * loop:
 *   - resumeBasename() allocated a filename by reading the highest number for a
 *     company and writing max + 1. Two concurrent jobs at the SAME employer -
 *     this queue holds two Amazon postings - would both read the same max and
 *     both claim it, one PDF silently overwriting the other. Allocation is now
 *     serialised inside src/resume-filename.js.
 *   - llm.lastAnthropicUsage is a module-level global; see the note above.
 *
 * Output is buffered per job and flushed in one write, so a slow job cannot
 * split another's report in half. Report ORDER therefore follows completion,
 * not queue position.
 */
const CONCURRENCY = Math.max(1, Number(process.env.REGEN_CONCURRENCY || 3));
let next = 0;
const worker = async () => {
  for (;;) {
    const i = next++;
    if (i >= queue.length) return;
    const lines = [];
    const t0 = Date.now();
    await runOne(queue[i], (l) => lines.push(l));
    // Makes concurrency visible rather than assumed: the window each job
    // occupied, so overlapping windows prove workers really ran in parallel.
    const a = ((t0 - startedAt) / 1000).toFixed(1);
    const b = ((Date.now() - startedAt) / 1000).toFixed(1);
    lines.unshift(`  [job ${i + 1}/${queue.length}  t+${a}s \u2192 t+${b}s]`);
    if (lines.length) console.log(lines.join("\n"));
  }
};
await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker),
);

console.log(`\n${ok}/${queue.length} rendered at full shape`);
console.log(
  `${reused}/${queue.length} reused a cached selection — ${queue.length - reused} model call(s) made`,
);

/**
 * This run's spend, read back from the ledger rather than accumulated in the
 * loop. Accurate under concurrency, and it also counts calls the loop never saw
 * - a retry inside the provider, or the curator's own stage.
 */
{
  const rows = (await readLedger({ sinceDays: 1 })).filter(
    (r) => new Date(r.at).getTime() >= startedAt,
  );
  if (rows.length) {
    const s = summarize(rows);
    const t = s.total;
    console.log(`
tokens over ${rows.length} call(s) this run
  uncached input   ${t.input.toLocaleString().padStart(8)}
  cache WRITE      ${t.cacheWrite.toLocaleString().padStart(8)}   (billed 1.25x)
  cache READ       ${t.cacheRead.toLocaleString().padStart(8)}   (billed 0.1x)
  output           ${t.output.toLocaleString().padStart(8)}
  cache hit rate   ${(t.cacheHitRate * 100).toFixed(0).padStart(7)}%
  cost             $${t.usd.toFixed(4)}   ($${(t.usd / Math.max(1, queue.length)).toFixed(4)}/resume)`);
    const stages = Object.entries(s.byStage).sort(
      (a, b) => b[1].calls - a[1].calls,
    );
    if (stages.length)
      console.log(
        `  by stage         ${stages.map(([k, v]) => `${k} ${v.calls}`).join(", ")}`,
      );
    if (t.cacheRead === 0)
      console.log("  ⚠ zero cache reads — the prefix is not being reused");
  }
}
if (bad.length) {
  console.log("needs attention:");
  for (const b of bad) console.log(`  · ${b}`);
}
await closeDb();
