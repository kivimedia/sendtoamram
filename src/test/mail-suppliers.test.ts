// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";

// An account whose accountant is an expenses bot reads only the bills of suppliers its owner listed.
// Real SQL on an in-memory Postgres, both readers and the bot delivery as they run on the server;
// only Gmail, the AI and WhatsApp are replaced.

const h = vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://test";
  return { db: null as unknown as import("@electric-sql/pglite").PGlite };
});
vi.mock("../../server/db", () => ({
  pool: {
    query: async (sql: string, params: unknown[] = []) => {
      const r = await h.db.query(sql, params as never[]);
      return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
    },
  },
}));
vi.mock("../../server/services/oauth", () => ({ getValidAccessToken: vi.fn(async () => "token") }));

const ai = { bills: {} as Record<string, any>, fail: new Set<string>(), asked: [] as string[] };
const key = (text: string) => text.match(/Subject: (.*)/)![1];
const read = (header: string) => {
  const subject = key(header);
  ai.asked.push(subject);
  if (ai.fail.has(subject)) throw new Error("the AI is down");
  return {
    isReceipt: true, vendorName: "V", amountCents: 10000, currency: "ILS", vatCents: null, issuedAt: "", type: "RECEIPT",
    category: "כללי", confidence: 0.9, issuerName: null, issuerTaxNumber: null, documentNumber: null, ownerIsIssuer: false,
    ...ai.bills[subject],
  };
};
vi.mock("../../server/services/ai", () => ({
  isAiEnabled: () => true,
  readMailBill: vi.fn(async (_b: string, mail: { header: string }) => read(mail.header)),
  extractInvoiceFromText: vi.fn(async (_b: string, text: string) => read(text)),
  extractInvoiceFromPdf: vi.fn(async (_b: string, base64: string) => read(Buffer.from(base64, "base64").toString())),
  extractInvoiceFromImage: vi.fn(async () => read("Subject: image")),
}));

const sentToBot: string[] = [];
vi.mock("../../server/services/whatsapp-bridge-client", () => ({
  bridgeGetStatus: vi.fn(async () => ({ status: "connected" })),
  bridgeSendDocument: vi.fn(async (_b: string, _to: string, _file: Buffer, name: string) => {
    sentToBot.push(name);
    return { ok: true, messageId: `WA-${sentToBot.length}` };
  }),
  bridgeGetFileReactions: vi.fn(async () => ({})),
}));

const BIZ = "11111111-1111-4111-8111-111111111111";
const INBOX = "33333333-3333-4333-8333-333333333333";
const OAUTH = "44444444-4444-4444-8444-444444444444";
const POWER = "noreplys@power.example.co.il";

