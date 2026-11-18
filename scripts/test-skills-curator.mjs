#!/usr/bin/env node
/**
 * The skills curator's guards. No model, no database, no network.
 *
 * The model call itself is not tested here — what is tested is everything that
 * stands between a model's answer and the page, because the curator's whole
 * justification is that its worst case is cosmetic rather than a lost keyword.
 */
import {
  buildCuratorInput,
  filterCuration,
  regroup,
} from "../src/skills-curator.js";

let pass = 0;
const fails = [];
const ok = (name, cond, extra) =>
  cond ? pass++ : fails.push(name + (extra ? ` — ${extra}` : ""));

const FAM = {
  "AI / LLM": "LangGraph, LangChain, MCP, multi-agent systems, RAG",
  "Cloud & DevOps": "AWS (EC2, S3, Lambda, API Gateway), Docker, Kubernetes, Linux",
  Languages: "Python, TypeScript, SQL",
};
const COMPOSED = {
  "Cloud & DevOps": "AWS (S3), Docker",
  Languages: "Python, TypeScript, SQL",
};
const CORE = { default: ["AWS", "Python", "TypeScript", "SQL"], ai: ["LangGraph", "RAG"] };

/* ---------------- buildCuratorInput ---------------- */
{
  const cats = buildCuratorInput({ job: {}, composedRows: COMPOSED, famRows: FAM, core: CORE, family: "swe" });
  const cloud = cats.find((c) => c.cat === "Cloud & DevOps");
  ok("every category is offered, even unused ones", cats.length === 3, cats.map((c) => c.cat).join(" | "));
  ok("a group's services are offered individually", cloud.available.includes("S3") && cloud.available.includes("API Gateway"));
  ok("the group head is offered too", cloud.available.includes("AWS"));
  ok("MUST_KEEP holds core", cloud.mustKeep.includes("AWS"));
  ok("MUST_KEEP holds what the composer already placed", cloud.mustKeep.includes("S3") && cloud.mustKeep.includes("Docker"));
  ok("MUST_KEEP excludes what neither earned", !cloud.mustKeep.includes("Kubernetes"), cloud.mustKeep.join(", "));
  ok("the raw bank row is carried for regrouping", cloud.bankValue.startsWith("AWS ("));

  // Per-family core must reach MUST_KEEP, or an ai resume can lose its AI row.
  const aiCats = buildCuratorInput({ job: {}, composedRows: {}, famRows: FAM, core: CORE, family: "ai" });
  const aiRow = aiCats.find((c) => c.cat === "AI / LLM");
  ok("a family's own core is MUST_KEEP for that family",
     aiRow.mustKeep.includes("LangGraph") && aiRow.mustKeep.includes("RAG"), aiRow.mustKeep.join(", "));
  const sweCats = buildCuratorInput({ job: {}, composedRows: {}, famRows: FAM, core: CORE, family: "swe" });
  ok("another family's core is NOT forced on swe",
     !sweCats.find((c) => c.cat === "AI / LLM").mustKeep.includes("LangGraph"));
}

/* ---------------- filterCuration: the guards ---------------- */
const cats = buildCuratorInput({ job: {}, composedRows: COMPOSED, famRows: FAM, core: CORE, family: "swe" });
const flat = (rows) => Object.values(rows || {}).join(" | ");

