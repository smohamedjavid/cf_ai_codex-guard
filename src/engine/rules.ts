import { RE2JS } from "re2js";
import picomatch from "picomatch";
import { z } from "zod";

/**
 * The rule language. Every rule is compiled from one sentence of the written
 * standards (`citation`), and the compiler is told to prefer the deterministic
 * kinds: they are exact, instant and free. `llm_check` is the fallback for
 * standards that need judgement.
 */

const glob = z.string().min(1).max(200);

export const ForbidPattern = z.object({
  kind: z.literal("forbid_pattern"),
  /** RE2 regex syntax (no lookaround, no backreferences), matched against each added line. */
  pattern: z.string().min(1).max(300),
  flags: z
    .string()
    .regex(/^[ims]*$/)
    .default(""),
  paths: z.array(glob).min(1).default(["**"]),
  excludePaths: z.array(glob).default([])
});

export const RequireCompanion = z.object({
  kind: z.literal("require_companion"),
  /** If any changed file matches one of these… */
  when: z.array(glob).min(1),
  /** …then at least one changed file must match one of these. */
  require: z.array(glob).min(1),
  /** Changed files that never trigger the rule (tests, fixtures, docs). */
  excludePaths: z.array(glob).default([])
});

export const Limit = z.object({
  kind: z.literal("limit"),
  metric: z.enum(["added_lines_per_file", "files_per_pr", "added_lines_per_pr"]),
  max: z.number().int().positive(),
  paths: z.array(glob).min(1).default(["**"]),
  excludePaths: z.array(glob).default([])
});

export const LlmCheck = z.object({
  kind: z.literal("llm_check"),
  /** A yes/no question about one hunk: "Does this code swallow an error?" */
  question: z.string().min(10).max(400),
  paths: z.array(glob).min(1).default(["**"]),
  excludePaths: z.array(glob).default([])
});

export const RuleSpec = z.discriminatedUnion("kind", [
  ForbidPattern,
  RequireCompanion,
  Limit,
  LlmCheck
]);
export type RuleSpec = z.infer<typeof RuleSpec>;

export const RuleStage = z.enum(["draft", "shadow", "enforced", "retired"]);
export type RuleStage = z.infer<typeof RuleStage>;

export const Severity = z.enum(["error", "warning"]);
export type Severity = z.infer<typeof Severity>;

export interface Rule {
  id: string;
  title: string;
  /** The exact sentence from the standards this rule enforces. */
  citation: string;
  /** The heading of the standards section it came from, for context. */
  section: string;
  severity: Severity;
  spec: RuleSpec;
  stage: RuleStage;
}

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged";
  /** Unified diff for the file, as GitHub returns it. Missing for binaries and very large diffs. */
  patch?: string;
  /** Lines added, as GitHub counts them: with no patch, > 0 means a text diff we were not given. */
  additions?: number;
}

export interface PullRequest {
  number: number;
  title: string;
  author: string;
  headSha: string;
  url: string;
  files: ChangedFile[];
  /** GitHub lists at most 3,000 files; a PR past that is never fully seen. */
  truncated?: boolean;
}

export interface Finding {
  ruleId: string;
  path: string;
  /** Line in the new file, when the finding points at one. */
  line?: number;
  /** The exact text that triggered the finding (an added line, or a summary). */
  evidence: string;
  message: string;
  /** The rule could not see everything it needed: a reviewer must confirm. Never counted as replay evidence. */
  incomplete?: true;
}

export interface Exception {
  id: string;
  ruleId: string;
  /** Glob of paths the exception covers. */
  paths: string;
  owner: string;
  reason: string;
  /** Epoch ms. */
  expiresAt: number;
  revokedAt?: number | null;
}

/**
 * Regex safety. Patterns are written by a model and run on text a PR author controls, so they run on RE2
 * (the RE2JS port), whose matching is linear in the input by construction: no pattern can backtrack.
 * RE2 has no lookaround or backreferences, so a pattern using them is refused when the rule is saved.
 */
export interface Pattern {
  test(text: string): boolean;
}

export function compilePattern(spec: z.infer<typeof ForbidPattern>): Pattern {
  let flags = 0;
  if (spec.flags.includes("i")) flags |= RE2JS.CASE_INSENSITIVE;
  if (spec.flags.includes("m")) flags |= RE2JS.MULTILINE;
  if (spec.flags.includes("s")) flags |= RE2JS.DOTALL;
  const re = RE2JS.compile(spec.pattern, flags);
  return { test: (text) => re.matcher(text).find() };
}

export function validateSpec(input: unknown): { ok: true; spec: RuleSpec } | { ok: false; error: string } {
  const parsed = RuleSpec.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  }
  if (parsed.data.kind === "forbid_pattern") {
    try {
      compilePattern(parsed.data);
    } catch (e) {
      return { ok: false, error: `pattern does not compile: ${(e as Error).message}` };
    }
  }
  if (parsed.data.kind === "require_companion") {
    // "Changing db/migrations/** requires a change to db/migrations/**" is met by the trigger itself,
    // so it can never fire. Refuse it rather than ship a rule that looks enforced and checks nothing.
    const { when, require } = parsed.data;
    // Only when a require glob covers a whole when glob is every trigger its own companion. A narrower
    // require ("src/**/*.ts" needs "src/**/*.test.ts") is a real rule and must pass.
    const selfMet = when.find((w) => require.some((r) => r === w || picomatch(r, { dot: true })(w)));
    if (selfMet) return { ok: false, error: `require_companion is met by its own trigger (${selfMet}); a companion must be a different file` };
  }
  return { ok: true, spec: parsed.data };
}

export function describeSpec(spec: RuleSpec): string {
  switch (spec.kind) {
    case "forbid_pattern":
      return `Added lines in ${spec.paths.join(", ")} must not match /${spec.pattern}/${spec.flags}`;
    case "require_companion":
      return `Changing ${spec.when.join(", ")} requires a change to ${spec.require.join(", ")}`;
    case "limit":
      return `${spec.metric.replaceAll("_", " ")} ≤ ${spec.max}`;
    case "llm_check":
      return `Judged per hunk: "${spec.question}"`;
  }
}
