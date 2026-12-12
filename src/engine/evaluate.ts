import picomatch from "picomatch";
import { addedLines, parsePatch, type Hunk } from "./diff";
import { compilePattern, type Exception, type Pattern, type Finding, type PullRequest, type Rule } from "./rules";

/**
 * Evaluate rules against one PR. Pure apart from the injected judge, so the
 * same code runs in the PR check, in a replay over history, and in tests.
 */

export interface JudgeInput {
  rule: Rule;
  question: string;
  path: string;
  hunk: Hunk;
}

/** Returns a finding only when the judge quoted a line that exists in the hunk. */
export type Judge = (input: JudgeInput) => Promise<Finding | null>;

export interface EvaluateOptions {
  judge?: Judge;
  /** Cap on llm_check calls per PR, so one giant PR can't run up a bill. */
  maxJudgeCalls?: number;
  /**
   * True when an active exception already waives this rule on this file. Such files are skipped before
   * they can use up the findings cap or the judge budget, so waived noise can't hide a real violation.
   */
  waived?: (ruleId: string, path: string) => boolean;
}

const matcherCache = new Map<string, (p: string) => boolean>();
function matcher(globs: string[]): (p: string) => boolean {
  const key = globs.join("\u0000");
  let m = matcherCache.get(key);
  if (!m) {
    m = picomatch(globs, { dot: true });
    matcherCache.set(key, m);
  }
  return m;
}

function inScope(path: string, paths: string[], exclude: string[] = []): boolean {
  return matcher(paths)(path) && !(exclude.length > 0 && matcher(exclude)(path));
}

const live = (f: { status: string }) => f.status !== "removed";

/** Per rule, per PR. Enough to make the point; keeps workflow step output small. */
export const MAX_FINDINGS_PER_RULE = 50;

/** Characters one pattern rule may scan per PR. Deterministic (Workers freeze the clock during CPU work). */
export const MAX_SCAN_CHARS_PER_RULE = 5_000_000;

/** "Could not see everything": counts as a finding on a live PR, never as replay evidence. */
function incomplete(rule: Rule, why: string): Finding {
  return { ruleId: rule.id, path: "", evidence: why, message: `${rule.title}: not fully checked. A reviewer must confirm this standard.`, incomplete: true };
}

/** Lines a file adds. With no patch (too large to send), GitHub's own count, so a big file can't slip under a limit. */
function addedCount(f: { patch?: string; additions?: number }): number {
  return f.patch ? addedLines(f.patch).length : (f.additions ?? 0);
}

/** In-scope text files GitHub sent without a diff (too large): the rule never saw them. */
function unseen(pr: PullRequest, paths: string[], exclude: string[]): string[] {
  return pr.files.filter((f) => f.status !== "removed" && !f.patch && (f.additions ?? 0) > 0 && inScope(f.path, paths, exclude)).map((f) => f.path);
}

