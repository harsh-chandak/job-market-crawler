/**
 * The name a generated résumé PDF gets.
 *
 *   Harsh-Chandak-Resume-Coreweave-1.pdf
 *
 * Replaces `<companyToken>-<mongo _id>.pdf`, which was unreadable in a file
 * picker — the point of the name is that Harsh can find the right file while
 * an application form is open in front of him, and a 24-character hex id does
 * not help with that.
 *
 * The number is per company and is ALLOCATED ONCE, then stored on the job as
 * `resumeFile`. Two consequences worth knowing:
 *
 *   - Regenerating a résumé for the same posting reuses its name and
 *     overwrites the file, rather than climbing to -2, -3, -4 on every run.
 *   - Distinct postings at the same company never collide, which matters more
 *     than it sounds: amazon-sde alone has 469 postings in the corpus.
 *
 * Allocation reads the DB, not the `out/` directory, so numbers survive a
 * cleanup of out/ and stay stable for anything Harsh has already sent.
 */

const PREFIX = "Harsh-Chandak-Resume";

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 'harvey' -> 'Harvey', 'life at tiktok' -> 'Life-At-Tiktok'.
 *
 * companyName is stored lower-cased, so it is title-cased here rather than
 * trusted as written.
 */
export function companySlug(name) {
  const words = String(name || "unknown")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
  return words.length ? words.join("-") : "Unknown";
}

/**
 * Allocation is SERIALISED, because it is a read-then-write.
 *
 * It queries the highest number already handed out for a company and then
 * writes max + 1. Two callers running concurrently for the SAME company, with
 * neither job carrying a resumeFile yet, both read the same max and both
 * allocate the same number - one PDF silently overwrites the other and two jobs
 * point at one file. The queue routinely holds several postings from one
 * employer (amazon-sde alone has 469 in the corpus), so this is not theoretical.
 *
 * Added 2026-11-17 when regen-queue-resumes.mjs gained a worker pool. A promise
 * chain is enough: Node runs one task at a time, so the only hazard is an await
 * BETWEEN the read and the write, and this removes the overlap entirely. It
 * costs nothing when callers are sequential, which every other caller is.
 *
 * The early return for an already-named job is outside the lock on purpose:
 * that path touches nothing and is the common case on a re-render.
 */
let allocating = Promise.resolve();

/**
 * The basename (no extension) for this job's résumé, allocating and persisting
 * a number on first call. Idempotent per job.
 */
export async function resumeBasename(db, job) {
  if (job.resumeFile) return job.resumeFile;
  const mine = allocating.then(() => allocate(db, job));
  // Keep the chain alive even if this allocation throws, or one failure would
  // wedge every later caller.
  allocating = mine.catch(() => {});
  return mine;
}

async function allocate(db, job) {
  // Re-check inside the lock: a caller queued behind another one for the same
  // job would otherwise allocate a second number for it.
  if (job.resumeFile) return job.resumeFile;
  const fresh = await db
    .collection("jobs")
    .findOne({ _id: job._id }, { projection: { resumeFile: 1 } });
  if (fresh?.resumeFile) {
    job.resumeFile = fresh.resumeFile;
    return fresh.resumeFile;
  }

  const company = companySlug(job.companyName || job.companyToken);
  const stem = `${PREFIX}-${company}`;

  // Highest number already handed out for this company.
  const siblings = await db
    .collection("jobs")
    .find(
      { resumeFile: { $regex: `^${escapeRegex(stem)}-\\d+$` } },
      { projection: { resumeFile: 1 } },
    )
    .toArray();

  let max = 0;
  for (const s of siblings) {
    const n = Number(String(s.resumeFile).slice(stem.length + 1));
    if (Number.isFinite(n) && n > max) max = n;
  }

  const basename = `${stem}-${max + 1}`;
  await db
    .collection("jobs")
    .updateOne({ _id: job._id }, { $set: { resumeFile: basename } });
  job.resumeFile = basename;
  return basename;
}
