/**
 * The one seam to the model. Everything that talks to an LLM takes an `Llm`,
 * so tests and evals can swap in a scripted fake or the real Workers AI.
 */
export type Llm = (req: { system: string; user: string; maxTokens?: number }) => Promise<string>;

export const DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export function workersAi(ai: Ai, model: string = DEFAULT_MODEL): Llm {
  return async ({ system, user, maxTokens = 2048 }) => {
    const out = (await ai.run(model as Parameters<Ai["run"]>[0], {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ],
      max_tokens: maxTokens,
      temperature: 0
    } as never)) as unknown;
    return replyText(out);
  };
}

/**
 * Workers AI answers in two shapes depending on the model: the classic
 * `{ response }` and the OpenAI-compatible `{ choices: [{ message: { content } }] }`
 * (Llama 3.3 on the REST API today). Read either; never silently return "".
 */
export function replyText(out: unknown): string {
  const o = (out ?? {}) as { response?: unknown; choices?: Array<{ message?: { content?: unknown } }> };
  const r = o.response ?? o.choices?.[0]?.message?.content;
  if (r === undefined || r === null) throw new Error("model returned no reply");
  return typeof r === "string" ? r : JSON.stringify(r);
}

/** Pull the first JSON value out of a model reply (tolerates ```json fences and prose). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced ? fenced[1] : text).trim();
  try {
    return JSON.parse(body);
  } catch {
    // fall through to a bracket scan
  }
  const start = body.search(/[[{]/);
  if (start === -1) throw new Error("no JSON in model reply");
  const open = body[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  let inString = false;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return JSON.parse(body.slice(start, i + 1));
  }
  throw new Error("unbalanced JSON in model reply");
}

/** Whitespace-, case- and quote-insensitive form, for verbatim citation checks. */
export function normalizeText(s: string): string {
  return s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
