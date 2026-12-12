/**
 * Workers AI (Llama 3.3, Dec 2026) streams every chunk in two shapes at once: the legacy top-level
 * `response` / `tool_calls` and the OpenAI-style `choices[0].delta`. workers-ai-provider@4.0.1
 * reads both, so text arrives doubled ("TheThe") and tool arguments become garbled JSON (in
 * practice `{}`), which breaks every chat tool that takes arguments.
 *
 * This wraps the AI binding and, in any chunk that carries `choices[0].delta`, drops the legacy
 * copies. Chunks in only one shape pass untouched. Remove once the provider dedupes upstream.
 */
export function withDedupedStream(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop !== "run" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        const out = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        return out instanceof ReadableStream ? out.pipeThrough(dedupeStreamShapes()) : out;
      };
    }
  });
}

export function dedupeStreamShapes(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const fix = (raw: string) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.startsWith("data:")) return line;
    const body = line.slice(5).trim();
    if (!body.startsWith("{")) return line; // "[DONE]" and keep-alives pass through
    try {
      const chunk = JSON.parse(body) as { response?: unknown; tool_calls?: unknown; choices?: Array<{ delta?: { content?: unknown; tool_calls?: unknown } }> };
      const delta = chunk.choices?.[0]?.delta;
      let changed = false;
      // Drop a legacy copy only when the delta carries the same thing; otherwise it is the only copy.
      if (chunk.response !== undefined && typeof delta?.content === "string" && delta.content !== "") (delete chunk.response, (changed = true));
      if (chunk.tool_calls !== undefined && Array.isArray(delta?.tool_calls)) (delete chunk.tool_calls, (changed = true));
      return changed ? `data: ${JSON.stringify(chunk)}` : line;
    } catch {
      return line;
    }
  };
  return new TransformStream({
    transform(bytes, controller) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (lines.length) controller.enqueue(encoder.encode(lines.map(fix).join("\n") + "\n"));
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) controller.enqueue(encoder.encode(fix(buffer)));
    }
  });
}
