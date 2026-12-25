import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { DEV_STATE_SECRET, env } from "../config";

// Who may open an account. The business id used to be the only key: anyone who had it, or who
// typed an owner's email into /onboarding/start, could read and change everything (25-Dec-2026).
// Now the browser holds a signed, http-only cookie naming the accounts it has signed in to, and
// every account route refuses a request whose account is not in it.

export const OWNER_COOKIE = "amram_owner";
export const OAUTH_NONCE_COOKIE = "amram_oauth";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const LINK_MS = 15 * 60 * 1000;
export const MAX_ACCOUNTS = 20;

type Purpose = "session" | "link";

// A key per purpose, so an accountant's token or an emailed link can never pass as a session.
function keyFor(purpose: Purpose): Buffer {
  const secret = env.ACCOUNTANT_TOKEN_SECRET ?? env.OAUTH_STATE_SECRET;
  if (env.NODE_ENV === "production" && secret === DEV_STATE_SECRET) {
    throw new Error("Sign-in secret is missing in production");
  }
  return createHmac("sha256", secret).update(`owner-${purpose}-v1`).digest();
}

function sign(purpose: Purpose, payload: object): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${createHmac("sha256", keyFor(purpose)).update(body).digest("base64url")}`;
}

function open(purpose: Purpose, token: string | undefined): Record<string, unknown> | null {
  const [body, signature, extra] = (token ?? "").split(".");
  if (!body || !signature || extra !== undefined) return null;
  const expected = createHmac("sha256", keyFor(purpose)).update(body).digest();
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf-8"));
    return typeof payload.exp === "number" && Date.now() < payload.exp ? payload : null;
  } catch {
    return null;
  }
}

export function createOwnerSession(businessIds: string[]): string {
  return sign("session", { b: businessIds.slice(0, MAX_ACCOUNTS), exp: Date.now() + SESSION_MS });
}

export function createSignInLinkToken(email: string): string {
  return sign("link", { email, exp: Date.now() + LINK_MS, n: randomBytes(8).toString("hex") });
}

export function readSignInLinkToken(token: string): string | null {
  const email = open("link", token)?.email;
  return typeof email === "string" ? email : null;
}

// ─── cookies ───

export function readCookie(request: FastifyRequest, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

function setCookie(reply: FastifyReply, name: string, value: string, maxAgeSeconds: number): void {
  const secure = env.FRONTEND_BASE_URL.startsWith("https:") ? "; Secure" : "";
  // Lax: other sites cannot send it with their own requests, and it still comes back with the
  // visitor from Google's sign-in page.
  reply.header("Set-Cookie", `${name}=${value}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`);
}

export function setOwnerSession(reply: FastifyReply, businessIds: string[]): void {
  setCookie(reply, OWNER_COOKIE, createOwnerSession(businessIds), SESSION_MS / 1000);
}

export function clearOwnerSession(reply: FastifyReply): void {
  setCookie(reply, OWNER_COOKIE, "", 0);
}

export function startOAuthNonce(reply: FastifyReply): string {
  const nonce = randomBytes(16).toString("hex");
  setCookie(reply, OAUTH_NONCE_COOKIE, nonce, 10 * 60);
  return nonce;
}

export function signedInAccounts(request: FastifyRequest): string[] {
  const ids = open("session", readCookie(request, OWNER_COOKIE))?.b;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

// ─── the lock on every route ───

// Everything under /api needs a signed-in owner unless it is listed here. A new route is locked
// by default; src/test/owner-access.test.ts walks all of them.
const PUBLIC_ROUTES = new Set([
  "GET /api/health",
  "GET /api/whatsapp/bridge-health",
  "POST /api/onboarding/start",
  "GET /api/oauth/:provider/callback",
  "GET /api/owner/session",
  "POST /api/owner/auth/send-link",
  "POST /api/owner/auth/verify",
  "POST /api/owner/auth/logout",
  "GET /api/owner/auth/google/start",
  "POST /api/whatsapp/webhook/inbound", // the WhatsApp sender's secret
  "POST /api/webhooks/stripe", // Stripe's signature
]);
// These check their own key: the accountant's token, or CRON_SECRET.
const OWN_KEY_PREFIXES = ["/api/accountant/", "/api/cron/", "/api/ingest/"];

function refuse(statusCode: 401 | 403, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

export async function requireOwner(request: FastifyRequest): Promise<void> {
  const url = request.routeOptions.url;
  if (request.is404 || !url) return;
  const method = request.method === "HEAD" ? "GET" : request.method;
  if (PUBLIC_ROUTES.has(`${method} ${url}`) || OWN_KEY_PREFIXES.some((prefix) => url.startsWith(prefix))) return;

  const accounts = signedInAccounts(request);
  if (accounts.length === 0) refuse(401, "צריך להתחבר לחשבון.");

  // The account can be named in the address, the query or the body. Every one named must be theirs,
  // and a route that names none stays shut.
  const named = [request.params, request.query, request.body]
    .map((source) => (source as Record<string, unknown> | null | undefined)?.businessId)
    .filter((id) => id !== undefined);
  if (named.length === 0 || !named.every((id) => typeof id === "string" && accounts.includes(id))) {
    refuse(403, "החשבון הזה לא שייך למשתמש המחובר.");
  }
}
