/**
 * What the posting asks for by name, and whether the resume says it.
 *
 * This is the honest half of "resume SEO". Most large employers run a lexical
 * filter — the recruiter searches or facets on literal terms — so a resume
 * that says "K8s" where the req says "Kubernetes" is missing from that result
 * set no matter how well it reads. That is a search-ranking problem, and it is
 * worth measuring.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 *
 * It does not add anything. It reports a gap and stops. Filling the gap would
 * mean writing a skill Harsh may not have into a document that claims he does,
 * which is the exact failure verifyNoFabrication exists to prevent, and no
 * amount of keyword coverage is worth it. The output is for a human deciding
 * whether he already has a TRUE line that covers the term.
 *
 * It is also deliberately not a model call. The vocabulary below is a list, in
 * the same spirit as the screen's phrase lists: free, instant, inspectable, and
 * wrong in ways you can see and fix. A model would be better at synonyms and
 * worse at being accountable.
 *
 * REQUIRED, NOT PREFERRED
 *
 * Terms are read from the text BEFORE a nice-to-have marker, using the same
 * convention extractYoE settled on — a tool listed under "Nice to have" is not
 * a gap worth acting on. Falls back to the whole posting when no such marker
 * exists.
 */

/**
 * Terms worth matching: concrete, nameable technologies a filter would search
 * for. Each entry is [canonical, ...spellings that mean the same thing].
 *
 * Generic words are left out on purpose. "API", "cloud", "testing" and "agile"
 * appear in nearly every posting and nearly every resume, so reporting them
 * tells you nothing — the list is only useful if a miss is informative.
 */
const TERMS = [
  ["Python", "python"],
  ["Django", "django"],
  ["Flask", "flask"],
  ["FastAPI", "fastapi", "fast api"],
  ["TypeScript", "typescript", "ts"],
  ["JavaScript", "javascript", "es6"],
  ["React", "react", "react.js", "reactjs"],
  ["Next.js", "next.js", "nextjs"],
  ["Angular", "angular"],
  ["Vue", "vue", "vue.js"],
  ["Node.js", "node.js", "nodejs", "node"],
  ["Go", "golang"],
  ["Rust", "rust"],
  ["Java", "java"],
  ["C++", "c++"],
  ["C#", "c#", ".net", "asp.net"],
  ["Ruby", "ruby", "rails"],
  ["PHP", "php"],
  ["Scala", "scala"],
  ["Kotlin", "kotlin"],
  ["Swift", "swift"],
  ["PostgreSQL", "postgresql", "postgres"],
  ["MySQL", "mysql"],
  ["MongoDB", "mongodb", "mongo"],
  ["Redis", "redis"],
  ["Elasticsearch", "elasticsearch", "elastic search"],
  ["DynamoDB", "dynamodb"],
  ["Snowflake", "snowflake"],
  ["ClickHouse", "clickhouse"],
  ["Neo4j", "neo4j"],
  ["Kafka", "kafka"],
  ["RabbitMQ", "rabbitmq", "rabbit mq"],
  ["Celery", "celery"],
  ["Airflow", "airflow"],
  ["Flink", "flink"],
  ["Spark", "spark", "pyspark"],
  ["dbt", "dbt"],
  ["Databricks", "databricks"],
  ["Docker", "docker"],
  ["Kubernetes", "kubernetes", "k8s"],
  ["Terraform", "terraform"],
  ["AWS", "aws", "amazon web services"],
  ["GCP", "gcp", "google cloud"],
  ["Azure", "azure"],
  ["GraphQL", "graphql"],
  ["gRPC", "grpc"],
  ["REST", "rest api", "restful"],
  ["CI/CD", "ci/cd", "continuous integration"],
  ["GitHub Actions", "github actions"],
  ["Jenkins", "jenkins"],
  ["Datadog", "datadog"],
  ["Sentry", "sentry"],
  ["Splunk", "splunk"],
  ["OpenTelemetry", "opentelemetry", "open telemetry"],
  ["Grafana", "grafana"],
  ["Prometheus", "prometheus"],
  ["LangChain", "langchain"],
  ["LangGraph", "langgraph"],
  ["RAG", "retrieval-augmented generation", "retrieval augmented"],
  ["LLM", "large language model", "llms"],
  ["PyTorch", "pytorch"],
  ["TensorFlow", "tensorflow"],
  ["Pandas", "pandas"],
  ["Playwright", "playwright"],
  ["Jest", "jest"],
  ["Pytest", "pytest"],
  ["Tailwind", "tailwind"],
  ["Redux", "redux"],
  ["Supabase", "supabase"],
  ["Firebase", "firebase"],
  ["Salesforce", "salesforce"],
  ["Tableau", "tableau"],
  ["Power BI", "power bi", "powerbi"],
  ["R", "\\br\\b"],
];

const PREFERRED_MARKER =
  /\b(preferred qualifications|nice to have|nice-to-have|bonus points|preferred skills|additional or preferred|pluses|a plus:|preferred experience)\b/i;

const clean = (s) =>
  String(s || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();

/** Every string in a rendered resume, flattened — bullets, skills, headers. */
export function resumeText(rendered) {
  if (!rendered) return "";
  const parts = [];
  const walk = (v) => {
    if (v == null) return;
    if (typeof v === "string") parts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(rendered);
  return clean(parts.join(" "));
}

function mentions(haystack, spellings) {
  return spellings.some((sp) => {
    if (sp.startsWith("\\b")) return new RegExp(sp, "i").test(haystack);
    // Escaped, and bounded so "go" does not match "going" or "r" match "for".
    const esc = sp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9+#.])${esc}([^a-z0-9+#]|$)`, "i").test(haystack);
  });
}

/**
 * @returns {{asked: string[], covered: string[], missing: string[], scope: "required"|"whole"}}
 */
export function coverage(description, rendered) {
  const full = clean(description);
  if (!full) return { asked: [], covered: [], missing: [], scope: "whole" };

  const cut = full.search(PREFERRED_MARKER);
  const scope = cut > 0 ? "required" : "whole";
  const jd = cut > 0 ? full.slice(0, cut) : full;

  const rt = typeof rendered === "string" ? clean(rendered) : resumeText(rendered);

  const asked = [];
  const covered = [];
  const missing = [];
  for (const [canonical, ...spellings] of TERMS) {
    const all = [canonical.toLowerCase(), ...spellings];
    if (!mentions(jd, all)) continue;
    asked.push(canonical);
    (mentions(rt, all) ? covered : missing).push(canonical);
  }
  return { asked, covered, missing, scope };
}

/** One line for a terminal, or null when the posting named nothing to match. */
export function coverageLine(cov) {
  if (!cov.asked.length) return null;
  const pct = Math.round((cov.covered.length / cov.asked.length) * 100);
  const head = `  coverage: ${cov.covered.length}/${cov.asked.length} of the ${cov.scope === "required" ? "required" : "posting's"} named tools (${pct}%)`;
  if (!cov.missing.length) return head;
  return `${head}\n  not on the resume: ${cov.missing.join(", ")}`;
}