{
  // A model that invents a skill must not reach the page.
  const r = filterCuration({ rows: [{ category: "Cloud & DevOps", tokens: ["AWS", "S3", "Bedrock", "Terraform"] }] }, cats, COMPOSED);
  ok("an invented token is dropped", !/Bedrock|Terraform/.test(flat(r)), flat(r));
  ok("the real tokens survive alongside it", /AWS \(S3\)/.test(flat(r)), flat(r));
}
{
  const r = filterCuration({ rows: [{ category: "Backend & APIs", tokens: ["Python"] }] }, cats, COMPOSED);
  ok("an invented CATEGORY is dropped", !/Backend & APIs/.test(Object.keys(r || {}).join(" | ")), Object.keys(r || {}).join(" | "));
}
{
  // The guarantee: a dropped MUST_KEEP comes back.
  const r = filterCuration({ rows: [{ category: "Cloud & DevOps", tokens: ["Kubernetes"] }] }, cats, COMPOSED);
  const cloud = r["Cloud & DevOps"];
  ok("a dropped core token is RESTORED", /AWS/.test(cloud), cloud);
  ok("a dropped posting-match is RESTORED", /S3/.test(cloud) && /Docker/.test(cloud), cloud);
  ok("what the model added is kept too", /Kubernetes/.test(cloud), cloud);
}
{
  // A category the model omits entirely still renders its MUST_KEEP.
  const r = filterCuration({ rows: [{ category: "Cloud & DevOps", tokens: ["AWS", "S3", "Docker"] }] }, cats, COMPOSED);
  ok("an omitted category returns with its MUST_KEEP", "Languages" in r, Object.keys(r).join(" | "));
  ok("and with all of it", /Python/.test(r.Languages) && /SQL/.test(r.Languages), r.Languages);
}
{
  const r = filterCuration({ rows: [
    { category: "Languages", tokens: ["Python", "TypeScript", "SQL"] },
    { category: "Cloud & DevOps", tokens: ["AWS", "S3", "Docker"] },
  ] }, cats, COMPOSED);
  ok("the model's row order is kept", Object.keys(r)[0] === "Languages", Object.keys(r).join(" | "));
}
{
  const r = filterCuration({ rows: [
    { category: "Cloud & DevOps", tokens: ["AWS", "S3"] },
    { category: "cloud & devops", tokens: ["Kubernetes"] },
  ] }, cats, COMPOSED);
  ok("a duplicated category renders once", Object.keys(r).filter((k) => /cloud/i.test(k)).length === 1, Object.keys(r).join(" | "));
}
{
  const r = filterCuration({ rows: [{ category: "Cloud & DevOps", tokens: ["aws", "s3", "DOCKER"] }] }, cats, COMPOSED);
  ok("casing is corrected to the bank's spelling", /AWS \(S3\), Docker/.test(flat(r)), flat(r));
}
{
  ok("empty model output still yields the MUST_KEEP block", Boolean(filterCuration({ rows: [] }, cats, COMPOSED)));
  ok("null model output still yields the MUST_KEEP block", Boolean(filterCuration(null, cats, COMPOSED)));
  const r = filterCuration({ rows: [{ category: "Cloud & DevOps", tokens: [] }] }, cats, COMPOSED);
  ok("an empty token list falls back to MUST_KEEP", /AWS/.test(r["Cloud & DevOps"]), JSON.stringify(r));
}

/* ---------------- a group's children must be earned ---------------- */
{
  // The Amazon Connect case, 2026-11-17: the posting names "AWS" and no service
  // at all. The curator added "(CloudWatch)" and the review said the page showed
  // "almost no AWS depth beyond CloudWatch". Naming one incidental service where
  // none was asked for narrows the claim; a bare "AWS" is stronger.
  const bare = { "Cloud & DevOps": "AWS", Languages: "Python, TypeScript, SQL" };
  const bareCats = buildCuratorInput({ job: {}, composedRows: bare, famRows: FAM, core: CORE, family: "swe" });
  const r = filterCuration({ rows: [{ category: "Cloud & DevOps", tokens: ["AWS", "CloudWatch", "Docker"] }] }, bareCats, bare);
  const cloud = r["Cloud & DevOps"];
  ok("an unasked group CHILD is dropped", !/CloudWatch/.test(cloud), cloud);
  ok("the group head survives bare", /AWS/.test(cloud), cloud);
  ok("a non-group token can still be added", /Docker/.test(cloud), cloud);

  // When the posting DID ask, the child is MUST_KEEP and must survive.
  const asked = { "Cloud & DevOps": "AWS (S3)", Languages: "Python, TypeScript, SQL" };
  const askedCats = buildCuratorInput({ job: {}, composedRows: asked, famRows: FAM, core: CORE, family: "swe" });
  const r2 = filterCuration({ rows: [{ category: "Cloud & DevOps", tokens: ["AWS", "S3", "Lambda"] }] }, askedCats, asked);
  ok("an asked-for child survives", /S3/.test(r2["Cloud & DevOps"]), r2["Cloud & DevOps"]);
  ok("an unasked child is still dropped beside it", !/Lambda/.test(r2["Cloud & DevOps"]), r2["Cloud & DevOps"]);
}

