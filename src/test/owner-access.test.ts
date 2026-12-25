// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { PGlite } from "@electric-sql/pglite";

// 25-Dec-2026: with no sign-in, typing an owner's email into /onboarding/start returned their
// account's id, and that id opened their invoices, settings and every change and send route.

const h = vi.hoisted(() => {
  process.env.DATABASE_URL ||= "postgres://test-not-real";
  process.env.CRON_SECRET = "cron-secret-for-tests";
  process.env.WHATSAPP_BRIDGE_SECRET = "bridge-secret-for-tests";
  process.env.GOOGLE_CLIENT_ID = "client";
  process.env.GOOGLE_CLIENT_SECRET = "client-secret";
  process.env.RESEND_API_KEY = "resend-for-tests";
  return {
    db: null as unknown as import("@electric-sql/pglite").PGlite,
    routes: [] as Array<{ method: string; url: string }>,
    google: { email: "", verified_email: true },
    mails: [] as Array<{ to: string; html: string }>,
  };
});
vi.mock("../../server/db", () => ({
  pool: {
    query: async (sql: string, params: unknown[] = []) => {
      const r = await h.db.query(sql, params as never[]);
      return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
    },
  },
}));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: async (mail: { to: string; html: string }) => { h.mails.push(mail); return { data: { id: "m" }, error: null }; } };
  },
}));
// Write down every route the server really registers.
vi.mock("fastify", async (orig) => {
  const real = await orig<any>();
  return {
    ...real,
    default: (...args: any[]) => {
      const app = real.default(...args);
      app.addHook("onRoute", (route: any) => {
        for (const method of [route.method].flat()) h.routes.push({ method, url: route.url });
      });
      return app;
    },
  };
});

const MINE = "11111111-1111-4111-8111-111111111111";
const THEIRS = "22222222-2222-4222-8222-222222222222";
const MAILBOX_ONLY = "33333333-3333-4333-8333-333333333333";
const DOC = "44444444-4444-4444-8444-444444444444";

let app: FastifyInstance;
beforeAll(async () => {
  h.db = new PGlite();
  await h.db.exec(`
    CREATE TABLE users (id uuid PRIMARY KEY, email text UNIQUE, full_name text, phone text, preferred_language text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE businesses (id uuid PRIMARY KEY, name text, accountant_display_name text, currency text, timezone text,
      onboarding_completed_at timestamptz, stripe_customer_id text, stripe_subscription_id text, subscription_status text,
      onboarding_paid boolean, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE business_members (id uuid PRIMARY KEY, business_id uuid, user_id uuid, role text);
    CREATE TABLE inbox_connections (id uuid PRIMARY KEY, business_id uuid, user_id uuid, provider text, email text, status text,
      auth_method text, oauth_connection_id uuid, last_sync_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE oauth_connections (id uuid PRIMARY KEY, business_id uuid, provider text, external_account_id text, email text,
      access_token text, refresh_token text, token_type text, scope text, expires_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE accountant_contacts (id uuid PRIMARY KEY, business_id uuid, name text, email text, phone text, firm_name text,
      monthly_delivery_day int DEFAULT 3, auto_monthly_delivery boolean DEFAULT true, last_delivered_at timestamptz,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE whatsapp_integrations (id uuid PRIMARY KEY, business_id uuid, provider text, customer_phone_e164 text, customer_name text,
      status text, business_phone_number_id text, waba_id text, last_inbound_at timestamptz, last_outbound_at timestamptz, last_error text);
    CREATE TABLE documents (id uuid PRIMARY KEY, business_id uuid, inbox_connection_id uuid);
    CREATE TABLE missing_receipt_alerts (id uuid PRIMARY KEY, business_id uuid, status text);
    INSERT INTO users (id, email) VALUES ('${MINE}', 'owner@example.com'), ('${THEIRS}', 'other@example.com'),
      ('${MAILBOX_ONLY}', 'anon-1@sendtoamram.co.il');
    INSERT INTO businesses (id, name) VALUES ('${MINE}', 'שלי'), ('${THEIRS}', 'של אחר'), ('${MAILBOX_ONLY}', 'בלי מייל');
    INSERT INTO business_members VALUES (gen_random_uuid(), '${MINE}', '${MINE}', 'OWNER'),
      (gen_random_uuid(), '${THEIRS}', '${THEIRS}', 'OWNER'), (gen_random_uuid(), '${MAILBOX_ONLY}', '${MAILBOX_ONLY}', 'OWNER');
    INSERT INTO accountant_contacts (id, business_id, name) VALUES ('${MINE}', '${MINE}', 'עמרם'), ('${THEIRS}', '${THEIRS}', 'עמרם');
    INSERT INTO inbox_connections (id, business_id, provider, email, status, auth_method, created_at) VALUES
      (gen_random_uuid(), '${MAILBOX_ONLY}', 'GMAIL', 'typed-by-hand@example.com', 'CONNECTED', 'MANUAL', '2026-01-01'),
      (gen_random_uuid(), '${MAILBOX_ONLY}', 'GMAIL', 'First@example.com', 'CONNECTED', 'OAUTH', '2026-01-02'),
      (gen_random_uuid(), '${MAILBOX_ONLY}', 'GMAIL', 'employee@example.com', 'CONNECTED', 'OAUTH', '2026-01-03');
    INSERT INTO missing_receipt_alerts VALUES ('${DOC}', '${THEIRS}', 'pending');`);
  vi.stubGlobal("fetch", async (url: string) => {
    if (String(url).includes("/token")) return Response.json({ access_token: "a", refresh_token: "r" });
    if (String(url).includes("/userinfo")) return Response.json({ id: "g", ...h.google });
    throw new Error(`no network in tests: ${url}`);
  });
  const { createServer } = await import("../../server/app");
  app = await createServer();
  await app.ready();
}, 120_000);
afterAll(async () => {
  await app.close();
  vi.unstubAllGlobals();
});
afterEach(() => {
  h.mails.length = 0;
});

