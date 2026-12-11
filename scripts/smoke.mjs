// End-to-end smoke test against a running dev server (works offline: no AI calls).
// Usage: node scripts/smoke.mjs [host] [owner/repo]
import { AgentClient } from "agents/client";

const host = process.argv[2] ?? "localhost:5199";
const repo = process.argv[3] ?? "cloudflare/workers-sdk";
const name = repo.toLowerCase().replace("/", "--");
let state;
const client = new AgentClient({ agent: "RepoGuard", name, host, onStateUpdate: (s) => (state = s) });
await new Promise((r) => client.addEventListener("open", r, { once: true }));
const call = (m, ...a) => client.call(m, a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wait = async (pred, label, ms = 240000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${label}`);
    await sleep(1000);
  }
};

await wait(() => state, "state");
if (!state.repo) await call("connectRepo", repo);
await call("setPolicy", { replayCount: 12 });
const codex = (await import("node:fs")).readFileSync(new URL("../examples/engineering-codex.md", import.meta.url), "utf8");
await call("importStandards", codex).catch(() => {});
await wait(() => state.compile.status !== "running", "compile");
console.log("compile:", state.compile.status, state.compile.message.slice(0, 80));

if (state.rules.length === 0) {
  const add = (title, citation, severity, spec) => call("addRule", { title, citation, severity, spec });
  await add("Changesets for package changes", "Every change to a package's source code ships with a changeset in `.changeset/`.", "error",
    { kind: "require_companion", when: ["packages/*/src/**"], require: [".changeset/*.md"], excludePaths: ["**/*.test.ts", "**/__tests__/**"] });
  await add("No focused tests", "Never commit a focused test such as `it.only` or `describe.only`.", "error",
    { kind: "forbid_pattern", pattern: "\\b(it|test|describe)\\.only\\(", paths: ["**/*.{test,spec}.{ts,tsx,js}"] });
  await add("No console.log in package source", "Package source uses the shared logger, never `console.log` directly.", "warning",
    { kind: "forbid_pattern", pattern: "console\\.log\\(", paths: ["packages/*/src/**"], excludePaths: ["**/*.test.ts", "**/__tests__/**"] });
  await add("No as any", "New code does not use `as any` to silence the type checker.", "warning",
    { kind: "forbid_pattern", pattern: "\\bas any\\b", paths: ["**/*.{ts,tsx}"] });
  await add("Reviewable PRs", "Keep pull requests reviewable: a single PR changes no more than 60 files, lockfiles and generated fixtures excluded.", "warning",
    { kind: "limit", metric: "files_per_pr", max: 60, paths: ["**"], excludePaths: ["**/pnpm-lock.yaml", "fixtures/**"] });
  // invented citation must be refused
  const bad = await add("Made up", "All functions are shorter than ten lines.", "error", { kind: "limit", metric: "files_per_pr", max: 3 }).then(() => "accepted", (e) => e.message);
  console.log("invented citation:", bad);
}
console.log("rules:", state.rules.map((r) => `${r.id}:${r.stage}`).join(" "));

const drafts = state.rules.filter((r) => r.stage === "draft").map((r) => r.id);
if (drafts.length) {
  await call("startReplay", drafts);
  await wait(() => state.runs[0]?.status !== "running", "replay");
  console.log("replay:", state.runs[0].status, state.runs[0].error ?? "", `${state.runs[0].done}/${state.runs[0].total}`);
}
for (const r of state.rules) console.log(` ${r.id} ${r.title}: fired ${r.evidence.prsFlagged}/${r.evidence.prsReplayed}, ${r.evidence.unlabeled} findings; gate: ${r.gate.reason}`);

// Label the first rule with findings, promote through the gate, try enforcing.
const target = state.rules.find((r) => r.evidence.unlabeled >= 1);
if (target) {
  const d = await call("getRuleDetail", target.id);
  for (const [i, h] of d.hits.slice(0, 6).entries()) await call("labelHit", h.id, i === 5 ? "noise" : "real");
  console.log(`labelled ${target.id}:`, state.rules.find((r) => r.id === target.id).precision);
  await call("promote", target.id, "shadow");
  const enforce = await call("promote", target.id, "enforced").then((r) => r.reason, (e) => "refused: " + e.message);
  console.log("enforce:", enforce);
  const x = await call("addException", { ruleId: target.id, paths: "packages/legacy/**", owner: "@api-team", reason: "Migrating legacy package this quarter", days: 14 });
  console.log("exception:", x);
  // skipping a stage must be refused
  const other = state.rules.find((r) => r.stage === "draft");
  if (other) console.log("skip stage:", await call("promote", other.id, "enforced").then(() => "allowed?!", (e) => "refused: " + e.message));
}
console.log("audit:", state.audit.slice(0, 6).map((a) => `${a.actor}: ${a.action}`).join(" | "));
client.close();
process.exit(0);
