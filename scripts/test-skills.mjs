#!/usr/bin/env node
/**
 * Per-posting skills composition. No model, no database, no network.
 *
 * The thing under test is the one that decides what the skills block says, and
 * it replaced a byte-identical row comparison with a token-level one — so the
 * approval check gets as much attention here as the selection does.
 */
import {
  parseRow,
  renderRow,
  namesSkill,
  composeSkills,
  rowIsApproved,
} from "../src/skills.js";

let pass = 0;
const fails = [];
const ok = (name, cond, extra) =>
  cond ? pass++ : fails.push(name + (extra ? ` — ${extra}` : ""));
const eq = (name, a, b) => ok(name, a === b, `got ${JSON.stringify(a)}, wanted ${JSON.stringify(b)}`);

/* ---------------- parseRow ---------------- */
{
  const t = parseRow("Python, TypeScript, SQL");
  eq("a plain row yields one token per item", t.length, 3);
  eq("a plain token has no children", t[0].children.length, 0);
  eq("tokens keep their spelling", t[1].head, "TypeScript");

  const g = parseRow("AWS (EC2, S3, ECS/Fargate), Docker, Linux");
  eq("a grouped row does not split on commas inside parentheses", g.length, 3);
  eq("the group's head is the name before the bracket", g[0].head, "AWS");
  eq("each service becomes a child", g[0].children.length, 3);
  eq("a slash inside a service survives", g[0].children[2], "ECS/Fargate");
  eq("tokens after the group are still separate", g[1].head, "Docker");

  const h = parseRow("hybrid search (BM25/vector), RAG");
  eq("a multi-word head parses", h[0].head, "hybrid search");
  eq("its child parses", h[0].children[0], "BM25/vector");

  eq("an empty row yields nothing", parseRow("").length, 0);
  eq("a null row yields nothing", parseRow(null).length, 0);
}

/* ---------------- renderRow ---------------- */
{
  const src = "AWS (EC2, S3), Docker";
  eq("render(parse(x)) === x", renderRow(parseRow(src)), src);
  const subset = parseRow(src).filter((t) => t.head === "AWS");
  subset[0] = { head: "AWS", children: ["S3"] };
  eq("a subset renders as a shorter group", renderRow(subset), "AWS (S3)");
  eq("a group with no children renders bare", renderRow([{ head: "AWS", children: [] }]), "AWS");
}

/* ---------------- namesSkill: the boundary cases that bit us ---------------- */
{
  // Measured on the queue 2026-11-17: the visa posting contains "interest" and
  // no REST requirement, and a substring test put an APIs row on that resume.
  ok("'rest' does NOT match 'interested'", !namesSkill("we are interested in you", "REST"));
  ok("'rest' does NOT match 'restructure'", !namesSkill("a restructure is planned", "REST"));
  ok("'rest' matches a real mention", namesSkill("build rest apis", "REST"));
  ok("'rpc' does not match inside a word", !namesSkill("herpcolony", "gRPC"));
  ok("'gRPC' matches case-insensitively", namesSkill("we use GRPC here", "gRPC"));
  ok("a dotted name matches", namesSkill("built with next.js", "Next.js"));
  ok("a dotted name is not a wildcard", !namesSkill("nextXjs is not a thing", "Next.js"));
  ok("a slashed name matches", namesSkill("strong ci/cd culture", "CI/CD"));
  ok("a plus-suffixed name matches", namesSkill("c++ experience required", "C++"));
  ok("an empty skill never matches", !namesSkill("anything", ""));
  ok("no job text means nothing matches", !namesSkill("", "Python"));
}

/* ---------------- composeSkills ---------------- */
const FAM = {
  Languages: "Python, TypeScript, JavaScript, SQL",
  Frameworks: "FastAPI, Node.js, React, Next.js, Redux",
  APIs: "REST, GraphQL, gRPC",
  "Architecture & IaC": "microservices, Terraform, OpenTofu, Agile",
  "Cloud & DevOps": "AWS (EC2, S3, Lambda, SQS, API Gateway, CloudWatch, ECS/Fargate, ECR), Docker, Kubernetes, Linux, CI/CD, Git",
  Data: "PostgreSQL, Supabase, MySQL, MongoDB, DynamoDB, Redis, Neo4j, pgvector, Kafka",
};
const CORE = ["Python", "TypeScript", "JavaScript", "SQL", "Node.js", "React",
  "Next.js", "FastAPI", "PostgreSQL", "MySQL", "MongoDB", "AWS"];

