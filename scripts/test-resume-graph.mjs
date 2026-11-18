#!/usr/bin/env node
/**
 * The audit graph's deterministic nodes. No model, no database, no network.
 *
 * The LLM node (reviewResume) is covered by test-ai-steps.mjs. What is tested
 * here is everything that decides what happens to a resume once the model has
 * spoken: the ATS audit, the join that turns two audits into one constraint,
 * the score that picks between drafts, and the gate.
 */
import { atsAudit, join, scoreDraft, terminal } from "../src/resume-graph.js";
import { pageText, splitKeywords } from "../src/resume-review.js";

let pass = 0;
const fails = [];
const ok = (name, cond) => (cond ? pass++ : fails.push(name));

// A bank and a rendered page small enough to reason about.
const BANK = {
  skills: { ai: { "AI / LLM": "LangGraph, RAG, Langfuse", "Cloud & DevOps": "AWS, Docker, CI/CD" } },
  experience: [{ company: "Acme", role: "Engineer", bullets: [
    { id: "a1", text: "Shipped the thing with Python" },
    { id: "a2", text: "Cut latency from 9s to 1s" },
  ] }],
  projects: [{ name: "P", stack: "Node", bullets: [{ id: "p1", text: "Built a crawler" }] }],
};
const PAGE = {
  experience: [{ company: "Acme", bullets: ["Shipped the thing with Python", "Cut latency from 9s to 1s"] }],
  projects: [{ name: "P", stack: "Node", bullets: ["Built a crawler"] }],
  skills: { "AI / LLM": "LangGraph, RAG, Langfuse" },
};

// ── atsAudit
{
  const a = atsAudit({ description: "We value curiosity and ownership." }, PAGE, BANK);
  ok("a posting naming no tools scores 1.0, not 0", a.pct === 1 && a.asked === 0);

  const b = atsAudit({ description: "Requirements: Python, Rust, CI/CD." }, PAGE, BANK);
  // Python is on the page; CI/CD is in the bank's skills but not this page; Rust is nowhere.
  ok("a named tool on the page counts as covered", b.covered >= 1);
  ok("in the bank but not on the page -> haveNotShown", b.haveNotShown.some((k) => /ci\/cd/i.test(k)));
  ok("absent from the bank -> gap", b.gaps.some((k) => /rust/i.test(k)));
  ok("a gap is never also a haveNotShown", !b.haveNotShown.some((k) => /rust/i.test(k)));
  ok("pct is covered/asked", Math.abs(b.pct - b.covered / b.asked) < 1e-9);
}

// ── join
{
  const ats = { pct: 0.5, asked: 2, covered: 1, haveNotShown: ["CI/CD"], gaps: ["Rust"] };
  const rec = {
    verdict: "fix",
    weakLines: [{ line: "Built a crawler", why: "off topic" }],
    haveNotShown: ["ci/cd", "Docker"],
    gaps: ["Rust", "Jenkins"],
    note: "lead with the AI work",
  };
  const j = join(ats, rec, BANK);
  ok("a weak line resolves to its bullet id", j.avoidIds.includes("p1"));
  ok("the note reaches the hint", j.hint.includes("lead with the AI work"));
  ok("haveNotShown reaches the hint", /Docker/.test(j.hint));
  ok("GAPS NEVER REACH THE HINT", !/Rust|Jenkins/.test(j.hint));
  ok("haveNotShown is deduped case-insensitively", j.haveNotShown.filter((k) => /^ci\/cd$/i.test(k)).length === 1);
  ok("the posting's spelling wins on a dedupe", j.haveNotShown.includes("ci/cd"));
  ok("gaps are deduped too", j.gaps.filter((k) => /^rust$/i.test(k)).length === 1);
  ok("something to act on is actionable", j.actionable === true);

  const empty = join(
    { pct: 1, asked: 0, covered: 0, haveNotShown: [], gaps: ["Rust"] },
    { verdict: "fix", weakLines: [], haveNotShown: [], gaps: ["Rust"], note: "no" },
    BANK,
  );
  ok("a fix with nothing fixable is NOT actionable", empty.actionable === false);

  const unknown = join(
    { pct: 1, asked: 0, covered: 0, haveNotShown: [], gaps: [] },
    { verdict: "fix", weakLines: [{ line: "a line not in the bank", why: "x" }], haveNotShown: [], gaps: [], note: "" },
    BANK,
  );
  ok("a weak line with no bullet id is dropped, not guessed", unknown.avoidIds.length === 0);
}

