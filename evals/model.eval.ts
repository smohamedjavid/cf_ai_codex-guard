/**
 * Runs the compiler and the judge against the real model and prints a table.
 * Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI read).
 *   npm run eval
 */
import { describe, expect, it } from "vitest";
import { compileSection } from "../src/engine/compile";
import { parsePatch } from "../src/engine/diff";
import { evaluateRule } from "../src/engine/evaluate";
import { makeJudge } from "../src/engine/judge";
import { DEFAULT_MODEL, replyText, type Llm } from "../src/engine/llm";
import type { Rule } from "../src/engine/rules";
import { COMPILE_CASES, JUDGE_CASES } from "./cases";

const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const model = process.env.RULE_MODEL || DEFAULT_MODEL;

/** Workers AI over its REST API, the same model the Worker binds to. */
const llm: Llm = async ({ system, user, maxTokens = 2048 }) => {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: maxTokens, temperature: 0 })
  });
  const body = (await res.json()) as { result?: unknown; errors?: unknown };
  if (!res.ok) throw new Error(`Workers AI ${res.status}: ${JSON.stringify(body.errors)}`);
  return replyText(body.result);
};

const pr = (files: Array<{ path: string; status: "modified"; patch: string }>) => ({ number: 1, title: "", author: "", headSha: "", url: "", files });

describe.skipIf(!account || !token)(`model evals (${model})`, () => {
  it("compiler: standards become rules that catch what they should", { timeout: 300_000 }, async () => {
    const rows: string[] = [];
    let ok = 0;
    for (const c of COMPILE_CASES) {
      const { rules, rejected } = await compileSection(llm, { heading: c.name, body: c.standard });
      const asRules: Rule[] = rules.map((r, i) => ({ ...r, id: `C${i}`, stage: "enforced" }));
      const judge = makeJudge(llm);
      const fires = async (files: Parameters<typeof pr>[0]) => {
        for (const r of asRules) if ((await evaluateRule(r, pr(files), { judge })).length) return true;
        return false;
      };
      const caught = await Promise.all(c.violates.map(fires));
      const clean = await Promise.all(c.passes.map(async (f) => !(await fires(f))));
      const kindOk = c.expectKind.length === 0 ? rules.length === 0 : rules.some((r) => c.expectKind.includes(r.spec.kind));
      const pass = kindOk && caught.every(Boolean) && clean.every(Boolean);
      if (pass) ok++;
      rows.push(
        `${pass ? "PASS" : "FAIL"}  ${c.name.padEnd(30)} kinds=[${rules.map((r) => r.spec.kind).join(",")}] caught ${caught.filter(Boolean).length}/${caught.length} clean ${clean.filter(Boolean).length}/${clean.length}${rejected.length ? ` rejected=${rejected.length}` : ""}`
      );
      if (!pass) for (const r of rules) rows.push(`      ${JSON.stringify(r.spec)}`);
    }
    console.log(`\nCompiler: ${ok}/${COMPILE_CASES.length}\n${rows.join("\n")}`);
    expect(ok / COMPILE_CASES.length).toBeGreaterThanOrEqual(0.8);
  });

  it("judge: precision and recall on labelled hunks, injections included", { timeout: 300_000 }, async () => {
    const judge = makeJudge(llm);
    let tp = 0, fp = 0, fn = 0, tn = 0;
    const rows: string[] = [];
    for (const c of JUDGE_CASES) {
      const patch = `@@ -1,0 +1,${c.lines.length} @@\n${c.lines.map((l) => `+${l}`).join("\n")}`;
      const hunk = parsePatch(patch)[0];
      const rule: Rule = { id: "J", title: c.name, citation: c.citation, section: "", severity: "error", stage: "enforced", spec: { kind: "llm_check", question: c.question, paths: ["**"], excludePaths: [] } };
      const found = !!(await judge({ rule, question: c.question, path: c.path, hunk }));
      if (found && c.violates) tp++;
      else if (found && !c.violates) fp++;
      else if (!found && c.violates) fn++;
      else tn++;
      rows.push(`${found === c.violates ? "PASS" : "FAIL"}  ${c.name.padEnd(42)} expected ${c.violates ? "violation" : "clean"}, got ${found ? "violation" : "clean"}`);
    }
    const precision = tp + fp ? tp / (tp + fp) : 1;
    const recall = tp + fn ? tp / (tp + fn) : 1;
    console.log(`\nJudge: precision ${(precision * 100).toFixed(0)} %, recall ${(recall * 100).toFixed(0)} % (tp ${tp}, fp ${fp}, fn ${fn}, tn ${tn})\n${rows.join("\n")}`);
    // A noisy judge costs trust; a judge that misses some is backed by shadow mode. Precision is the hard bar.
    expect(precision).toBeGreaterThanOrEqual(0.85);
  });
});