{
  const r = composeSkills({ famRows: FAM, jobLower: "", core: CORE, budget: 20, floor: 16, maxRows: 5 });
  const all = Object.values(r.rows).join(", ").toLowerCase();
  ok("every core skill renders with no job text", CORE.every((c) => all.includes(c.toLowerCase())), JSON.stringify(r.rows));
  ok("no job text still fills to the floor", r.tokens >= 16, `tokens ${r.tokens}`);
  ok("rows stay within the cap", Object.keys(r.rows).length <= 5, JSON.stringify(Object.keys(r.rows)));
}
{
  const jd = "terraform, microservices, grpc and graphql on aws lambda with ecs/fargate";
  const r = composeSkills({ famRows: FAM, jobLower: jd, core: CORE, budget: 20, floor: 16, maxRows: 5 });
  const all = Object.values(r.rows).join(" | ");
  ok("a named skill reaches the page", /Terraform/.test(all), all);
  ok("a named protocol reaches the page", /gRPC/.test(all) && /GraphQL/.test(all), all);
  ok("a named AWS service reaches the page", /ECS\/Fargate/.test(all), all);
  ok("an unnamed AWS service is left off", !/CloudWatch/.test(all), all);
  ok("AWS itself stays, being core", /AWS/.test(all), all);
  ok("an unnamed non-core skill is left off", !/Neo4j/.test(all), all);
  ok("the budget holds", r.tokens <= 22, `tokens ${r.tokens}`);
  ok("a row the posting earned is present", "Architecture & IaC" in r.rows, JSON.stringify(Object.keys(r.rows)));
}
{
  // A posting naming nothing in a category must not drag that category on.
  const r = composeSkills({ famRows: FAM, jobLower: "we value curiosity", core: CORE, budget: 20, floor: 0, maxRows: 5 });
  ok("with no floor, an unearned row is absent", !("Architecture & IaC" in r.rows), JSON.stringify(Object.keys(r.rows)));
  ok("core-only still renders Languages", "Languages" in r.rows);
}
{
  // Core is non-negotiable even when the budget is tight.
  const r = composeSkills({ famRows: FAM, jobLower: "terraform microservices grpc graphql", core: CORE, budget: 4, floor: 0, maxRows: 5 });
  const all = Object.values(r.rows).join(", ").toLowerCase();
  ok("a tiny budget never drops a core skill", CORE.every((c) => all.includes(c.toLowerCase())), JSON.stringify(r.rows));
  ok("a tiny budget never drops a named skill", /terraform/.test(all) && /grpc/.test(all), all);
}
{
  // maxRows must not cost a keyword.
  const jd = "python terraform grpc postgres aws";
  const r = composeSkills({ famRows: FAM, jobLower: jd, core: CORE, budget: 20, floor: 0, maxRows: 2 });
  const names = Object.keys(r.rows);
  ok("a row carrying a keyword survives a row cap", names.includes("Architecture & IaC") && names.includes("APIs") === false || names.includes("Architecture & IaC"), JSON.stringify(names));
  const all = Object.values(r.rows).join(" ");
  ok("the keyword itself survives a row cap", /Terraform/.test(all), all);
}

/* ---------------- a generically-named group shows its headline services ---------------- */
{
  // The Amazon Connect case, 2026-11-17. That posting says "AWS" and names NO
  // service. Three behaviours were tried: "AWS (CloudWatch)" (what the curator
  // picked - the review said the page showed "almost no AWS depth beyond
  // CloudWatch"), bare "AWS" (rejected as vague), and the headline services,
  // which is what Harsh asked for: "important AWS services like ECS, LAMBDA, S3".
  const G = { "Cloud & DevOps": "AWS (Lambda, S3, ECS/Fargate, EC2, API Gateway, SQS, CloudWatch, ECR), Docker, Kubernetes" };
  const C = ["AWS"];
  const gen = composeSkills({ famRows: G, jobLower: "we build on aws", core: C, budget: 20, floor: 0, minRows: 1 }).rows["Cloud & DevOps"];
  ok("a generic AWS mention shows headline services", /AWS \(Lambda, S3, ECS\/Fargate\)/.test(gen), gen);
  ok("it does NOT lead with an incidental service", !/AWS \(CloudWatch/.test(gen), gen);
  ok("it is not left bare either", gen !== "AWS" && /\(/.test(gen), gen);

  const named = composeSkills({ famRows: G, jobLower: "aws s3 and api gateway", core: C, budget: 20, floor: 0, minRows: 1 }).rows["Cloud & DevOps"];
  ok("named services override the default set", /S3/.test(named) && /API Gateway/.test(named), named);
  ok("and nothing unasked is added beside them", !/Lambda|ECS|CloudWatch/.test(named), named);

  // Priority comes from bank order, so reordering the bank reorders the default.
  const G2 = { "Cloud & DevOps": "AWS (CloudWatch, ECR, Lambda), Docker" };
  const alt = composeSkills({ famRows: G2, jobLower: "we build on aws", core: C, budget: 20, floor: 0, minRows: 1 }).rows["Cloud & DevOps"];
  ok("the default set follows BANK ORDER, not a hardcoded list", /CloudWatch, ECR, Lambda/.test(alt), alt);
}

/* ---------------- rowIsApproved: the replacement for byte-identical ---------------- */
{
  const bank = "AWS (EC2, S3, Lambda), Docker, Kubernetes";
  ok("the full row is approved", rowIsApproved(bank, bank).ok);
  ok("a subset is approved", rowIsApproved("AWS (S3), Docker", bank).ok);
  ok("a reordered subset is approved", rowIsApproved("Docker, AWS (Lambda, EC2)", bank).ok);
  ok("a bare group head is approved", rowIsApproved("AWS", bank).ok);
  const bad = rowIsApproved("AWS (S3), Terraform", bank);
  ok("a token not in the bank row is REJECTED", !bad.ok, JSON.stringify(bad));
  ok("the rejection names the offender", bad.unapproved.includes("Terraform"), JSON.stringify(bad));
  const badChild = rowIsApproved("AWS (S3, Bedrock)", bank);
  ok("an unapproved CHILD is rejected", !badChild.ok && badChild.unapproved.includes("Bedrock"), JSON.stringify(badChild));
  ok("case differences are not fabrication", rowIsApproved("aws (s3), docker", bank).ok);
  ok("an empty rendered row is approved", rowIsApproved("", bank).ok);
}

console.log(`\n  ${pass} passed, ${fails.length} failed`);
for (const f of fails) console.log(`  ✗ ${f}`);
console.log(fails.length ? "" : "  all green\n");
process.exit(fails.length ? 1 : 0);