const cookiesOf = (res: { headers: Record<string, unknown> }) =>
  [res.headers["set-cookie"] ?? []].flat().map((c) => String(c).split(";")[0]).join("; ");
const open = (businessId: string, headers: Record<string, string> = {}) =>
  app.inject({ method: "GET", url: `/api/onboarding/state/${businessId}`, headers });

// Open on purpose, with what guards each one.
const OPEN = [
  "GET /api/health",
  "GET /api/whatsapp/bridge-health",
  "POST /api/onboarding/start", // opens a new account, never an existing one
  "GET /api/oauth/:provider/callback", // signed state + the browser's own cookie
  "GET /api/owner/session", // says only what the caller's own cookie opens
  "POST /api/owner/auth/send-link", // mails the owner, answers the same for everyone
  "POST /api/owner/auth/verify", // 401 without a good link
  "POST /api/owner/auth/logout",
  "GET /api/owner/auth/google/start",
  "POST /api/accountant/auth/send-magic-link", // mails the accountant, answers the same for everyone
  "POST /api/accountant/auth/verify", // 401 without a good link
  "POST /api/webhooks/stripe", // Stripe's signature, 400 without it
];

describe("a visitor who has not signed in", () => {
  it("is refused on every route that is not open on purpose", async () => {
    const locked = h.routes.filter((r) => !["HEAD", "OPTIONS"].includes(r.method) && !OPEN.includes(`${r.method} ${r.url}`));
    expect(locked.length).toBeGreaterThan(30);
    const answered: string[] = [];
    for (const { method, url } of locked) {
      const path = url.replace(":businessId", MINE).replace(":provider", "gmail").replace(/:\w+/g, DOC);
      const res = await app.inject({
        method: method as "GET",
        url: `${path}?businessId=${MINE}`,
        ...(method === "GET" ? {} : { payload: { businessId: MINE } }),
      });
      if (res.statusCode !== 401) answered.push(`${method} ${url} -> ${res.statusCode}`);
    }
    expect(answered).toEqual([]);
  }, 60_000);

  it("gets nothing of an existing account by typing its owner's email", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/onboarding/start",
      payload: { email: "owner@example.com", businessName: "taken over", accountantEmail: "thief@example.com" },
    });
    expect(res.body).not.toContain(MINE);
    expect(res.body).not.toContain("owner@example.com");
    const { rows } = await h.db.query(
      `SELECT b.name, a.email FROM businesses b JOIN accountant_contacts a ON a.business_id = b.id WHERE b.id = $1`, [MINE]);
    expect(rows).toEqual([{ name: "שלי", email: null }]);
  });
});

