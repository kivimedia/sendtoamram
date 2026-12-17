// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";

// The X on an invoice ("ignore, it will not go to the accountant") answered 400: neither the
// route nor the database knew the status, so it never worked for anyone.

const h = vi.hoisted(() => ({ db: null as unknown as import("@electric-sql/pglite").PGlite }));
vi.mock("../../server/db", () => ({
  pool: {
    query: async (sql: string, params: unknown[] = []) => {
      const r = await h.db.query(sql, params as never[]);
      return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
    },
  },
}));
const reported: unknown[][] = [];
vi.mock("../../server/services/pdf", () => ({
  generateMonthlyReport: vi.fn(async (...a: unknown[]) => { reported.push(a[4] as unknown[]); return Buffer.from("%PDF"); }),
}));
const sentFiles: string[] = [];
vi.mock("../../server/services/whatsapp-bridge-client", () => ({
  bridgeGetStatus: async () => ({ status: "connected" }),
  bridgeSendDocument: async (_b: string, _to: string, _f: Buffer, name: string) => { sentFiles.push(name); return { ok: true, messageId: "WA" }; },
}));

const BIZ = "11111111-1111-4111-8111-111111111111";
const KEEP = "22222222-2222-4222-8222-222222222221";
const DROP = "22222222-2222-4222-8222-222222222222";

beforeAll(async () => {
  process.env.DATABASE_URL ||= "postgres://test-not-real";
  h.db = new PGlite();
  await h.db.exec(`
    CREATE TABLE businesses (id uuid PRIMARY KEY, name text, accountant_display_name text, currency text, timezone text,
      onboarding_completed_at timestamptz, stripe_customer_id text, stripe_subscription_id text, subscription_status text,
      onboarding_paid boolean, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE inbox_connections (id uuid PRIMARY KEY, business_id uuid, provider text, email text, status text);
    CREATE TABLE accountant_contacts (business_id uuid, name text, email text, phone text, last_delivered_at timestamptz);
    CREATE TABLE monthly_summaries (id uuid, business_id uuid, month_key text, total_documents int, total_amount_cents int,
      delivered_at timestamptz, UNIQUE (business_id, month_key));
    CREATE TABLE documents (id uuid PRIMARY KEY, business_id uuid, inbox_connection_id uuid, source text, type text, status text,
      vendor_name text, amount_cents int, currency text, vat_cents int, issued_at timestamptz, confidence numeric, category text,
      raw_text text, gmail_message_id text, comments text, attachment_filenames text[], created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(),
      CONSTRAINT documents_source_check CHECK (source = ANY (ARRAY['EMAIL','WHATSAPP','GOOGLE_ADS','META_ADS'])),
      CONSTRAINT documents_status_check CHECK (status = ANY (ARRAY['SENT','PENDING','REVIEW'])));
    INSERT INTO businesses (id, name) VALUES ('${BIZ}', 'עסק לדוגמה');
    INSERT INTO accountant_contacts VALUES ('${BIZ}', 'עמרם', NULL, '050-123-4567');`);
}, 120_000);

beforeEach(async () => {
  const { ensureAdInvoiceSchema } = await import("../../server/services/ad-invoices");
  await ensureAdInvoiceSchema();
  await h.db.exec(`DELETE FROM document_files; DELETE FROM documents; DELETE FROM monthly_summaries;`);
  for (const [id, cents] of [[KEEP, 10000], [DROP, 5000]] as const) {
    await h.db.query(
      `INSERT INTO documents (id, business_id, source, type, status, vendor_name, amount_cents, currency, issued_at, confidence)
       VALUES ($1, $2, 'EMAIL', 'INVOICE', 'PENDING', $3, $4, 'ILS', now(), 0.9)`, [id, BIZ, id === KEEP ? "Keep" : "Drop", cents]);
    await h.db.query(
      `INSERT INTO document_files (id, document_id, business_id, filename, mime_type, size_bytes, sha256, content)
       VALUES (gen_random_uuid(), $1, $2, $3, 'application/pdf', 4, $3, $4)`, [id, BIZ, `${id === KEEP ? "keep" : "drop"}.pdf`, Buffer.from("%PDF")]);
  }
  reported.length = 0;
  sentFiles.length = 0;
});

async function setStatus(status: string) {
  const Fastify = (await import("fastify")).default;
  const { registerDashboardRoutes } = await import("../../server/routes/dashboard");
  const app = Fastify();
  await registerDashboardRoutes(app);
  const res = await app.inject({ method: "PATCH", url: `/dashboard/${BIZ}/documents/${DROP}`, payload: { status } });
  await app.close();
  return res.statusCode;
}

describe("ignoring an invoice", () => {
  it("saves, leaves the list, the totals and the accountant's report, and can be brought back", async () => {
    expect(await setStatus("ignored")).toBe(200);

    const { AppStorePg } = await import("../../server/store-pg");
    const store = new AppStorePg();
    const vendors = async (s: string) => (await store.getDashboardDocuments(BIZ, s)).documents.map((d: { vendor: string }) => d.vendor);
    expect(await vendors("all")).toEqual(["Keep"]);
    expect(await vendors("ignored")).toEqual(["Drop"]);
    const summary = await store.getDashboardSummary(BIZ);
    expect(summary.totals).toMatchObject({ documents: 1, pending: 1, amountCents: 10000 });
    expect(summary.month).toMatchObject({ documents: 1, amountCents: 10000 });

    const { deliverMonthlyReport, getDeliveryCandidate } = await import("../../server/services/monthly-delivery");
    const month = new Date().toISOString().slice(0, 7);
    expect(await deliverMonthlyReport((await getDeliveryCandidate(BIZ))!, month)).toMatchObject({ delivered: true, documentCount: 1 });
    expect(reported[0]).toHaveLength(1);
    expect(sentFiles).not.toContain("drop.pdf");
    expect(sentFiles).toContain("keep.pdf");

    expect(await setStatus("pending")).toBe(200);
    expect((await vendors("all")).sort()).toEqual(["Drop", "Keep"]);
  }, 60_000);
});
