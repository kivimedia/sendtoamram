// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";

// SUMIT's expenses bot books every file it gets, so the same invoice twice is an expense counted
// twice. These run the real SQL on an in-memory Postgres; only WhatsApp itself is replaced.

const h = vi.hoisted(() => ({ db: null as unknown as import("@electric-sql/pglite").PGlite }));

vi.mock("../../server/db", () => ({
  pool: {
    query: async (sql: string, params: unknown[] = []) => {
      const r = await h.db.query(sql, params as never[]);
      return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
    },
  },
}));

const bridge = {
  status: "connected",
  error: null as Error | null,
  onSend: null as null | (() => Promise<void>),
  sent: [] as Array<{ to: string; fileName: string; caption?: string; text: string }>,
  reactions: {} as Record<string, { text: string; at: string }>,
  reactionsError: null as Error | null,
  asked: [] as string[][],
};
vi.mock("../../server/services/whatsapp-bridge-client", () => ({
  bridgeGetStatus: vi.fn(async () => ({ status: bridge.status })),
  bridgeSendDocument: vi.fn(async (_biz: string, to: string, file: Buffer, fileName: string, caption?: string) => {
    if (bridge.onSend) await bridge.onSend();
    if (bridge.error) throw bridge.error;
    bridge.sent.push({ to, fileName, caption, text: file.toString() });
    return { ok: true, messageId: `WA-${bridge.sent.length}` };
  }),
  bridgeGetFileReactions: vi.fn(async (_biz: string, ids: string[]) => {
    bridge.asked.push(ids);
    if (bridge.reactionsError) throw bridge.reactionsError;
    return Object.fromEntries(ids.filter((id) => bridge.reactions[id]).map((id) => [id, bridge.reactions[id]]));
  }),
}));
vi.mock("../../server/services/pdf", () => ({ generateMonthlyReport: vi.fn(async () => Buffer.from("%PDF summary")) }));

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOON = new Date("2027-01-07T10:00:00Z"); // 12:00 in Israel
const BOT = "+972553055098";

