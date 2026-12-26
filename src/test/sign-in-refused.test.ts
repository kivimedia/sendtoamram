// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";

// 24-Dec-2026: Google refused a mailbox's stored sign-in on every run for months while the
// settings page kept showing it as connected, so its owner never learned to sign in again.

const h = vi.hoisted(() => ({ db: null as unknown as import("@electric-sql/pglite").PGlite }));
vi.mock("../../server/db", () => ({
  pool: {
    query: async (sql: string, params: unknown[] = []) => {
      const r = await h.db.query(sql, params as never[]);
      return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
    },
  },
}));

const BIZ = "11111111-1111-4111-8111-111111111111";
const DEAD = "22222222-2222-4222-8222-222222222221";
const FINE = "22222222-2222-4222-8222-222222222222";
const OAUTH_DEAD = "33333333-3333-4333-8333-333333333331";
const OAUTH_FINE = "33333333-3333-4333-8333-333333333332";

let sync: typeof import("../../server/services/gmail-sync");
let store: any;
let refusal: { status: number; body: string };
let beforeAnswer: () => Promise<unknown>;

beforeAll(async () => {
  process.env.DATABASE_URL = "postgres://test-not-real";
  process.env.GOOGLE_CLIENT_ID = "test-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-value";
  h.db = new PGlite();
  await h.db.exec(`
    CREATE TABLE businesses (id uuid PRIMARY KEY, name text, accountant_display_name text, currency text, timezone text,
      onboarding_completed_at timestamptz, stripe_customer_id text, stripe_subscription_id text, subscription_status text,
      onboarding_paid boolean, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE users (id uuid PRIMARY KEY, email text, full_name text, phone text, preferred_language text,
      created_at timestamptz, updated_at timestamptz);
    CREATE TABLE business_members (business_id uuid, user_id uuid, role text);
    INSERT INTO businesses (id, name) VALUES ('${BIZ}', 'Test');
    CREATE TABLE oauth_connections (id uuid PRIMARY KEY, business_id uuid, provider text, external_account_id text,
      email text, access_token text, refresh_token text, token_type text, scope text, expires_at timestamptz,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE inbox_connections (id uuid PRIMARY KEY, business_id uuid, user_id uuid, provider text, email text,
      status text CHECK (status IN ('CONNECTED', 'SYNCING', 'FAILED', 'DISCONNECTED')), auth_method text,
      oauth_connection_id uuid, last_sync_at timestamptz, gmail_history_id text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE documents (id uuid PRIMARY KEY, business_id uuid, inbox_connection_id uuid, gmail_message_id text);
    CREATE TABLE accountant_contacts (id uuid PRIMARY KEY, business_id uuid, name text, email text, phone text);
    CREATE TABLE vendor_category_mappings (business_id uuid, vendor_name_original text, category text);
    CREATE TABLE scan_jobs (id uuid, inbox_connection_id uuid, status text);
  `);
  ({ store } = await import("../../server/store"));
  sync = await import("../../server/services/gmail-sync");
}, 120_000);

beforeEach(async () => {
  await h.db.exec(`DELETE FROM inbox_connections; DELETE FROM oauth_connections;
    INSERT INTO oauth_connections (id, business_id, provider, email, access_token, refresh_token, expires_at) VALUES
      ('${OAUTH_DEAD}', '${BIZ}', 'gmail', 'old@example.com', 'a', 'dead', now() - interval '1 day'),
      ('${OAUTH_FINE}', '${BIZ}', 'gmail', 'new@example.com', 'a', 'fine', now() - interval '1 day');
    INSERT INTO inbox_connections (id, business_id, provider, email, status, auth_method, oauth_connection_id) VALUES
      ('${DEAD}', '${BIZ}', 'GMAIL', 'old@example.com', 'CONNECTED', 'OAUTH', '${OAUTH_DEAD}'),
      ('${FINE}', '${BIZ}', 'GMAIL', 'new@example.com', 'CONNECTED', 'OAUTH', '${OAUTH_FINE}');`);
  refusal = { status: 400, body: JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }) };
  beforeAnswer = async () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body?: string }) => {
    if (String(url).includes("oauth2.googleapis.com/token")) {
      if (String(init?.body).includes("refresh_token=dead")) {
        await beforeAnswer();
        return new Response(refusal.body, { status: refusal.status });
      }
      return Response.json({ access_token: "fresh", expires_in: 3600 });
    }
    return Response.json(String(url).includes("/profile") ? { historyId: "9" } : { messages: [] });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const statusOf = async (id: string) =>
  (await h.db.query<{ status: string }>(`SELECT status FROM inbox_connections WHERE id = $1`, [id])).rows[0].status;

describe("a mailbox whose sign-in Google refuses", () => {
  it("stops showing as connected, and the other mailbox keeps syncing", async () => {
    const run = await sync.syncAllGmailInboxes();
    expect(run.failedInboxes).toBe(1);
    expect(await statusOf(DEAD)).toBe("FAILED");
    expect(await statusOf(FINE)).toBe("CONNECTED");
  });

  it("stays connected when the refusal is not about the owner's sign-in", async () => {
    for (const r of [
      { status: 503, body: "upstream error" },
      { status: 401, body: JSON.stringify({ error: "invalid_client" }) },
    ]) {
      refusal = r;
      expect((await sync.syncAllGmailInboxes()).failedInboxes).toBe(1);
      expect(await statusOf(DEAD)).toBe("CONNECTED");
    }
  });

  it("needs a new sign-in when there is nothing stored to renew it with", async () => {
    await h.db.exec(`UPDATE oauth_connections SET refresh_token = NULL WHERE id = '${OAUTH_DEAD}'`);
    await sync.syncAllGmailInboxes();
    expect(await statusOf(DEAD)).toBe("FAILED");
  });

  it("never marks a new sign-in that was saved while the old one was being refused", async () => {
    beforeAnswer = () => h.db.exec(`UPDATE oauth_connections SET refresh_token = 'signed-in-again' WHERE id = '${OAUTH_DEAD}'`);
    await sync.syncAllGmailInboxes();
    expect(await statusOf(DEAD)).toBe("CONNECTED");
  });

  it("shows as connected again after the owner signs in again", async () => {
    await sync.syncAllGmailInboxes();
    const after = await store.upsertOAuthInbox({
      businessId: BIZ, provider: "gmail", email: "old@example.com", externalAccountId: "1",
      accessToken: "b", refreshToken: "signed-in-again", expiresAt: null,
    });
    expect(after.connectedInboxes.map((i: any) => [i.email, i.status]).sort()).toEqual([
      ["new@example.com", "connected"], ["old@example.com", "connected"],
    ]);
  });
});