// ─── a Gmail mailbox ───
interface Mail { id: string; message: any; file?: string }
let mailbox: Mail[] = [];
let queries: string[] = [];
let n = 0;
let gmailDown = false;
interface MailInput {
  from: string; subject: string; at?: string; pdf?: string | false; pdfs?: string[]; labels?: string[];
  headers?: Record<string, string>; auth?: string | null; html?: string; bill?: Record<string, unknown>;
}
function addMail(o: MailInput): string {
  const id = `m${++n}`;
  const domain = o.from.replace(/>.*$/, "").split("@").pop()!;
  const names = o.pdfs ?? (o.pdf === false ? [] : [o.pdf ?? "receipt.pdf"]);
  const auth = o.auth === undefined ? `mx.google.com; dkim=pass header.i=@${domain}; dmarc=pass (p=NONE) header.from=${domain}` : o.auth;
  if (o.bill) ai.bills[o.subject] = o.bill;
  mailbox.unshift({
    id,
    // The PDF carries its subject, so the old readers' AI stand-in can tell which mail it reads.
    file: `%PDF-1.4\nSubject: ${o.subject}\n${id}`,
    message: {
      id, threadId: id, snippet: "", labelIds: o.labels ?? ["INBOX"],
      internalDate: String(Date.parse(o.at ?? "2026-12-10T08:00:00Z")),
      payload: {
        mimeType: "multipart/mixed",
        headers: [
          ...(auth ? [{ name: "Authentication-Results", value: auth }] : []),
          { name: "From", value: o.from }, { name: "Subject", value: o.subject },
          ...Object.entries(o.headers ?? {}).map(([name, value]) => ({ name, value })),
        ],
        parts: [
          { mimeType: "text/html", body: { size: 1, data: Buffer.from(o.html ?? "<p>שלום</p>").toString("base64url") } },
          ...names.map((filename, i) => ({ mimeType: "application/octet-stream", filename, body: { size: 9000, attachmentId: `a${i}` } })),
        ],
      },
    },
  });
  return id;
}
vi.stubGlobal("fetch", async (input: string) => {
  const url = new URL(String(input));
  const path = url.pathname.replace("/gmail/v1/users/me", "");
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (path === "/profile") return json({ historyId: `h${n}` });
  if (path === "/history") {
    const from = Number(url.searchParams.get("startHistoryId")!.slice(1));
    return json({ history: mailbox.filter((m) => Number(m.id.slice(1)) > from).reverse()
      .map((m) => ({ messagesAdded: [{ message: { id: m.id } }] })) });
  }
  if (path === "/messages") {
    queries.push(url.searchParams.get("q")!);
    return json({ messages: mailbox.map((m) => ({ id: m.id })) });
  }
  const [, id, attachment] = path.match(/^\/messages\/([^/]+)(\/attachments\/.+)?$/)!;
  const mail = mailbox.find((m) => m.id === id);
  if (gmailDown) return json({ error: "backend error" }, 503);
  if (!mail) return json({ error: "not found" }, 404);
  return json(attachment ? { data: Buffer.from(mail.file!).toString("base64url") } : mail.message);
});

const q = async (sql: string, params: unknown[] = []) => (await h.db.query(sql, params as never[])).rows as any[];
const sync = async () => (await import("../../server/services/gmail-sync")).syncGmailInbox(INBOX);
const docs = () => q(`SELECT id, vendor_name AS vendor, status, mail_hold AS hold, amount_cents AS cents, type FROM documents ORDER BY created_at, id`);
const seen = async () => Object.fromEntries((await q(`SELECT gmail_message_id AS id, outcome FROM mail_seen`)).map((r) => [r.id, r.outcome]));
const setup = async (extra: object = {}) =>
  (await import("../../server/services/mail-suppliers")).setUpMailRules(BIZ, {
    since: "2026-12-01T00:00:00Z", taxNumber: "512345678",
    suppliers: [{ sender: POWER, label: "חברת החשמל" }, { sender: "@road.example", label: "כביש אגרה" },
      { sender: "no_reply@store.example", label: "חנות", bodyIsReceipt: true }],
    ...extra,
  });
const release = async (id: string) => {
  const { store } = await import("../../server/store");
  return store.updateDocument(BIZ, id, { status: "pending" });
};
const toBot = async () => {
  const { deliverNewInvoicesToBots } = await import("../../server/services/bot-delivery");
  return deliverNewInvoicesToBots({ now: new Date("2026-12-28T10:00:00Z"), gapMs: 0 });
};
const switchOn = async () => (await import("../../server/services/mail-suppliers")).setMailSending(BIZ, "2026-12-01T00:00:00Z");

