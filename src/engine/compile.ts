import { extractJson, normalizeText, type Llm } from "./llm";
import { Severity, validateSpec, type RuleSpec } from "./rules";

/**
 * Standards (markdown) → candidate rules. The model proposes; this module
 * decides. A proposal is kept only if its citation appears word for word in
 * the section it came from and its spec validates (regexes included).
 */

export interface Section {
  heading: string;
  body: string;
}

export interface CompiledRule {
  title: string;
  citation: string;
  section: string;
  severity: Severity;
  spec: RuleSpec;
}

export interface Rejected {
  title: string;
  section: string;
  reason: string;
}

export function splitSections(markdown: string): Section[] {
  const sections: Section[] = [];
  let heading = "Standards";
  let lines: string[] = [];
  const flush = () => {
    const body = lines.join("\n").trim();
    if (body) sections.push({ heading, body });
    lines = [];
  };
  for (const line of markdown.split("\n")) {
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) {
      flush();
      heading = h[1].trim();
    } else {
      lines.push(line);
    }
  }
  flush();
  return sections;
}

export const COMPILE_SYSTEM = `You turn an engineering standards document into automated code-review rules.

Output ONLY a JSON array. Each element:
{"title": short imperative name,
 "citation": the EXACT sentence from the section that the rule enforces, copied character for character,
 "severity": "error" | "warning",
 "spec": one of the rule kinds below}

Rule kinds, in order of preference. Use the first one that can express the standard faithfully:
1. {"kind":"forbid_pattern","pattern":"<RE2 regex>","flags":"i" or "","paths":["<glob>"],"excludePaths":["<glob>"]}
   Matched against each ADDED line of a diff. Use for "never write X" standards.
2. {"kind":"require_companion","when":["<glob>"],"require":["<glob>"],"excludePaths":["<glob>"]}
   "If a file matching 'when' changes, a file matching 'require' must change in the same PR."
3. {"kind":"limit","metric":"added_lines_per_file"|"files_per_pr"|"added_lines_per_pr","max":<int>,"paths":["<glob>"],"excludePaths":["<glob>"]}
4. {"kind":"llm_check","question":"<yes/no question about one diff hunk; yes means the hunk violates the standard>","paths":["<glob>"],"excludePaths":["<glob>"]}
   Only when the standard needs judgement no regex can make.

Rules:
- Skip sentences that are advice, context or about process outside the code (meetings, ownership, incident reviews). Not every sentence is a rule.
- Globs use ** for any depth, e.g. "src/**/*.ts", "**/*.test.ts", "migrations/**".
- Exclude tests and fixtures from forbid_pattern when the standard is about production code.
- Keep regexes simple and specific. RE2 syntax: no lookahead, lookbehind or backreferences.
- Never invent a standard. If a section has nothing enforceable, return [].`;

const EXAMPLE = `Example section "Logging":
"Never log access tokens or API keys. Use the structured logger instead of console.log in services."
Example output:
[{"title":"No console.log in services","citation":"Use the structured logger instead of console.log in services.","severity":"warning","spec":{"kind":"forbid_pattern","pattern":"console\\\\.log\\\\(","flags":"","paths":["services/**"],"excludePaths":["**/*.test.*"]}},
 {"title":"Never log secrets","citation":"Never log access tokens or API keys.","severity":"error","spec":{"kind":"llm_check","question":"Does an added line write an access token, API key or other secret to a log?","paths":["**"],"excludePaths":["**/*.test.*"]}}]`;

export async function compileSection(
  llm: Llm,
  section: Section
): Promise<{ rules: CompiledRule[]; rejected: Rejected[] }> {
  const reply = await llm({
    system: COMPILE_SYSTEM,
    user: `${EXAMPLE}\n\nNow the real section.\nSection "${section.heading}":\n<standard>\n${section.body}\n</standard>`,
    maxTokens: 2048
  });

  let proposals: unknown;
  try {
    proposals = extractJson(reply);
  } catch (e) {
    return {
      rules: [],
      rejected: [{ title: "(whole section)", section: section.heading, reason: `Unreadable model reply: ${(e as Error).message}` }]
    };
  }
  if (!Array.isArray(proposals)) proposals = [proposals];

  const haystack = normalizeText(section.body);
  const rules: CompiledRule[] = [];
  const rejected: Rejected[] = [];

  for (const raw of proposals as Array<Record<string, unknown>>) {
    const title = String(raw?.title ?? "(untitled)").slice(0, 120);
    const citation = String(raw?.citation ?? "").trim();
    if (citation.length < 8 || !haystack.includes(normalizeText(citation))) {
      rejected.push({ title, section: section.heading, reason: "Its citation is not in the document, so it would be a standard the model made up." });
      continue;
    }
    const spec = validateSpec(raw?.spec);
    if (!spec.ok) {
      rejected.push({ title, section: section.heading, reason: `Invalid rule: ${spec.error}` });
      continue;
    }
    const severity = Severity.safeParse(raw?.severity);
    rules.push({
      title,
      citation,
      section: section.heading,
      severity: severity.success ? severity.data : "warning",
      spec: spec.spec
    });
  }
  return { rules, rejected };
}

export async function compileStandards(llm: Llm, markdown: string) {
  const sections = splitSections(markdown);
  const results = await Promise.all(sections.map((s) => compileSection(llm, s)));
  const seen = new Set<string>();
  const rules: CompiledRule[] = [];
  for (const r of results.flatMap((x) => x.rules)) {
    const key = normalizeText(r.citation) + JSON.stringify(r.spec);
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(r);
  }
  return { rules, rejected: results.flatMap((x) => x.rejected), sections: sections.length };
}