let n = 0;
async function addDoc(o: Partial<{ source: string; status: string; issuedAt: string; pdf: string; file: boolean }> = {}) {
  n++;
  const id = `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
  const pdf = o.pdf ?? `%PDF-${n}`;
  await h.db.query(
    `INSERT INTO documents (id, business_id, source, type, status, vendor_name, amount_cents, currency, issued_at)
     VALUES ($1,$2,$3,'INVOICE',$4,'Meta Ads',100,'USD',$5)`,
    [id, BIZ, o.source ?? "META_ADS", o.status ?? "PENDING", o.issuedAt ?? "2026-12-20T10:00:00Z"],
  );
  if (o.file !== false) {
    await h.db.query(
      `INSERT INTO document_files (id, document_id, business_id, filename, mime_type, size_bytes, sha256, content)
       VALUES (gen_random_uuid(), $1, $2, $3, 'application/pdf', $4, $5, $6)`,
      [id, BIZ, `inv-${n}.pdf`, pdf.length, `sha-of-${pdf}`, Buffer.from(pdf)],
    );
  }
  return id;
}

async function run(now = NOON) {
  const { deliverNewInvoicesToBots } = await import("../../server/services/bot-delivery");
  return deliverNewInvoicesToBots({ now, gapMs: 0 });
}
const statusOf = async (id: string) =>
  ((await h.db.query(`SELECT status FROM documents WHERE id=$1`, [id])).rows[0] as { status: string }).status;
const later = (minutes: number) => new Date(NOON.getTime() + minutes * 60_000);

beforeAll(async () => {
  h.db = new PGlite();
  await h.db.exec(`
    CREATE TABLE businesses (id uuid PRIMARY KEY, name text);
    CREATE TABLE accountant_contacts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid, name text, email text,
      phone text, auto_monthly_delivery boolean DEFAULT true, monthly_delivery_day int DEFAULT 10, last_delivered_at timestamptz);
    CREATE TABLE monthly_summaries (id uuid, business_id uuid, month_key text, total_documents int, total_amount_cents int,
      delivered_at timestamptz, UNIQUE (business_id, month_key));
    CREATE TABLE documents (id uuid PRIMARY KEY, business_id uuid, source text, type text, status text, vendor_name text,
      amount_cents int, currency text, issued_at timestamptz, category text, created_at timestamptz DEFAULT now(), updated_at timestamptz,
      CONSTRAINT documents_source_check CHECK (source IN ('EMAIL','WHATSAPP')));
    INSERT INTO businesses VALUES ('${BIZ}', 'עסק לדוגמה');`);
  const { ensureBotDeliverySchema } = await import("../../server/services/bot-delivery");
  await ensureBotDeliverySchema();
}, 120_000);

beforeEach(async () => {
  await h.db.exec(`DELETE FROM bot_deliveries; DELETE FROM document_files; DELETE FROM documents;
    DELETE FROM monthly_summaries; DELETE FROM accountant_contacts;`);
  await h.db.query(
    `INSERT INTO accountant_contacts (business_id, name, phone, bot_invoices_since) VALUES ($1, 'עמרם', $2, '2026-12-01T00:00:00Z')`,
    [BIZ, BOT],
  );
  Object.assign(bridge, { status: "connected", error: null, onSend: null, reactions: {}, reactionsError: null });
  bridge.sent.length = 0;
  bridge.asked.length = 0;
});

describe("each new invoice goes to the expenses bot once", () => {
  it("sends a new invoice with no caption, marks it sent, and the next run sends nothing", async () => {
    const id = await addDoc({ pdf: "%PDF-real" });
    expect(await run()).toMatchObject({ sent: 1, problems: [] });
    expect(bridge.sent).toEqual([{ to: "972553055098", fileName: `inv-${n}.pdf`, caption: undefined, text: "%PDF-real" }]);
    expect(await statusOf(id)).toBe("SENT");
    expect(await run(later(10))).toMatchObject({ sent: 0, problems: [] });
    expect(bridge.sent).toHaveLength(1);
  });

  it("does not send twice when two runs overlap", async () => {
    await addDoc();
    bridge.onSend = () => new Promise((r) => setTimeout(r, 50));
    await Promise.all([run(), run()]);
    expect(bridge.sent).toHaveLength(1);
  });

  it("does not send the same file again after the document was deleted and collected again", async () => {
    const id = await addDoc({ pdf: "%PDF-same" });
    await run();
    await h.db.query(`DELETE FROM document_files WHERE document_id=$1`, [id]);
    await h.db.query(`DELETE FROM documents WHERE id=$1`, [id]);
    await addDoc({ pdf: "%PDF-same" });
    await run(later(10));
    expect(bridge.sent).toHaveLength(1);
  });

  it("the monthly run on day 10 sends the bot nothing it already has, even when asked to send again", async () => {
    await addDoc();
    await run();
    const { deliverMonthlyReport, getDeliveryCandidate } = await import("../../server/services/monthly-delivery");
    const biz = (await getDeliveryCandidate(BIZ))!;
    expect((await deliverMonthlyReport(biz, "2026-12")).delivered).toBe(false);
    expect((await deliverMonthlyReport(biz, "2026-12", { resend: true })).delivered).toBe(false);
    expect(bridge.sent).toHaveLength(1);
  });
});

describe("what never goes to the bot", () => {
  it("a document from mail or WhatsApp (it can be an invoice the owner issued to a customer), one waiting for review, one without a file", async () => {
    await addDoc({ source: "EMAIL" });
    await addDoc({ source: "WHATSAPP" });
    await addDoc({ status: "REVIEW" });
    await addDoc({ file: false });
    expect(await run()).toMatchObject({ sent: 0, waitingForReview: 1 });
    expect(bridge.sent).toHaveLength(0);
  });

  it("an older invoice from before the switch-on date", async () => {
    await addDoc({ issuedAt: "2026-10-31T12:00:00Z" });
    await run();
    expect(bridge.sent).toHaveLength(0);
  });

  it("the first run for a new bot contact starts at the current month, with no backlog", async () => {
    await h.db.exec(`UPDATE accountant_contacts SET bot_invoices_since = NULL`);
    await addDoc({ issuedAt: "2026-12-20T10:00:00Z" });
    await addDoc({ issuedAt: "2027-01-05T10:00:00Z" });
    expect(await run()).toMatchObject({ sent: 1 });
  });

  it("anything, when the owner switched automatic sending off, or the accountant has an email or is a person", async () => {
    await addDoc();
    await h.db.exec(`UPDATE accountant_contacts SET auto_monthly_delivery = false`);
    await run();
    await h.db.exec(`UPDATE accountant_contacts SET auto_monthly_delivery = true, email = 'amram@example.com'`);
    await run();
    await h.db.exec(`UPDATE accountant_contacts SET email = NULL, phone = '050-123-4567'`);
    await run();
    expect(bridge.sent).toHaveLength(0);
  });

  it("anything at night in Israel; it goes in the morning", async () => {
    await addDoc();
    await run(new Date("2027-01-07T20:30:00Z")); // 22:30 in Israel
    expect(bridge.sent).toHaveLength(0);
    await run(new Date("2027-01-08T06:05:00Z")); // 08:05
    expect(bridge.sent).toHaveLength(1);
  });
});

describe("when a send fails", () => {
  it("claims nothing while WhatsApp is not linked, says so, and sends once it is back", async () => {
    await addDoc();
    bridge.status = "qr";
    const result = await run();
    expect(result.sent).toBe(0);
    expect(result.problems[0]).toContain("not linked");
    bridge.status = "connected";
    expect(await run(later(10))).toMatchObject({ sent: 1, problems: [] });
  });

  it("tries again an hour later when the sender says nothing went out, three times at most", async () => {
    const id = await addDoc();
    bridge.error = new Error('Bridge API /x failed (500): {"message":"bad-request"}');
    await run();
    await run(later(10)); // too early, not a try
    await run(later(61));
    const third = await run(later(122));
    expect(third.problems[0]).toContain("3");
    bridge.error = null;
    await run(later(200));
    expect(bridge.sent).toHaveLength(0);
    expect(await statusOf(id)).toBe("PENDING");
  });

  it("never sends again by itself when it is unclear whether the file arrived", async () => {
    await addDoc();
    bridge.error = new Error("fetch failed: socket hang up");
    const first = await run();
    expect(first.problems[0]).toContain("unclear");
    bridge.error = null;
    const second = await run(later(24 * 60));
    expect(bridge.sent).toHaveLength(0);
    expect(second.problems[0]).toContain("unclear");
  });

  it("one bad file does not hold back the next one", async () => {
    await addDoc();
    await addDoc();
    let first = true;
    bridge.onSend = async () => { if (first) { first = false; throw new Error("fetch failed"); } };
    expect(await run()).toMatchObject({ sent: 1 });
  });
});

describe("the bot's tick on a file we sent", () => {
  const tickOf = async (id: string) =>
    (await h.db.query(`SELECT bot_reaction AS r, bot_reaction_at AS at FROM bot_deliveries WHERE document_id = $1`, [id])).rows[0] as
      { r: string | null; at: Date | null };

  it("is written down once it comes, and then nobody asks again", async () => {
    const id = await addDoc();
    expect(await run()).toMatchObject({ sent: 1, ticked: [], notTicked: [expect.stringContaining("Meta Ads")] });
    bridge.reactions["WA-1"] = { text: "✅", at: "2027-01-07T10:00:09.000Z" };
    expect(await run(later(10))).toMatchObject({ sent: 0, problems: [], ticked: [expect.stringContaining("✅")], notTicked: [] });
    expect(await tickOf(id)).toMatchObject({ r: "✅", at: new Date("2027-01-07T10:00:09.000Z") });
    const asked = bridge.asked.length;
    await run(later(20));
    expect(bridge.asked).toHaveLength(asked);
  });

  it("a missing tick is reported but is never a problem and never causes a second send", async () => {
    await addDoc();
    await run();
    expect(await run(later(24 * 60))).toMatchObject({ sent: 0, problems: [], notTicked: [expect.stringContaining("Meta Ads")] });
    expect(bridge.sent).toHaveLength(1);
    const asked = bridge.asked.length;
    await run(later(8 * 24 * 60)); // a week on, it stops asking
    expect(bridge.asked).toHaveLength(asked);
  });

  it("a sender that cannot tell (an older version, or down) changes nothing for the invoices", async () => {
    await addDoc();
    bridge.reactionsError = new Error("Bridge API /x failed (404): not found");
    expect(await run()).toMatchObject({ sent: 1, problems: [] });
    await addDoc();
    expect(await run(later(10))).toMatchObject({ sent: 1, problems: [] });
  });
});