// ── scoreDraft
{
  const clean = { pct: 1 };
  ok("send beats fix", scoreDraft(clean, { verdict: "send", weakLines: [] }) > scoreDraft(clean, { verdict: "fix", weakLines: [] }));
  ok("fewer weak lines beats more", scoreDraft(clean, { verdict: "send", weakLines: [1] }) > scoreDraft(clean, { verdict: "send", weakLines: [1, 2] }));
  ok("better coverage breaks a tie", scoreDraft({ pct: 1 }, { verdict: "send", weakLines: [] }) > scoreDraft({ pct: 0 }, { verdict: "send", weakLines: [] }));
  ok("one weak line costs more than all the coverage there is",
     scoreDraft({ pct: 0 }, { verdict: "send", weakLines: [] }) > scoreDraft({ pct: 1 }, { verdict: "send", weakLines: [1] }));
}

// ── the gate
const gate = (o) => terminal({ fab: { ok: true, violations: [] }, suggestions: {}, revised: false, ...o }).verdict;
{
  ok("clean -> send", gate({ ats: { gaps: [] }, rec: { verdict: "send", weakLines: [], gaps: [] } }) === "send");
  ok("fabrication failure -> block",
     gate({ fab: { ok: false, violations: ["x"] }, ats: { gaps: [] }, rec: { verdict: "send", weakLines: [], gaps: [] } }) === "block");
  // A block must point at something a rerun can act on: an approved line the
  // page did not show. Measured 2026-11-17: without this, 4 of 6 queued jobs
  // blocked on pure domain gaps, in fit order - the gate acting as a second fit
  // screen.
  ok("fix + weak line + something actionable -> block",
     gate({ ats: { gaps: [] }, rec: { verdict: "fix", weakLines: [{ line: "l", why: "w" }], gaps: [] },
            suggestions: { haveNotShown: ["REST"] } }) === "block");
  ok("fix + weak line but NOTHING actionable -> does NOT block",
     gate({ ats: { gaps: [] }, rec: { verdict: "fix", weakLines: [{ line: "l", why: "w" }], gaps: [] },
            suggestions: { haveNotShown: [] } }) === "send");
  ok("fix on pure domain gaps -> gaps_only, never block",
     gate({ ats: { gaps: ["Terraform"] }, rec: { verdict: "fix", weakLines: [{ line: "l", why: "w" }], gaps: ["treasury"] },
            suggestions: { haveNotShown: [] } }) === "gaps_only");
  ok("fabrication still blocks even with nothing actionable",
     gate({ fab: { ok: false, violations: ["x"] }, ats: { gaps: [] },
            rec: { verdict: "fix", weakLines: [], gaps: [] }, suggestions: { haveNotShown: [] } }) === "block");
  ok("GAPS ALONE NEVER BLOCK, they are a readout",
     gate({ ats: { gaps: ["Rust"] }, rec: { verdict: "send", weakLines: [], gaps: ["Jenkins"] } }) === "gaps_only");
  ok("a fix with no weak line does not block on the verdict alone",
     gate({ ats: { gaps: [] }, rec: { verdict: "fix", weakLines: [], gaps: [] } }) === "send");
  // Fabrication outranks everything, including a readout.
  ok("fabrication outranks a gap readout",
     gate({ fab: { ok: false, violations: ["x"] }, ats: { gaps: ["Rust"] }, rec: { verdict: "send", weakLines: [], gaps: [] } }) === "block");
  const t = terminal({ fab: { ok: true, violations: [] }, suggestions: { haveNotShown: ["REST"] }, revised: true,
                       ats: { gaps: [] }, rec: { verdict: "fix", weakLines: [{ line: "l", why: "w" }], gaps: [] } });
  ok("a block after a revision says so, and names what was missed", /one revision did not surface it/.test(t.why) && /REST/.test(t.why));
  const t2 = terminal({ fab: { ok: true, violations: [] }, suggestions: { haveNotShown: ["REST"] }, revised: false,
                        ats: { gaps: [] }, rec: { verdict: "fix", weakLines: [{ line: "l", why: "w" }], gaps: [] } });
  ok("an unrevised block says no revision ran", /no revision was run/.test(t2.why));
}