beforeAll(async () => {
  h.db = new PGlite();
  await h.db.exec(`
    CREATE TABLE businesses (id uuid PRIMARY KEY, name text, accountant_display_name text, currency text, timezone text,
      onboarding_completed_at timestamptz, stripe_customer_id text, stripe_subscription_id text, subscription_status text,
      onboarding_paid boolean, created_at timestamptz, updated_at timestamptz);
    CREATE TABLE users (id uuid PRIMARY KEY, email text, full_name text);
    CREATE TABLE business_members (business_id uuid, user_id uuid, role text);
    CREATE TABLE accountant_contacts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid, name text, email text,
      phone text, auto_monthly_delivery boolean DEFAULT true, monthly_delivery_day int DEFAULT 10, last_delivered_at timestamptz);
    CREATE TABLE inbox_connections (id uuid PRIMARY KEY, business_id uuid, user_id uuid, provider text, email text, status text,
      auth_method text, oauth_connection_id uuid, last_sync_at timestamptz, gmail_history_id text, created_at timestamptz, updated_at timestamptz);
    CREATE TABLE oauth_connections (id uuid PRIMARY KEY, business_id uuid, provider text, external_account_id text, email text,
      access_token text, refresh_token text, token_type text, scope text, expires_at timestamptz, created_at timestamptz, updated_at timestamptz);
    CREATE TABLE vendor_category_mappings (id uuid, business_id uuid, vendor_name_normalized text, vendor_name_original text, category text,
      correction_count int DEFAULT 0, updated_at timestamptz, UNIQUE (business_id, vendor_name_normalized));
    CREATE TABLE scan_jobs (id uuid PRIMARY KEY, business_id uuid, inbox_connection_id uuid, status text DEFAULT 'DISCOVERING',
      current_pass text, gmail_query text, discovery_page_token text, total_discovered int DEFAULT 0, total_to_process int DEFAULT 0,
      processed_count int DEFAULT 0, documents_created int DEFAULT 0, skipped_count int DEFAULT 0, error_count int DEFAULT 0,
      ai_total int DEFAULT 0, ai_processed int DEFAULT 0, after_date date, last_error text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz);
    CREATE TABLE scan_queue (id uuid PRIMARY KEY, scan_job_id uuid, gmail_message_id text, status text DEFAULT 'PENDING',
      needs_ai boolean DEFAULT false, document_id uuid, error_message text, created_at timestamptz DEFAULT now(),
      UNIQUE (scan_job_id, gmail_message_id));
    CREATE TABLE documents (id uuid PRIMARY KEY, business_id uuid, inbox_connection_id uuid, source text, type text, status text,
      vendor_name text, amount_cents int, currency text, vat_cents int, issued_at timestamptz, confidence numeric, category text,
      raw_text text, gmail_message_id text, comments text, created_at timestamptz DEFAULT clock_timestamp(), updated_at timestamptz,
      CONSTRAINT documents_source_check CHECK (source IN ('EMAIL','WHATSAPP')),
      CONSTRAINT documents_type_check CHECK (type IN ('INVOICE','RECEIPT','SUBSCRIPTION','PAYMENT_CONFIRMATION')),
      CONSTRAINT documents_status_check CHECK (status IN ('SENT','PENDING','REVIEW')));
    ALTER TABLE scan_queue ADD FOREIGN KEY (document_id) REFERENCES documents(id);
    INSERT INTO users VALUES ('55555555-5555-4555-8555-555555555555', 'owner@example.com', 'Dana Example');
    INSERT INTO business_members VALUES ('${BIZ}', '55555555-5555-4555-8555-555555555555', 'OWNER');
    INSERT INTO oauth_connections (id, business_id, provider, email) VALUES ('${OAUTH}', '${BIZ}', 'gmail', 'owner@example.com');`);
  await (await import("../../server/services/bot-delivery")).ensureBotDeliverySchema();
}, 120_000);

beforeEach(async () => {
  await h.db.exec(`DELETE FROM scan_queue; DELETE FROM bot_deliveries; DELETE FROM document_files; DELETE FROM documents; DELETE FROM mail_seen;
    DELETE FROM mail_suppliers; DELETE FROM accountant_contacts; DELETE FROM businesses; DELETE FROM inbox_connections;
    DELETE FROM scan_jobs;
    INSERT INTO businesses (id, name) VALUES ('${BIZ}', 'Example Events');
    INSERT INTO accountant_contacts (business_id, name, phone, bot_invoices_since) VALUES ('${BIZ}', 'Amram', '+972553055098', '2026-09-01');
    INSERT INTO inbox_connections (id, business_id, provider, email, status, auth_method, oauth_connection_id)
      VALUES ('${INBOX}', '${BIZ}', 'GMAIL', 'owner@example.com', 'CONNECTED', 'OAUTH', '${OAUTH}');`);
  mailbox = []; queries = []; n = 0; gmailDown = false; sentToBot.length = 0;
  Object.assign(ai, { bills: {}, fail: new Set(), asked: [] });
});

