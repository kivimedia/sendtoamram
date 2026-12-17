// @vitest-environment node
import { describe, it, expect, vi, beforeAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

// A missing $650 Meta receipt was announced as "~₪650", and a vendor billed in both dollars and
// shekels got one average across the two.

const h = vi.hoisted(() => ({ db: null as unknown as import("@electric-sql/pglite").PGlite }));
vi.mock("../../server/db", () => ({
  pool: {
    query: async (sql: string, params: unknown[] = []) => {
      const r = await h.db.query(sql, params as never[]);
      return { rows: r.rows, rowCount: r.rows.length };
    },
  },
}));

const BIZ = "11111111-1111-4111-8111-111111111111";

beforeAll(async () => {
  h.db = new PGlite();
  await h.db.exec(`
    CREATE TABLE documents (business_id uuid, vendor_name text, amount_cents int, currency text, issued_at timestamptz);
    CREATE TABLE vendor_patterns (id uuid PRIMARY KEY, business_id uuid, vendor_name text, avg_amount_cents int);
    CREATE TABLE missing_receipt_alerts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid, vendor_pattern_id uuid,
      expected_month text, status text DEFAULT 'pending', notified_at timestamptz, resolved_at timestamptz, created_at timestamptz DEFAULT now());
    INSERT INTO vendor_patterns VALUES
      ('33333333-3333-4333-8333-333333333331', '${BIZ}', 'Meta Ads', 99999),
      ('33333333-3333-4333-8333-333333333332', '${BIZ}', 'Unread Vendor', 0);
    INSERT INTO documents VALUES
      ('${BIZ}', 'Meta Ads', 60000, 'USD', now() - interval '40 days'),
      ('${BIZ}', 'Meta Ads', 70000, 'USD', now() - interval '70 days'),
      ('${BIZ}', 'Meta Ads', 0, 'USD', now() - interval '80 days'),
      ('${BIZ}', 'Meta Ads', 1000000, 'ILS', now() - interval '100 days'),
      ('${BIZ}', 'Unread Vendor', 0, 'ILS', now() - interval '40 days');
    INSERT INTO missing_receipt_alerts (business_id, vendor_pattern_id, expected_month) VALUES
      ('${BIZ}', '33333333-3333-4333-8333-333333333331', '2026-11'),
      ('${BIZ}', '33333333-3333-4333-8333-333333333332', '2026-11');`);
}, 120_000);

describe("missing receipt alerts", () => {
  it("give the vendor's usual amount in the currency it usually bills in, never averaged across currencies", async () => {
    const { AppStorePg } = await import("../../server/store-pg");
    const alerts = await new AppStorePg().getMissingReceiptAlerts(BIZ);
    const meta = alerts.find((a: { vendorName: string }) => a.vendorName === "Meta Ads");
    expect(meta).toMatchObject({ avgAmountCents: 65000, currency: "USD" });
    expect(alerts.find((a: { vendorName: string }) => a.vendorName === "Unread Vendor").avgAmountCents).toBe(0);
  });

  it("say $650, not ₪650, in the message", async () => {
    const { usualAmount } = await import("../../server/services/missing-receipts");
    expect(usualAmount({ avgAmountCents: 65000, currency: "USD" })).toBe("~$650");
    expect(usualAmount({ avgAmountCents: 1033449, currency: "ILS" })).toBe("~₪10,334");
    expect(usualAmount({ avgAmountCents: 0, currency: null })).toBe("");
  });
});