describe("a new customer", () => {
  it("is signed in to the account they just opened, and to no other", async () => {
    const start = await app.inject({ method: "POST", url: "/api/onboarding/start", payload: { accountantName: "סיגל" } });
    expect(start.statusCode).toBe(200);
    expect(String(start.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Lax/);
    const cookie = cookiesOf(start);
    expect((await open(start.json().business.id, { cookie })).statusCode).toBe(200);
    expect((await open(MINE, { cookie })).statusCode).toBe(403);
  });
});

describe("a current customer signs in", () => {
  const askLink = (email: string) => app.inject({ method: "POST", url: "/api/owner/auth/send-link", payload: { email } });
  const useLink = (token: string) => app.inject({ method: "POST", url: "/api/owner/auth/verify", payload: { token } });
  const tokenIn = (html: string) => decodeURIComponent(/signin\?token=([^"]+)"/.exec(html)![1]);

  it("with a link mailed to the owner's address", async () => {
    expect((await askLink("Owner@Example.com")).json()).toEqual({ ok: true });
    expect(h.mails.map((m) => m.to)).toEqual(["owner@example.com"]);
    const res = await useLink(tokenIn(h.mails[0].html));
    expect(res.json().businesses).toEqual([{ id: MINE, name: "שלי" }]);
    const cookie = cookiesOf(res);
    expect((await open(MINE, { cookie })).statusCode).toBe(200);
    expect((await open(THEIRS, { cookie })).statusCode).toBe(403);
    // A second ask within the minute sends nothing more.
    await askLink("owner@example.com");
    expect(h.mails).toHaveLength(1);
  });

  it("with the first mailbox they connected, never a later one or one typed by hand", async () => {
    await askLink("first@example.com");
    expect(h.mails.map((m) => m.to)).toEqual(["first@example.com"]);
    expect((await useLink(tokenIn(h.mails[0].html))).json().businesses).toEqual([{ id: MAILBOX_ONLY, name: "בלי מייל" }]);
    for (const email of ["employee@example.com", "typed-by-hand@example.com", "nobody@example.com", "anon-1@sendtoamram.co.il"]) {
      expect((await askLink(email)).json()).toEqual({ ok: true });
    }
    expect(h.mails).toHaveLength(1);
  });

  const googleReturns = async (withCookie = true) => {
    const start = await app.inject({ method: "GET", url: "/api/owner/auth/google/start" });
    const auth = new URL(start.json().authUrl);
    expect(auth.searchParams.get("scope")).toBe("openid email");
    const res = await app.inject({
      method: "GET",
      url: `/api/oauth/gmail/callback?code=c&state=${auth.searchParams.get("state")}`,
      headers: withCookie ? { cookie: cookiesOf(start) } : {},
    });
    return { to: new URL(String(res.headers.location)), cookie: cookiesOf(res) };
  };

  it("with Google", async () => {
    h.google = { email: "owner@example.com", verified_email: true };
    const { to, cookie } = await googleReturns();
    expect(to.pathname + to.search).toBe("/signin?done=1");
    expect((await open(MINE, { cookie })).statusCode).toBe(200);
  });

  it("but not with an address Google has not verified, an unknown one, or in another browser", async () => {
    h.google = { email: "owner@example.com", verified_email: false };
    expect(await googleReturns()).toMatchObject({ to: { search: "?error=no_account" }, cookie: "" });
    h.google = { email: "nobody@example.com", verified_email: true };
    expect(await googleReturns()).toMatchObject({ to: { search: "?error=no_account" }, cookie: "" });
    h.google = { email: "owner@example.com", verified_email: true };
    expect(await googleReturns(false)).toMatchObject({ to: { search: "?error=expired" }, cookie: "" });
  });

  it("and a forged, altered, expired or borrowed token opens nothing", async () => {
    const auth = await import("../../server/services/owner-auth");
    const { createAccountantToken } = await import("../../server/services/accountant-auth");
    const good = auth.createOwnerSession([THEIRS]);
    const body = Buffer.from(JSON.stringify({ b: [MINE], exp: Date.now() + 1e9 })).toString("base64url");
    vi.useFakeTimers({ now: Date.now() - 31 * 24 * 3600 * 1000, toFake: ["Date"] });
    const old = auth.createOwnerSession([MINE]);
    vi.useRealTimers();
    for (const token of [body, `${body}.`, `${body}.${good.split(".")[1]}`, old, createAccountantToken("owner@example.com"), auth.createSignInLinkToken("owner@example.com")]) {
      expect((await open(MINE, { cookie: `${auth.OWNER_COOKIE}=${token}` })).statusCode).toBe(401);
    }
    expect((await useLink(createAccountantToken("owner@example.com"))).statusCode).toBe(401);
    expect((await useLink(good)).statusCode).toBe(401);
  });
});

describe("a signed-in customer", () => {
  it("cannot reach another account by naming it next to their own", async () => {
    const { ownerCookie } = await import("./stubs/owner-cookie");
    const headers = await ownerCookie(MINE);
    for (const url of [`/api/settings/${MINE}?businessId=${THEIRS}`, `/api/oauth/gmail/start?businessId=${MINE}&businessId=${THEIRS}`]) {
      expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    }
    const res = await app.inject({ method: "POST", url: "/api/onboarding/scan", headers, payload: { businessId: THEIRS } });
    expect(res.statusCode).toBe(403);
  });

  it("cannot dismiss another account's alert", async () => {
    const { ownerCookie } = await import("./stubs/owner-cookie");
    await app.inject({ method: "PATCH", url: `/api/dashboard/${MINE}/alerts/${DOC}/dismiss`, headers: await ownerCookie(MINE) });
    expect((await h.db.query(`SELECT status FROM missing_receipt_alerts`)).rows).toEqual([{ status: "pending" }]);
  });

  it("cannot take an address that signs somebody else in", async () => {
    const { ownerCookie } = await import("./stubs/owner-cookie");
    for (const email of ["other@example.com", "first@example.com"]) {
      const res = await app.inject({
        method: "PATCH", url: `/api/settings/${MINE}/account`, headers: await ownerCookie(MINE), payload: { email },
      });
      expect(res.statusCode).toBe(409);
    }
  });

  it("connects a mailbox only from their own browser", async () => {
    const { ownerCookie } = await import("./stubs/owner-cookie");
    const headers = await ownerCookie(MINE);
    h.google = { email: "new-mailbox@example.com", verified_email: true };
    const start = await app.inject({ method: "GET", url: `/api/oauth/gmail/start?businessId=${MINE}`, headers });
    const back = `/api/oauth/gmail/callback?code=c&state=${new URL(start.json().authUrl).searchParams.get("state")}`;
    const count = async () => (await h.db.query(`SELECT 1 FROM inbox_connections WHERE business_id = $1`, [MINE])).rows.length;
    expect((await app.inject({ method: "GET", url: back })).headers.location).toMatch(/signin\?error=expired$/);
    expect(await count()).toBe(0);
    expect((await app.inject({ method: "GET", url: back, headers })).headers.location).toMatch(/onboarding\?oauth=success/);
    expect(await count()).toBe(1);
  });
});

describe("our own tools", () => {
  it("can prepare an account for a client's address, once", async () => {
    const prepare = () => app.inject({
      method: "POST", url: "/api/onboarding/start",
      headers: { authorization: "Bearer cron-secret-for-tests" }, payload: { email: "client@example.com", businessName: "לקוח" },
    });
    const res = await prepare();
    expect(res.json().user.email).toBe("client@example.com");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect((await prepare()).statusCode).toBe(409);
  });
});