describe("the 5-minute pickup", () => {
  it("takes a listed supplier's bill with its file, once", async () => {
    await setup();
    addMail({ from: `"IEC" <${POWER}>`, subject: "קבלה" });
    addMail({ from: "6 North <info@mail.road.example>", subject: "Your documents", bill: { amountCents: 4200 } });
    expect(await sync()).toMatchObject({ newDocuments: 2 });
    expect(await docs()).toMatchObject([
      { vendor: "חברת החשמל", status: "PENDING", hold: null, cents: 10000 },
      { vendor: "כביש אגרה", status: "PENDING", hold: null, cents: 4200 },
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM document_files`)).toEqual([{ n: 2 }]);
    expect(await sync()).toMatchObject({ newDocuments: 0, aiRead: 0 });
  });

  it("never keeps an invoice the owner issued, however it comes back to the mailbox", async () => {
    await setup();
    addMail({ from: "owner@example.com", subject: "חשבונית ללקוח", labels: ["SENT"] });
    addMail({ from: "owner@example.com", subject: "חשבונית עותק" });
    addMail({ from: "no-reply@greeninvoice.co.il", subject: "חשבונית 101", bill: { ownerIsIssuer: true } });
    addMail({ from: "no-reply@greeninvoice.co.il", subject: "חשבונית 102", bill: { ownerIsIssuer: null, issuerTaxNumber: "51-2345678" } });
    await sync();
    expect(await docs()).toEqual([]);
    expect(await seen()).toEqual({ m1: "own_or_junk", m2: "own_or_junk", m3: "own_invoice", m4: "own_invoice" });
    expect(ai.asked).toHaveLength(2); // the first two were not even opened by the reader
  });

  it("asks the owner when the issuer carries the owner's own name", async () => {
    await setup({ suppliers: [{ sender: POWER, label: "P" }] });
    addMail({ from: POWER, subject: "invoice", bill: { issuerName: "Example Events Ltd." } });
    await sync();
    expect(await docs()).toMatchObject([{ status: "REVIEW", hold: "maybe_own" }]);
  });

  it("leaves private mail closed and drops forwards, updates and what is not a bill", async () => {
    await setup();
    addMail({ from: "friend@gmail.com", subject: "photos from Saturday", pdf: "menu.pdf" });
    addMail({ from: "family@gmail.com", subject: "Fwd: קבלה מחברת החשמל" });
    addMail({ from: "family@gmail.com", subject: "קבלה", headers: { "In-Reply-To": "<1@x>" } });
    addMail({ from: "6cn@road.example", subject: "עדכון פרטי מנוי", bill: { isReceipt: false } });
    await sync();
    expect(await docs()).toEqual([]);
    expect(await seen()).toEqual({ m1: "not_a_bill", m2: "forward_or_reply", m3: "forward_or_reply", m4: "not_a_bill" });
    expect(ai.asked).toEqual(["עדכון פרטי מנוי"]);
  });

  it.each([
    ["an unknown sender", { from: "billing@city.example", subject: "ארנונה" }, "unknown_sender"],
    ["a faked supplier address", { from: `"IEC" <${POWER}>`, subject: "קבלה", auth: "mx.google.com; spf=fail (dmarc=pass header.from=power.example.co.il) smtp.mailfrom=evil.example; dmarc=fail header.from=power.example.co.il" }, "unverified_sender"],
    ["checks that another server wrote", { from: POWER, subject: "קבלה", auth: "evil.example; dmarc=pass header.from=power.example.co.il" }, "unverified_sender"],
    ["no checks at all", { from: POWER, subject: "קבלה", auth: null }, "unverified_sender"],
    ["a supplier's name on a stranger's address", { from: `"${POWER}" <x@stranger.example>`, subject: "קבלה" }, "unknown_sender"],
    ["a lookalike domain", { from: "bills@notroad.example", subject: "invoice" }, "unknown_sender"],
    ["no amount", { from: POWER, subject: "קבלה", bill: { amountCents: 0 } }, "no_amount"],
    ["a link instead of a file", { from: POWER, subject: "קבלה", pdf: false }, "no_file"],
    ["two files, neither named as the bill", { from: POWER, subject: "קבלה", pdfs: ["a.pdf", "b.pdf"] }, "several_files"],
    ["a bill from before the start", { from: POWER, subject: "קבלה", bill: { issuedAt: "2026-11-20" } }, "before_start"],
  ] as Array<[string, MailInput, string]>)("%s waits for the owner", async (_name, mail, hold) => {
    await setup();
    addMail(mail);
    await sync();
    expect(await docs()).toMatchObject([{ status: "REVIEW", hold }]);
    await switchOn();
    expect((await toBot()).sent).toBe(0);
  });

  it("does not open mail from before the start date, and asks Gmail for no sent mail", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה", at: "2026-11-30T08:00:00Z" });
    await sync();
    expect(await seen()).toEqual({ m1: "too_old" });
    expect(queries[0]).toContain("after:2026/11/30");
    expect(queries[0]).toContain("-in:sent");
    expect(queries[0]).toContain(`from:${POWER}`);
  });

  it("turns a receipt that is only a mail into a PDF, for the suppliers that work this way", async () => {
    await setup();
    addMail({ from: "no_reply@store.example", subject: "Your receipt", pdf: false, html: "<style>x{}</style><p>iCloud+</p><p>11.90 &#8362;</p>", bill: { amountCents: 1190 } });
    await sync();
    expect(await docs()).toMatchObject([{ vendor: "חנות", status: "PENDING", cents: 1190 }]);
    const [file] = await q(`SELECT mime_type AS mime, content FROM document_files`);
    expect(file.mime).toBe("application/pdf");
    expect(Buffer.from(file.content).subarray(0, 5).toString()).toBe("%PDF-");
  }, 30_000);

  it("counts a bill and the receipt that pays it as one payment, and next month's bill as a new one", async () => {
    await setup();
    addMail({ from: POWER, subject: "bill dec", at: "2026-12-02T08:00:00Z", bill: { type: "INVOICE" } });
    addMail({ from: POWER, subject: "receipt dec", at: "2026-12-12T08:00:00Z", bill: { type: "RECEIPT" } });
    addMail({ from: POWER, subject: "bill jan", at: "2027-01-02T08:00:00Z", bill: { type: "INVOICE" } });
    addMail({ from: POWER, subject: "receipt jan", at: "2027-01-12T08:00:00Z", bill: { type: "RECEIPT" } });
    await sync();
    expect((await docs()).map((d) => [d.type, d.status, d.hold])).toEqual([
      ["INVOICE", "PENDING", null], ["RECEIPT", "IGNORED", "paired"], ["INVOICE", "PENDING", null], ["RECEIPT", "IGNORED", "paired"],
    ]);
  });

  it("keeps the same price every month as separate payments", async () => {
    await setup();
    addMail({ from: POWER, subject: "receipt a", at: "2026-12-02T08:00:00Z" });
    addMail({ from: POWER, subject: "receipt b", at: "2026-12-30T08:00:00Z" });
    await sync();
    expect((await docs()).map((d) => d.status)).toEqual(["PENDING", "PENDING"]);
  });

  it("takes the invoice when one mail carries it together with its receipt, and keeps equal charges apart", async () => {
    await setup({ suppliers: [{ sender: "invoice+statements@mail.ai.example", label: "AI" }] });
    const from = '"AI, PBC" <invoice+statements@mail.ai.example>';
    // The reader may call the same kind of mail an invoice one day and a receipt the next.
    addMail({ from, subject: "Your receipt #1", at: "2026-12-07T08:00:00Z", pdfs: ["Invoice-AB12-0001.pdf", "Receipt-2654-5467.pdf"], bill: { type: "INVOICE", documentNumber: "AB12-0001" } });
    addMail({ from, subject: "Your receipt #2", at: "2026-12-11T08:00:00Z", pdfs: ["Receipt-2932-7554.pdf", "Invoice-AB12-0002.pdf"], bill: { type: "RECEIPT", documentNumber: "AB12-0002" } });
    await sync();
    expect((await docs()).map((d) => [d.status, d.hold])).toEqual([["PENDING", null], ["PENDING", null]]);
    expect((await q(`SELECT filename FROM document_files ORDER BY filename`)).map((f) => f.filename))
      .toEqual(["Invoice-AB12-0001.pdf", "Invoice-AB12-0002.pdf"]);
  });

  it("still asks when a mail carries more than one invoice", async () => {
    await setup();
    addMail({ from: POWER, subject: "bills", pdfs: ["Invoice-1.pdf", "Invoice-2.pdf", "Receipt-1.pdf"] });
    await sync();
    expect(await docs()).toMatchObject([{ status: "REVIEW", hold: "several_files" }]);
  });

  it("shows the owner a listed address's bill that is only a link, and still drops its other mail", async () => {
    await setup({ suppliers: [{ sender: "monthly@phoneinv.example", label: "סלולר" }, { sender: "@road.example", label: "כביש" }] });
    const link = { pdf: false as const, bill: { isReceipt: false, amountCents: 0 } };
    addMail({ from: "monthly@phoneinv.example", subject: "חשבונית לתקופה 10/11 - 10/12 מחכה לך", ...link });
    addMail({ from: "monthly@phoneinv.example", subject: "מבצע לחג", ...link });
    addMail({ from: "news@road.example", subject: "חשבונית דיגיטלית: מצטרפים וחוסכים", ...link });
    addMail({ from: "monthly@phoneinv.example", subject: "חשבונית מזויפת", auth: null, ...link });
    await sync();
    expect(await docs()).toMatchObject([
      { vendor: "סלולר", status: "REVIEW", hold: "no_file" }, { status: "REVIEW", hold: "unverified_sender" },
    ]);
    expect(await seen()).toMatchObject({ m2: "not_a_bill", m3: "not_a_bill" });
    await switchOn();
    expect((await toBot()).sent).toBe(0);
  });

  it("saves nothing unread and loses nothing while the AI is down", async () => {
    await setup();
    await h.db.exec(`UPDATE inbox_connections SET gmail_history_id = 'h0'`);
    addMail({ from: POWER, subject: "קבלה" });
    ai.fail.add("קבלה");
    await sync();
    expect(await docs()).toEqual([]);
    expect(await q(`SELECT state FROM mail_seen`)).toEqual([{ state: "failed" }]); // on record, to be tried again
    ai.fail.clear();
    await sync(); // too early for another try
    expect(await docs()).toEqual([]);
    await h.db.exec(`UPDATE mail_seen SET at = now() - interval '31 minutes'`);
    await sync();
    expect(await docs()).toMatchObject([{ status: "PENDING" }]);
    expect(await q(`SELECT gmail_history_id AS h FROM inbox_connections`)).toEqual([{ h: "h1" }]);
  });

  it("gives an unreadable mail to the owner in the end", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה" });
    ai.fail.add("קבלה");
    for (let i = 0; i < 5; i++) {
      await sync();
      await h.db.exec(`UPDATE mail_seen SET at = now() - interval '31 minutes'`);
    }
    expect(await docs()).toMatchObject([{ status: "REVIEW", hold: "unreadable" }]);
  });

  it("a long Gmail outage loses no bill", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה" });
    gmailDown = true;
    for (let i = 0; i < 7; i++) {
      await sync();
      await h.db.exec(`UPDATE mail_seen SET at = now() - interval '7 hours'`);
    }
    gmailDown = false;
    await sync();
    expect(await docs()).toMatchObject([{ status: "PENDING" }]);
  });

  it("asks the owner when a receipt may be last month's payment or a new month's bill", async () => {
    await setup();
    addMail({ from: POWER, subject: "dec", at: "2026-12-02T08:00:00Z", bill: { type: "INVOICE" } });
    addMail({ from: POWER, subject: "jan", at: "2027-01-02T08:00:00Z", bill: { type: "RECEIPT" } });
    await sync();
    expect((await docs()).map((d) => [d.status, d.hold])).toEqual([["PENDING", null], ["REVIEW", "maybe_paired"]]);
    expect(await release((await docs())[1].id)).toMatchObject({ status: "pending" });
  });

  it("two runs at once read a mail once", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה" });
    await Promise.all([sync(), sync()]);
    expect(await docs()).toHaveLength(1);
  });
});

describe("which accounts work this way", () => {
  it("an expenses-bot account does from its first mail, with an empty list: everything waits", async () => {
    addMail({ from: POWER, subject: "קבלה", at: new Date().toISOString() });
    await sync();
    expect(await docs()).toMatchObject([{ status: "REVIEW", hold: "unknown_sender" }]);
    // Adding an email for the accountant later does not open the mailbox again.
    await h.db.exec(`UPDATE accountant_contacts SET email = 'cpa@example.com'`);
    expect(await (await import("../../server/services/mail-suppliers")).loadMailRules(BIZ)).not.toBeNull();
  });

  it("any other account reads as before", async () => {
    await h.db.exec(`UPDATE accountant_contacts SET phone = '0501234567'`);
    addMail({ from: "billing@city.example", subject: "invoice" });
    await sync();
    expect(await docs()).toMatchObject([{ status: "PENDING", hold: null }]);
    expect(await q(`SELECT count(*)::int AS n FROM mail_seen`)).toEqual([{ n: 0 }]);
  });
});

describe("the owner's word", () => {
  it("approving a bill adds its sender, and the next one comes in by itself", async () => {
    await setup();
    addMail({ from: "City <billing@city.example>", subject: "ארנונה 1", bill: { issuerName: "City Hall" } });
    await sync();
    await release((await docs())[0].id);
    addMail({ from: "billing@city.example", subject: "ארנונה 2", at: "2026-12-20T08:00:00Z" });
    await sync();
    expect((await docs()).map((d) => [d.vendor, d.status, d.hold])).toEqual([["City Hall", "PENDING", null], ["City Hall", "PENDING", null]]);
  });

  it("approving a new supplier's bill and its receipt still counts one payment", async () => {
    await setup();
    addMail({ from: "billing@city.example", subject: "bill", at: "2026-12-02T08:00:00Z", bill: { type: "INVOICE" } });
    addMail({ from: "billing@city.example", subject: "receipt", at: "2026-12-05T08:00:00Z", bill: { type: "RECEIPT" } });
    await sync();
    const [bill, receipt] = await docs();
    await release(bill.id);
    await release(receipt.id);
    expect((await docs()).map((d) => [d.status, d.hold])).toEqual([["PENDING", null], ["IGNORED", "paired"]]);
    // The owner has the last word: taken back and approved again, it goes.
    await release(receipt.id);
    await release(receipt.id);
    expect((await docs())[1]).toMatchObject({ status: "PENDING", hold: null });
  });

  it("on a shared invoicing service only that one business is added", async () => {
    await setup();
    addMail({ from: "no-reply@greeninvoice.co.il", subject: "חשבונית 1", bill: { issuerName: 'קייטרינג בע"מ' } });
    await sync();
    await release((await docs())[0].id);
    addMail({ from: "no-reply@greeninvoice.co.il", subject: "חשבונית 2", at: "2026-12-20T08:00:00Z", bill: { issuerName: "קייטרינג", amountCents: 500 } });
    addMail({ from: "no-reply@greeninvoice.co.il", subject: "חשבונית 3", bill: { issuerName: "עסק אחר" } });
    await sync();
    expect((await docs()).map((d) => d.hold)).toEqual([null, null, "unknown_sender"]);
  });

  it("approving a mail whose sender was not proven lets that bill go and adds nobody", async () => {
    await setup({ suppliers: [] });
    addMail({ from: "billing@city.example", subject: "ארנונה", auth: null });
    await sync();
    await release((await docs())[0].id);
    expect(await docs()).toMatchObject([{ status: "PENDING", hold: null }]);
    expect(await q(`SELECT * FROM mail_suppliers`)).toEqual([]);
  });

  it("taking back an ignore is not an approval", async () => {
    await setup();
    addMail({ from: "billing@city.example", subject: "ארנונה" });
    await sync();
    const [{ id }] = await docs();
    await h.db.query(`UPDATE documents SET status = 'IGNORED' WHERE id = $1`, [id]);
    await release(id);
    expect(await docs()).toMatchObject([{ status: "REVIEW", hold: "unknown_sender" }]);
  });

  it("refuses a sender that would let anyone in", async () => {
    const { addMailSupplier } = await import("../../server/services/mail-suppliers");
    for (const sender of ["@gmail.com", "@greeninvoice.co.il", "no-reply@greeninvoice.co.il", "@il", "power", "a b@x.com"]) {
      await expect(addMailSupplier(BIZ, { sender }), sender).rejects.toMatchObject({ statusCode: 400 });
    }
  });

  it("removing a supplier holds what has not gone out yet", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה" });
    await sync();
    const { removeMailSupplier, listMailSuppliers } = await import("../../server/services/mail-suppliers");
    await removeMailSupplier(BIZ, (await listMailSuppliers(BIZ)).find((s) => s.sender === POWER)!.id);
    expect(await docs()).toMatchObject([{ status: "REVIEW", hold: "unknown_sender" }]);
  });
});

describe("to the expenses bot", () => {
  it("nothing mailed goes before mail is switched on; then exactly the dry-run list goes, once", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה", pdf: "receipt-power.pdf" });
    addMail({ from: "billing@city.example", subject: "ארנונה" });
    await sync();
    const { mailBillsDryRun } = await import("../../server/services/mail-suppliers");
    const list = await mailBillsDryRun(BIZ);
    expect(list).toMatchObject({ on: true, sendingSince: null, wouldGo: [{ file: "receipt-power.pdf" }], waiting: [{ hold: "unknown_sender" }] });
    expect((await toBot()).sent).toBe(0);
    await switchOn();
    expect((await toBot()).sent).toBe(1);
    expect((await toBot()).sent).toBe(0);
    expect(sentToBot).toEqual(["receipt-power.pdf"]);
  });

  it("an older bill goes only on the owner's word", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה", bill: { issuedAt: "2026-11-20" } });
    await sync();
    await switchOn();
    expect((await toBot()).sent).toBe(0);
    await release((await docs())[0].id);
    expect((await toBot()).sent).toBe(1);
  });
});

describe("the 3-year scan", () => {
  const JOB = "66666666-6666-4666-8666-666666666666";
  const scan = async () => {
    const { processScanJobs } = await import("../../server/services/deep-scan");
    await h.db.query(`INSERT INTO scan_jobs (id, business_id, inbox_connection_id, gmail_query) VALUES ($1, $2, $3, 'q')`, [JOB, BIZ, INBOX]);
    for (let i = 0; i < 8; i++) await processScanJobs();
    expect(await q(`SELECT status FROM scan_jobs`)).toEqual([{ status: "COMPLETED" }]);
  };

  it("judges by the same rules, and the pickup afterwards adds nothing twice", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה" });
    addMail({ from: "billing@city.example", subject: "ארנונה" });
    addMail({ from: "owner@example.com", subject: "חשבונית ללקוח", labels: ["SENT"] });
    addMail({ from: "friend@gmail.com", subject: "photos", pdf: "x.pdf" });
    await scan();
    expect((await docs()).map((d) => d.hold).sort()).toEqual(["unknown_sender", null].sort());
    await sync();
    expect(await docs()).toHaveLength(2);
  });

  it("leaves a mail the AI could not read to the pickup", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה" });
    ai.fail.add("קבלה");
    await scan();
    ai.fail.clear();
    await h.db.exec(`UPDATE mail_seen SET at = now() - interval '31 minutes'`);
    await sync();
    expect(await docs()).toMatchObject([{ status: "PENDING" }]);
  });

  it("a mail it could not read comes in later, though the pickup is already past it", async () => {
    await setup();
    addMail({ from: POWER, subject: "קבלה" });
    await h.db.exec(`UPDATE inbox_connections SET gmail_history_id = 'h1'`);
    ai.fail.add("קבלה");
    await scan();
    ai.fail.clear();
    await h.db.exec(`UPDATE mail_seen SET at = now() - interval '31 minutes'`);
    await sync();
    expect(await docs()).toMatchObject([{ status: "PENDING" }]);
  });

  it("for any other account, takes back what the AI says is not a bill", async () => {
    await h.db.exec(`UPDATE accountant_contacts SET phone = '0501234567'`);
    addMail({ from: "shop@x.example", subject: "invoice", bill: { isReceipt: true } });
    addMail({ from: "client@y.example", subject: "floor plan", pdf: "plan.pdf", bill: { isReceipt: false } });
    await scan();
    expect(await docs()).toHaveLength(1);
  });
});