// ── what the reviewer is actually handed
//
// Regression guard. Until 2026-11-17 pageText sent skills rows, experience
// BULLETS and project names - no name, no job titles, no employers, no dates,
// no section headings, no education - while the review prompt told the model to
// judge titles and headers. Five of six postings came back "fix". Nothing
// tested it, which is why it survived.
{
  const R = {
    profile: {
      name: "A Candidate",
      location: "Phoenix, AZ",
      email: "private@example.com",
      phone: "+1 (000) 000-0000",
      linkedin: "https://linkedin.com/in/x",
      website: "https://example.com",
      work_auth: { status: "F-1 STEM OPT", needs_sponsorship: true },
    },
    education: [{ school: "Arizona State University", degree: "M.S. Computer Science", detail: "GPA 4.00/4.00", dates: "Aug 2024 - May 2026" }],
    skills: { "AI / LLM": "LangGraph, RAG" },
    experience: [{ company: "Acme Corp", role: "Staff Engineer", location: "Remote", dates: "Jan 2023 - Present", bullets: ["Did the thing"] }],
    projects: [{ name: "Widget", stack: "Node", bullets: ["Built it"] }],
  };
  const t = pageText(R);
  ok("the candidate's name reaches the reviewer", t.includes("A Candidate"));
  ok("the EMPLOYER reaches the reviewer", t.includes("Acme Corp"));
  ok("the JOB TITLE reaches the reviewer", t.includes("Staff Engineer"));
  ok("the DATES reach the reviewer", t.includes("Jan 2023 - Present"));
  ok("section headings reach the reviewer", /EXPERIENCE/.test(t) && /PROJECTS/.test(t) && /EDUCATION/.test(t) && /SKILLS/.test(t));
  ok("education reaches the reviewer", t.includes("M.S. Computer Science") && t.includes("Arizona State University"));
  ok("bullets still reach the reviewer", t.includes("Did the thing") && t.includes("Built it"));
  ok("skills still reach the reviewer", t.includes("LangGraph"));
  // The privacy line, asserted rather than trusted.
  ok("EMAIL is withheld from the model", !t.includes("private@example.com"));
  ok("PHONE is withheld from the model", !t.includes("000-0000"));
  ok("LINKEDIN is withheld from the model", !/linkedin\.com/.test(t));
  ok("WEBSITE is withheld from the model", !/example\.com/.test(t));
  ok("WORK AUTHORISATION never reaches a model that is scoring him",
     !/STEM OPT|sponsorship|F-1/i.test(t));
}

/* ---------------- an invented "have, not shown" cannot block ---------------- */
//
// This list is the ONLY one that can cause a block: resume-graph reads it as "a
// better page was available", and the gate withholds a resume when a revision
// fails to surface it. A keyword the reviewer invented that happens to be in the
// bank is therefore a deadlock - the composer will not add a token the posting
// never named, so no revision can ever surface it.
//
// Measured 2026-11-18: the Amazon SDE I L4 review reported CI/CD as missing. The
// posting contains no CI/CD, no continuous integration, no Jenkins, no GitHub
// Actions, no pipeline, no deployment. The gate's FIRST real block, and it was
// withholding a good resume over a keyword the employer never mentioned.
{
  const bankCI = {
    skills: { swe: { "Cloud & DevOps": "AWS, Docker, CI/CD" } },
    experience: [],
    projects: [],
  };
  const pageNoCI = {
    profile: { name: "X" },
    skills: { "Cloud & DevOps": "AWS, Docker" },
    experience: [],
    projects: [],
    education: [],
  };
  const silent = "We need an SDE to write test plans and extend automation frameworks.";
  const asks = "Strong CI/CD culture; you will own the deploy pipeline.";

  ok("a keyword the posting never names is NOT have-not-shown",
     splitKeywords(["CI/CD"], pageNoCI, bankCI, silent).haveNotShown.length === 0);
  ok("a keyword the posting DOES name stays have-not-shown",
     splitKeywords(["CI/CD"], pageNoCI, bankCI, asks).haveNotShown.includes("CI/CD"));
  ok("a real gap is unaffected by the posting filter",
     splitKeywords(["Terraform"], pageNoCI, bankCI, silent).gaps.includes("Terraform"));
  ok("gaps are NOT filtered against the posting (they only ever read out)",
     splitKeywords(["distributed systems at scale"], pageNoCI, bankCI, silent).gaps.length === 1);
  ok("with no posting supplied the old behaviour is kept",
     splitKeywords(["CI/CD"], pageNoCI, bankCI, null).haveNotShown.includes("CI/CD"));
  ok("a keyword already on the page is dropped either way",
     splitKeywords(["Docker"], pageNoCI, bankCI, asks).haveNotShown.length === 0 &&
       splitKeywords(["Docker"], pageNoCI, bankCI, asks).gaps.length === 0);

  // And the consequence that matters: nothing actionable means no block.
  const rec = { verdict: "fix", weakLines: [{ line: "l", why: "w" }], gaps: ["Terraform"], haveNotShown: [] };
  const t = terminal({
    fab: { ok: true, violations: [] },
    ats: { gaps: [] },
    rec,
    suggestions: { haveNotShown: [], gaps: ["Terraform"] },
    revised: true,
  });
  ok("a fix with no real have-not-shown reads out instead of blocking", t.verdict === "gaps_only", t.verdict);
}

console.log(`\n  ${pass} passed, ${fails.length} failed`);
for (const f of fails) console.log(`  ✗ ${f}`);
console.log(fails.length ? "" : "  all green\n");
process.exit(fails.length ? 1 : 0);
