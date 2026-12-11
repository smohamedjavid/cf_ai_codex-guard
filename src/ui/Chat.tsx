import { useEffect, useRef, useState } from "react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { Streamdown } from "streamdown";

const TOOL_LABELS: Record<string, string> = {
  explainRule: "Looked up a rule",
  explainCheck: "Looked up a PR check",
  noisiestRules: "Ranked rules by noise",
  runCheck: "Started a PR check",
  replayRules: "Started a replay",
  promoteRule: "Move a rule",
  grantException: "Grant an exception",
  draftRule: "Draft a rule"
};

const SUGGESTIONS = ["Which rules are closest to being enforced?", "Which rules are noisiest?", "Why would R1 block a PR?"];

type ChatAgent = Parameters<typeof useAgentChat>[0]["agent"];


/**
 * The model reads PR content, so its reply can carry injected markdown. A remote image or link would
 * leak data the moment it renders; only links into GitHub survive, and images never load.
 */
function safeUrl(url: string, key: string): string | null {
  if (key === "src") return null;
  return /^https:\/\/github\.com\//.test(url) ? url : null;
}

export function Chat({ agent }: { agent: ChatAgent }) {
  const { messages, sendMessage, addToolApprovalResponse, clearHistory, status, stop } = useAgentChat({ agent, experimental_throttle: 80 });
  const [input, setInput] = useState("");
  const end = useRef<HTMLDivElement>(null);
  const busy = status === "streaming" || status === "submitted";

  useEffect(() => {
    end.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const send = (text: string) => {
    if (!text.trim() || busy) return;
    sendMessage({ role: "user", parts: [{ type: "text", text }] });
    setInput("");
  };

  return (
    <aside className="flex h-full w-[380px] shrink-0 flex-col border-l border-line bg-card" aria-label="Chat with Codex Guard">
      <header className="flex items-center justify-between border-b border-line px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold">Ask Codex Guard</h2>
          <p className="text-xs text-muted">Changes wait for your approval.</p>
        </div>
        {messages.length > 0 && (
          <button className="text-xs text-muted hover:text-ink" onClick={clearHistory}>
            Clear
          </button>
        )}
      </header>

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {messages.length === 0 && (
          <div className="space-y-2 pt-6">
            <p className="text-sm text-muted">Ask about a rule, a PR or the evidence. Try:</p>
            {SUGGESTIONS.map((s) => (
              <button key={s} onClick={() => send(s)} className="block w-full rounded-md border border-line px-3 py-2 text-left text-sm hover:border-ink">
                {s}
              </button>
            ))}
          </div>
        )}
        {messages.map((m) => (
          <Message key={m.id} message={m} onApproval={addToolApprovalResponse} />
        ))}
        {busy && <p className="text-xs text-faint">Thinking…</p>}
        <div ref={end} />
      </div>

      <form
        className="border-t border-line p-3"
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
      >
        <div className="flex items-end gap-2 rounded-md border border-line px-3 py-2 focus-within:border-ink">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send(input);
              }
            }}
            rows={2}
            placeholder="Exempt legacy/ from R4 for 30 days…"
            className="flex-1 resize-none bg-transparent text-sm outline-none placeholder:text-faint"
            aria-label="Message"
          />
          {busy ? (
            <button type="button" onClick={stop} className="text-xs font-medium text-muted">
              Stop
            </button>
          ) : (
            <button type="submit" className="rounded bg-ink px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40" disabled={!input.trim()}>
              Send
            </button>
          )}
        </div>
      </form>
    </aside>
  );
}

function Message({ message, onApproval }: { message: UIMessage; onApproval: (r: { id: string; approved: boolean }) => void }) {
  const mine = message.role === "user";
  return (
    <div className={mine ? "flex justify-end" : "space-y-2"}>
      {message.parts.map((part, i) => {
        if (part.type === "text") {
          return mine ? (
            <p key={i} className="max-w-[85%] rounded-lg bg-ink px-3 py-2 text-sm text-white">
              {part.text}
            </p>
          ) : (
            <div key={i} className="prose-sm text-sm leading-relaxed [&_code]:font-mono [&_code]:text-[12px]">
              <Streamdown urlTransform={safeUrl} components={{ img: () => null }}>
                    {part.text}
                  </Streamdown>
            </div>
          );
        }
        if (isToolUIPart(part)) return <ToolPart key={i} part={part} onApproval={onApproval} />;
        return null;
      })}
    </div>
  );
}

function ToolPart({ part, onApproval }: { part: UIMessage["parts"][number]; onApproval: (r: { id: string; approved: boolean }) => void }) {
  if (!isToolUIPart(part)) return null;
  const name = getToolName(part);
  const label = TOOL_LABELS[name] ?? name;

  if ("approval" in part && part.state === "approval-requested") {
    const id = (part.approval as { id?: string })?.id;
    return (
      <div className="rounded-md border-2 border-enforced/60 p-3">
        <p className="text-sm font-semibold">{label}?</p>
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-muted">{JSON.stringify(part.input, null, 2)}</pre>
        <div className="mt-3 flex gap-2">
          <button className="rounded bg-ink px-3 py-1.5 text-xs font-semibold text-white" onClick={() => id && onApproval({ id, approved: true })}>
            Approve
          </button>
          <button className="rounded border border-line px-3 py-1.5 text-xs font-semibold" onClick={() => id && onApproval({ id, approved: false })}>
            Reject
          </button>
        </div>
      </div>
    );
  }

  const done = part.state === "output-available";
  const denied = part.state === "output-denied";
  const failed = part.state === "output-error";
  const output = done ? (part.output as { ok?: boolean; error?: string } | undefined) : undefined;
  return (
    <details className="rounded-md border border-line px-3 py-2 text-xs text-muted">
      <summary className="cursor-pointer select-none">
        {label}
        {denied ? " (rejected)" : failed || output?.ok === false ? " (failed)" : done ? "" : "…"}
      </summary>
      {output?.error && <p className="mt-1 text-noise">{output.error}</p>}
      <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px]">{JSON.stringify(done ? part.output : part.input, null, 2)}</pre>
    </details>
  );
}
