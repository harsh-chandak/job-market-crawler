/**
 * The resume-coverage check: what a posting names that the resume does not say.
 *
 * The guards matter more than the hits. This is a word list run over free text,
 * so the failure mode is a false gap — telling Harsh to add something the
 * posting never asked for, or that his resume already says in other words.
 */
import assert from "node:assert";
import { coverage, coverageLine, resumeText } from "../src/coverage.js";

let pass = 0, fail = 0;
const failures = [];
const ok = (n, c, d = "") => (c ? pass++ : (fail++, failures.push(`${n}${d ? ` — ${d}` : ""}`)));

const RESUME = {
  skills: { Languages: "Python, TypeScript, SQL", Data: "PostgreSQL, MongoDB, Redis" },
  experience: [{ bullets: ["Built React dashboards", "Shipped FastAPI services in Docker"] }],
};

const c1 = coverage(
  "Requirements: Strong Python with Flask or FastAPI. React for UIs. PostgreSQL and RabbitMQ. Nice to have: Celery, Kubernetes.",
  RESUME,
);
ok("scopes to the required half", c1.scope === "required", c1.scope);
ok("does not ask for nice-to-have tools", !c1.asked.includes("Celery") && !c1.asked.includes("Kubernetes"), c1.asked.join(","));
ok("finds what the resume does say", c1.covered.includes("Python") && c1.covered.includes("React") && c1.covered.includes("PostgreSQL"));
ok("reports what it does not", c1.missing.includes("Flask") && c1.missing.includes("RabbitMQ"), c1.missing.join(","));

/* Word boundaries: the short names are the dangerous ones. */
ok("'Go' does not match 'going'", !coverage("We are going to ship.", RESUME).asked.includes("Go"));
ok("'R' does not match 'for'", !coverage("Build for the team.", RESUME).asked.includes("R"));
ok("'Go' does match a real mention", coverage("Backend services in Go and Python.", RESUME).asked.includes("Go"));

/* Spelling variants count as covered — the point is the skill, not the string. */
ok("K8s on a resume covers Kubernetes in a posting",
   coverage("Requirements: Kubernetes in production.", { skills: { Infra: "Docker, K8s" } }).covered.includes("Kubernetes"));
ok("node.js matches node", coverage("Requirements: Node.js services.", { skills: { L: "Node.js" } }).covered.includes("Node.js"));

/* Nothing to say is said as nothing, not as a perfect score. */
ok("a posting naming no tools reports none", coverage("We value curiosity and ownership.", RESUME).asked.length === 0);
ok("no line when nothing was asked", coverageLine(coverage("We value curiosity.", RESUME)) === null);
ok("empty description is safe", coverage("", RESUME).asked.length === 0);
ok("missing resume is safe", coverage("Requirements: Python.", null).missing.includes("Python"));

/* The flattener has to reach every string, or everything reads as a gap. */
ok("resumeText reaches nested bullets", resumeText(RESUME).includes("fastapi"));
ok("resumeText reaches skills", resumeText(RESUME).includes("postgresql"));

for (const f of failures) console.log(`  FAIL ${f}`);
console.log(`\n  ${pass} passed, ${fail} failed${fail ? ", SOME FAILED" : "   all green"}`);
if (fail) process.exitCode = 1;
