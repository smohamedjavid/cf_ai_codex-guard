/**
 * Who is allowed to talk to a guard, and who they are.
 *
 * In production the UI sits behind Cloudflare Access. Access signs every
 * request with a JWT (`Cf-Access-Jwt-Assertion`); we verify it against the
 * team's published keys and pass the person's email to the agent, so the
 * audit log names a real person. Without Access configured the app refuses
 * every connection, unless ALLOW_UNAUTHENTICATED=true (local dev only).
 */

export const USER_HEADER = "x-codex-guard-user";

interface Jwk extends JsonWebKey {
  kid: string;
}

let jwksCache: { domain: string; keys: Jwk[]; at: number } | null = null;

async function accessKeys(teamDomain: string): Promise<Jwk[]> {
  if (jwksCache && jwksCache.domain === teamDomain && Date.now() - jwksCache.at < 10 * 60_000) return jwksCache.keys;
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs ${res.status}`);
  const { keys } = (await res.json()) as { keys: Jwk[] };
  jwksCache = { domain: teamDomain, keys, at: Date.now() };
  return keys;
}

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));

/** Returns the verified email, or null. Checks signature (RS256), audience, issuer and expiry. */
export async function verifyAccessJwt(token: string, teamDomain: string, audience: string): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64url(parts[0]))) as { alg: string; kid: string };
    const payload = JSON.parse(new TextDecoder().decode(b64url(parts[1]))) as { aud: string | string[]; iss: string; exp: number; nbf?: number; email?: string };
    if (header.alg !== "RS256") return null;
    let jwk = (await accessKeys(teamDomain)).find((k) => k.kid === header.kid);
    if (!jwk) {
      // Access rotated its keys since we cached them: fetch once more.
      jwksCache = null;
      jwk = (await accessKeys(teamDomain)).find((k) => k.kid === header.kid);
    }
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return null;
    const now = Date.now() / 1000;
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(audience) || payload.iss !== `https://${teamDomain}` || typeof payload.exp !== "number" || payload.exp < now || (payload.nbf && payload.nbf > now + 60)) return null;
    return payload.email ?? null;
  } catch {
    return null;
  }
}

/**
 * Hook for routeAgentRequest: rejects unauthenticated requests and stamps the
 * verified identity on the request the agent sees. A client-sent identity
 * header is always removed first, so it can't be forged.
 */
export async function authorize(req: Request, env: Env): Promise<Request | Response> {
  const headers = new Headers(req.headers);
  headers.delete(USER_HEADER);

  // Cross-site WebSocket hijacking: a browser upgrade from another origin is refused outright.
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) return new Response("Cross-origin request refused.", { status: 403 });

  let user: string | null = null;
  if (env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    // Only the header Access injects at its edge. The CF_Authorization cookie is sent by the browser on any
    // cross-site WebSocket upgrade, so accepting it would let another site act as a signed-in user.
    const token = req.headers.get("cf-access-jwt-assertion");
    user = token ? await verifyAccessJwt(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD) : null;
    if (!user) return new Response("Sign in through Cloudflare Access.", { status: 401 });
  } else if (env.ALLOW_UNAUTHENTICATED === "true") {
    user = "local-dev";
  } else {
    return new Response("Codex Guard is locked: configure Cloudflare Access (ACCESS_TEAM_DOMAIN, ACCESS_AUD).", { status: 403 });
  }

  headers.set(USER_HEADER, user);
  return new Request(req, { headers });
}
