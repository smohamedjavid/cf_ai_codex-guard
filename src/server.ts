import { getAgentByName, routeAgentRequest } from "agents";
import { authorize } from "./auth";
import { verifyWebhook } from "./github";
import { agentNameFor } from "./shared";

export { RepoGuard } from "./agent";
export { PrCheckWorkflow, ReplayWorkflow } from "./workflows";

const CHECKED_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

async function githubWebhook(request: Request, env: Env): Promise<Response> {
  const raw = await request.text();
  if (!(await verifyWebhook(env.GITHUB_WEBHOOK_SECRET ?? "", raw, request.headers.get("x-hub-signature-256")))) {
    return new Response("bad signature", { status: 401 });
  }
  const event = request.headers.get("x-github-event");
  if (event === "ping") return new Response("pong");
  if (event !== "pull_request") return new Response("ignored", { status: 202 });

  const body = JSON.parse(raw) as { action: string; pull_request: { number: number; draft?: boolean; head: { sha: string } }; repository: { full_name: string } };
  if (!CHECKED_ACTIONS.has(body.action) || body.pull_request.draft) return new Response("ignored", { status: 202 });

  // The repo comes from the signed payload; the guard refuses it unless it is the repo it watches.
  const guard = await getAgentByName(env.RepoGuard, agentNameFor(body.repository.full_name));
  const started = await guard.startWebhookCheck(body.repository.full_name, body.pull_request.number, body.pull_request.head.sha);
  return new Response(started ? "checking" : "no live rules for this repo", { status: 202 });
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === "/webhooks/github" && request.method === "POST") return githubWebhook(request, env);
    if (url.pathname === "/api/health") return Response.json({ ok: true });
    const guard = (req: Request) => authorize(req, env);
    return (await routeAgentRequest(request, env, { onBeforeConnect: guard, onBeforeRequest: guard })) || new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;