export async function evaluateRule(
  rule: Rule,
  pr: PullRequest,
  opts: EvaluateOptions & { judgeBudget?: { left: number } } = {}
): Promise<Finding[]> {
  const spec = rule.spec;
  const findings: Finding[] = [];
  if (pr.truncated) findings.push(incomplete(rule, "This PR has more than 3,000 files; GitHub does not list the rest."));

  switch (spec.kind) {
    case "forbid_pattern": {
      let re: Pattern;
      try {
        re = compilePattern(spec);
      } catch (e) {
        // A stored pattern RE2 can't compile (e.g. saved by an earlier build). Fail closed and say why:
        // an enforced rule that can't run must not pass silently. Editing the pattern fixes it.
        return [{ ruleId: rule.id, path: "", evidence: (e as Error).message, message: `${rule.title}: this rule could not run. Edit its pattern.`, incomplete: true }];
      }
      let scanned = 0;
      for (const file of pr.files.filter(live)) {
        if (!inScope(file.path, spec.paths, spec.excludePaths) || opts.waived?.(rule.id, file.path)) continue;
        for (const added of addedLines(file.patch)) {
          if (findings.length >= MAX_FINDINGS_PER_RULE) {
            findings.push(incomplete(rule, `Stopped at ${MAX_FINDINGS_PER_RULE} findings; the rest of the PR was not checked.`));
            return findings;
          }
          const line = added.full ?? added.text;
          scanned += line.length;
          if (scanned > MAX_SCAN_CHARS_PER_RULE) {
            findings.push(incomplete(rule, `Stopped after scanning ${MAX_SCAN_CHARS_PER_RULE.toLocaleString("en")} characters of added code.`));
            return findings;
          }
          if (re.test(line)) {
            findings.push({
              ruleId: rule.id,
              path: file.path,
              line: added.line,
              evidence: added.text.trim(),
              message: rule.title
            });
          }
        }
      }
      const missing = unseen(pr, spec.paths, spec.excludePaths);
      if (missing.length) findings.push(incomplete(rule, `GitHub sent no diff for ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}.`));
      break;
    }

    case "require_companion": {
      // Deleting a file neither triggers the rule nor counts as the companion it asks for.
      const changed = pr.files.filter(live).map((f) => f.path);
      const triggers = changed.filter((p) => inScope(p, spec.when, spec.excludePaths));
      if (triggers.length > 0 && !changed.some((p) => inScope(p, spec.require))) {
        findings.push({
          ruleId: rule.id,
          path: "",
          evidence: `Changed ${triggers.join(", ")} with no change matching ${spec.require.join(", ")}`,
          message: rule.title
        });
      }
      break;
    }

    case "limit": {
      const files = pr.files.filter((f) => inScope(f.path, spec.paths, spec.excludePaths));
      if (spec.metric === "files_per_pr") {
        if (files.length > spec.max) {
          findings.push({
            ruleId: rule.id,
            path: "",
            evidence: `${files.length} files changed (limit ${spec.max})`,
            message: rule.title
          });
        }
      } else if (spec.metric === "added_lines_per_pr") {
        const total = files.reduce((n, f) => n + addedCount(f), 0);
        if (total > spec.max) {
          findings.push({
            ruleId: rule.id,
            path: "",
            evidence: `${total} lines added (limit ${spec.max})`,
            message: rule.title
          });
        }
      } else {
        for (const f of files.filter(live)) {
          if (opts.waived?.(rule.id, f.path)) continue;
          if (findings.length >= MAX_FINDINGS_PER_RULE) {
            findings.push(incomplete(rule, `Stopped at ${MAX_FINDINGS_PER_RULE} findings; the rest of the PR was not checked.`));
            break;
          }
          const n = addedCount(f);
          if (n > spec.max) {
            findings.push({
              ruleId: rule.id,
              path: f.path,
              evidence: `${n} lines added to this file (limit ${spec.max})`,
              message: rule.title
            });
          }
        }
      }
      break;
    }

    case "llm_check": {
      if (!opts.judge) break;
      const budget = opts.judgeBudget ?? { left: opts.maxJudgeCalls ?? 40 };
      let skipped = 0;
      let failed = 0;
      for (const file of pr.files.filter(live)) {
        if (!inScope(file.path, spec.paths, spec.excludePaths) || opts.waived?.(rule.id, file.path)) continue;
        for (const hunk of parsePatch(file.patch)) {
          if (hunk.added.length === 0) continue;
          if (budget.left <= 0 || findings.length >= MAX_FINDINGS_PER_RULE) {
            skipped++;
            continue;
          }
          budget.left--;
          const input = { rule, question: spec.question, path: file.path, hunk };
          try {
            const f = await opts.judge(input).catch(() => opts.judge!(input)); // one retry for a transient blip
            if (f) findings.push(f);
          } catch {
            failed++; // the model errored twice: this change was not judged, which is not a pass
          }
        }
      }
      // Out of judge calls is "not checked", not "passed".
      // Always, even next to real findings: those may be waived, the unjudged changes can't be.
      if (failed) findings.push(incomplete(rule, `${failed} change${failed === 1 ? "" : "s"} not judged: the model did not answer.`));
      if (skipped) findings.push(incomplete(rule, `${skipped} change${skipped === 1 ? "" : "s"} not judged: this PR exceeded the per-PR judge budget or the findings cap.`));
      const missing = unseen(pr, spec.paths, spec.excludePaths);
      if (missing.length) findings.push(incomplete(rule, `GitHub sent no diff for ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}.`));
      break;
    }
  }
  return findings;
}

/** "a/**, b/**" is two globs. */
export function exceptionGlobs(paths: string): string[] {
  const globs = paths.split(",").map((p) => p.trim()).filter(Boolean);
  return globs.length ? globs : ["**"];
}

export function activeExceptions(exceptions: Exception[], now: number): Exception[] {
  return exceptions.filter((e) => !e.revokedAt && e.expiresAt > now);
}

/** Splits findings into the ones that stand and the ones an exception waives. */
export function applyExceptions(
  findings: Finding[],
  exceptions: Exception[],
  now: number
): { standing: Finding[]; waived: Array<Finding & { exceptionId: string }> } {
  const active = activeExceptions(exceptions, now);
  const standing: Finding[] = [];
  const waived: Array<Finding & { exceptionId: string }> = [];
  for (const f of findings) {
    // A PR-wide finding (no path) is waived only by an exception that covers every path.
    const ex = active.find((e) => {
      if (e.ruleId !== f.ruleId) return false;
      const globs = exceptionGlobs(e.paths);
      return f.path ? matcher(globs)(f.path) : globs.includes("**");
    });
    if (ex) waived.push({ ...f, exceptionId: ex.id });
    else standing.push(f);
  }
  return { standing, waived };
}

export function judgeShare(rules: Rule[], total: number): number {
  const judged = rules.filter((r) => r.spec.kind === "llm_check").length;
  return judged ? Math.max(1, Math.floor(total / judged)) : total;
}

export async function evaluatePullRequest(
  rules: Rule[],
  pr: PullRequest,
  exceptions: Exception[],
  now: number,
  opts: EvaluateOptions = {}
) {
  // Each llm_check rule gets its own equal share, so one rule can't starve the others.
  const share = judgeShare(rules, opts.maxJudgeCalls ?? 40);
  const active = activeExceptions(exceptions, now);
  const waived = (ruleId: string, path: string) =>
    active.some((e) => e.ruleId === ruleId && matcher(exceptionGlobs(e.paths))(path));
  const all: Finding[] = [];
  for (const rule of rules) {
    all.push(...(await evaluateRule(rule, pr, { ...opts, waived, judgeBudget: { left: share } })));
  }
  return applyExceptions(all, exceptions, now);
}