/* ---------------- the budget leash ---------------- */
{
  // Measured 2026-11-17: unleashed, the curator padded every posting in the
  // queue past the cap (17 -> 28 tokens on one), taking whole rows it was not
  // asked for. The cap is enforced in code because in the prompt it is advice.
  const greedy = {
    rows: [
      { category: "Languages", tokens: ["Python", "TypeScript", "SQL"] },
      { category: "Cloud & DevOps", tokens: ["AWS", "EC2", "S3", "Lambda", "API Gateway", "Docker", "Kubernetes", "Linux"] },
      { category: "AI / LLM", tokens: ["LangGraph", "LangChain", "MCP", "multi-agent systems", "RAG"] },
    ],
  };
  const names = (rows) => Object.values(rows || {}).join(", ").split(",").map((x) => x.trim()).filter(Boolean).length;
  const unleashed = filterCuration(greedy, cats, COMPOSED);
  const leashed = filterCuration(greedy, cats, COMPOSED, 10);
  ok("without a budget the curator's padding stands", names(unleashed) > 10, String(names(unleashed)));
  ok("the budget is enforced", names(leashed) <= 10 + 4, String(names(leashed)));
  ok("trimming never drops a core token", /AWS/.test(Object.values(leashed).join(" ")), JSON.stringify(leashed));
  ok("trimming never drops a posting match", /S3/.test(Object.values(leashed).join(" ")) && /Docker/.test(Object.values(leashed).join(" ")), JSON.stringify(leashed));
  ok("trimming cuts the LAST rows first, keeping the curator's priority",
     Object.keys(leashed)[0] === "Languages", Object.keys(leashed).join(" | "));
  // MUST_KEEP alone may legitimately exceed a tiny budget.
  const tiny = filterCuration(greedy, cats, COMPOSED, 1);
  ok("a budget below MUST_KEEP does not lose MUST_KEEP",
     /AWS/.test(Object.values(tiny).join(" ")) && /Python/.test(Object.values(tiny).join(" ")), JSON.stringify(tiny));
}

/* ---------------- regroup ---------------- */
{
  const cloud = cats.find((c) => c.cat === "Cloud & DevOps");
  ok("flat names are regrouped under their head", regroup(["AWS", "S3", "Lambda"], cloud) === "AWS (S3, Lambda)", regroup(["AWS", "S3", "Lambda"], cloud));
  ok("a head with no children renders bare", regroup(["AWS", "Docker"], cloud) === "AWS, Docker", regroup(["AWS", "Docker"], cloud));
  ok("ungrouped tokens keep their place", /Docker/.test(regroup(["AWS", "S3", "Docker"], cloud)));
  ok("a child without its head still groups", regroup(["S3"], cloud) === "AWS (S3)", regroup(["S3"], cloud));
  ok("no bank row means a flat join", regroup(["A", "B"], { bankValue: "" }) === "A, B");
}

console.log(`\n  ${pass} passed, ${fails.length} failed`);
for (const f of fails) console.log(`  ✗ ${f}`);
console.log(fails.length ? "" : "  all green\n");
process.exit(fails.length ? 1 : 0);
