import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { authorize, USER_HEADER, verifyAccessJwt } from "../src/auth";

const TEAM = "example.cloudflareaccess.com";
const AUD = "aud-tag-123";
let keys: CryptoKeyPair;
let jwk: JsonWebKey & { kid: string };

const b64url = (b: Uint8Array | string) =>
  Buffer.from(typeof b === "string" ? b : b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function sign(payload: Record<string, unknown>, kid = "k1") {
  const head = b64url(JSON.stringify({ alg: "RS256", kid }));
  const body = b64url(JSON.stringify(payload));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

const valid = () => ({ aud: [AUD], iss: `https://${TEAM}`, exp: Date.now() / 1000 + 600, email: "dev@example.com" });

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ keys: [jwk] })));
});
afterEach(() => vi.clearAllMocks());

describe("Cloudflare Access JWT", () => {
  it("accepts a valid token and returns the email", async () => {
    expect(await verifyAccessJwt(await sign(valid()), TEAM, AUD)).toBe("dev@example.com");
  });
  it("rejects wrong audience, wrong issuer, expiry, unknown key and tampering", async () => {
    expect(await verifyAccessJwt(await sign({ ...valid(), aud: ["other"] }), TEAM, AUD)).toBeNull();
    expect(await verifyAccessJwt(await sign({ ...valid(), iss: "https://evil.example" }), TEAM, AUD)).toBeNull();
    expect(await verifyAccessJwt(await sign({ ...valid(), exp: 1 }), TEAM, AUD)).toBeNull();
    expect(await verifyAccessJwt(await sign({ ...valid(), exp: undefined }), TEAM, AUD)).toBeNull();
    expect(await verifyAccessJwt(await sign(valid(), "unknown-kid"), TEAM, AUD)).toBeNull();
    const [h, , s] = (await sign(valid())).split(".");
    expect(await verifyAccessJwt(`${h}.${b64url(JSON.stringify({ ...valid(), email: "admin@example.com" }))}.${s}`, TEAM, AUD)).toBeNull();
  });
});

describe("authorize hook", () => {
  const env = (vars: Record<string, string>) => ({ ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ALLOW_UNAUTHENTICATED: "", ...vars }) as unknown as Env;

  it("fails closed when Access is not configured", async () => {
    const res = await authorize(new Request("https://x/agents/repo-guard/a--b"), env({}));
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(403);
  });
  it("strips a forged identity header and stamps the verified one", async () => {
    const token = await sign(valid());
    const req = new Request("https://x/agents/repo-guard/a--b", { headers: { "cf-access-jwt-assertion": token, [USER_HEADER]: "ceo@example.com" } });
    const out = await authorize(req, env({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }));
    expect(out).toBeInstanceOf(Request);
    expect((out as Request).headers.get(USER_HEADER)).toBe("dev@example.com");
  });
  it("refuses a request without a token when Access is on", async () => {
    const out = await authorize(new Request("https://x/agents/repo-guard/a--b", { headers: { [USER_HEADER]: "ceo@example.com" } }), env({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }));
    expect((out as Response).status).toBe(401);
  });
  it("refuses cross-origin upgrades and the cookie on its own", async () => {
    const token = await sign(valid());
    const vars = env({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD });
    const xsite = new Request("https://guard.example/agents/repo-guard/a--b", { headers: { origin: "https://evil.example", "cf-access-jwt-assertion": token } });
    expect(((await authorize(xsite, vars)) as Response).status).toBe(403);
    const cookieOnly = new Request("https://guard.example/agents/repo-guard/a--b", { headers: { cookie: `CF_Authorization=${token}` } });
    expect(((await authorize(cookieOnly, vars)) as Response).status).toBe(401);
    const sameSite = new Request("https://guard.example/agents/repo-guard/a--b", { headers: { origin: "https://guard.example", "cf-access-jwt-assertion": token } });
    expect(await authorize(sameSite, vars)).toBeInstanceOf(Request);
  });

  it("allows local dev only when explicitly enabled", async () => {
    const out = await authorize(new Request("https://x/agents/repo-guard/a--b"), env({ ALLOW_UNAUTHENTICATED: "true" }));
    expect((out as Request).headers.get(USER_HEADER)).toBe("local-dev");
  });
});
