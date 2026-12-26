import { randomUUID } from "crypto";
import { pool } from "../db";
import { ensureAdInvoiceSchema } from "./ad-invoices";
import { expenseBotNumber } from "./expense-bots";

// Which mailed bills count for an account that reads only the suppliers its owner listed. Such an
// account feeds a bot that books every file as an expense, so a wrong document costs real money:
// a listed supplier's bill is taken, anything else that looks like a bill waits for the owner's
// word, and an invoice the owner issued to a customer is never kept.

/** Why a bill waits for the owner. "paired" is kept aside: the same payment is already counted. */
export type MailHold =
  | "unknown_sender" | "unverified_sender" | "maybe_own" | "reply" | "no_amount"
  | "no_file" | "several_files" | "before_start" | "unreadable" | "maybe_paired" | "paired";

export interface MailSupplier {
  id: string;
  /** A full address ("bills@example.com") or a whole domain ("@example.com"). */
  sender: string;
  /** Set for a shared invoicing service, where many businesses mail from one address. */
  issuer: string | null;
  label: string;
  /** This supplier's receipt is the mail itself, with no file attached (Apple). */
  bodyIsReceipt: boolean;
}

export interface MailRules {
  businessId: string;
  since: Date;
  taxNumber: string | null;
  ownNames: string[];
  ownAddresses: string[];
  suppliers: MailSupplier[];
}

// One address here mails for thousands of businesses, the owner's own invoices included.
const SHARED_SENDERS = [
  "greeninvoice.co.il", "morning.co", "morning.co.il", "icount.co.il", "sumit.co.il", "ezcount.co.il",
  "invoice4u.co.il", "rivhit.co.il", "payplus.co.il", "cardcom.co.il", "cardcom.solutions", "upay.co.il",
  "tranzila.com", "meshulam.co.il", "grow.business", "stripe.com", "paypal.com", "paypal.co.il", "paddle.com",
];
// Anyone can open an address here, so the domain alone says nothing about the sender.
const PUBLIC_MAIL_DOMAINS = [
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com",
  "walla.co.il", "walla.com", "zahav.net.il", "netvision.net.il", "bezeqint.net", "012.net.il",
];

const underDomain = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);
const hostOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);
export const isSharedSender = (address: string) => SHARED_SENDERS.some((d) => underDomain(hostOf(address), d));

let schemaReady: Promise<void> | null = null;

export function ensureMailSchema(): Promise<void> {
  schemaReady ??= (async () => {
    await ensureAdInvoiceSchema();
    // The mailboxes are read every 5 minutes, and altering tables locks them. mail_seen is made last,
    // so once it is there the rest is too (a later change here needs its own check).
    const ready = await pool.query<{ done: boolean }>(`SELECT to_regclass('mail_seen') IS NOT NULL AS done`);
    if (ready.rows[0]?.done) return;
    // NULL = nobody decided yet; see loadMailRules.
    await pool.query(`ALTER TABLE businesses ADD COLUMN IF NOT EXISTS mail_suppliers_only boolean`);
    await pool.query(`ALTER TABLE businesses ADD COLUMN IF NOT EXISTS mail_read_since timestamptz`);
    await pool.query(`ALTER TABLE businesses ADD COLUMN IF NOT EXISTS tax_number text`);
    // Mailed bills go to the expenses bot only from this date, and not at all while it is empty.
    await pool.query(`ALTER TABLE accountant_contacts ADD COLUMN IF NOT EXISTS mail_invoices_since timestamptz`);
    await pool.query(`ALTER TABLE documents
      ADD COLUMN IF NOT EXISTS mail_sender text,
      ADD COLUMN IF NOT EXISTS mail_issuer text,
      ADD COLUMN IF NOT EXISTS mail_doc_number text,
      ADD COLUMN IF NOT EXISTS mail_supplier_id uuid,
      ADD COLUMN IF NOT EXISTS mail_hold text,
      ADD COLUMN IF NOT EXISTS mail_paired_with uuid,
      ADD COLUMN IF NOT EXISTS mail_approved boolean NOT NULL DEFAULT false`);
    await pool.query(`CREATE TABLE IF NOT EXISTS mail_suppliers (
      id uuid PRIMARY KEY,
      business_id uuid NOT NULL,
      sender text NOT NULL,
      issuer text,
      label text NOT NULL,
      body_is_receipt boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS mail_suppliers_once
      ON mail_suppliers (business_id, sender, COALESCE(issuer, ''))`);
    // Every mail is judged once. Only the verdict is kept for a mail that was not a bill.
    await pool.query(`CREATE TABLE IF NOT EXISTS mail_seen (
      business_id uuid NOT NULL,
      gmail_message_id text NOT NULL,
      inbox_connection_id uuid NOT NULL,
      state text NOT NULL CHECK (state IN ('reading', 'failed', 'done')),
      outcome text,
      attempts integer NOT NULL DEFAULT 1,
      at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (business_id, gmail_message_id)
    )`);
  })().catch((error) => {
    schemaReady = null;
    throw error;
  });
  return schemaReady;
}

/**
 * The account's mail rules, or null when it reads its whole mailbox as before. An account whose
 * accountant is an expenses bot gets the rules by itself the first time, so a mailbox connected
 * before anyone set up the list is not read freely. Throws when the rules cannot be read: the
 * caller must not fall back to reading everything.
 */
export async function loadMailRules(businessId: string): Promise<MailRules | null> {
  if (!process.env.DATABASE_URL) return null;
  await ensureMailSchema();
  const found = await pool.query<{
    name: string; only: boolean | null; since: Date | null; taxNumber: string | null;
    accountantEmail: string | null; accountantPhone: string | null;
  }>(
    `SELECT b.name, b.mail_suppliers_only AS only, b.mail_read_since AS since, b.tax_number AS "taxNumber",
            ac.email AS "accountantEmail", ac.phone AS "accountantPhone"
       FROM businesses b LEFT JOIN accountant_contacts ac ON ac.business_id = b.id
      WHERE b.id = $1 LIMIT 1`,
    [businessId],
  );
  const biz = found.rows[0];
  if (!biz || biz.only === false) return null;
  if (biz.only === null && !expenseBotNumber({ email: biz.accountantEmail, phone: biz.accountantPhone })) return null;

  let since = biz.since;
  if (biz.only === null || !since) {
    const now = new Date();
    since ??= new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    await pool.query(
      `UPDATE businesses SET mail_suppliers_only = true, mail_read_since = COALESCE(mail_read_since, $2) WHERE id = $1`,
      [businessId, since.toISOString()],
    );
  }

  const owners = await pool.query<{ email: string | null; fullName: string | null }>(
    `SELECT u.email, u.full_name AS "fullName" FROM users u JOIN business_members m ON m.user_id = u.id WHERE m.business_id = $1`,
    [businessId],
  );
  const inboxes = await pool.query<{ email: string }>(`SELECT email FROM inbox_connections WHERE business_id = $1`, [businessId]);
  return {
    businessId,
    since: new Date(since),
    taxNumber: digitsOf(biz.taxNumber),
    ownNames: [biz.name, ...owners.rows.map((o) => o.fullName)].filter((n): n is string => Boolean(n?.trim())),
    ownAddresses: [...owners.rows.map((o) => o.email), ...inboxes.rows.map((i) => i.email)]
      .filter((e): e is string => Boolean(e)).map((e) => e.trim().toLowerCase()),
    suppliers: await listMailSuppliers(businessId),
  };
}

export async function listMailSuppliers(businessId: string): Promise<MailSupplier[]> {
  await ensureMailSchema();
  const r = await pool.query<MailSupplier>(
    `SELECT id, sender, issuer, label, body_is_receipt AS "bodyIsReceipt"
       FROM mail_suppliers WHERE business_id = $1 ORDER BY created_at, label`,
    [businessId],
  );
  return r.rows;
}

// ─── reading a mail's envelope ───

export interface MailEnvelope {
  address: string;
  name: string;
  subject: string;
  isReply: boolean;
  /** The provider confirmed the mail really left the domain it claims. */
  proven: boolean;
}

type Header = { name: string; value: string };

export function readEnvelope(headers: Header[]): MailEnvelope {
  const get = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const from = get("from").trim();
  // The address is what stands in the last <...>; a name can hold any address it likes.
  const address = (from.match(/<([^<>]*)>\s*$/)?.[1] ?? from).trim().toLowerCase();
  const name = from.includes("<") ? from.slice(0, from.lastIndexOf("<")).replace(/^[\s"]+|[\s"]+$/g, "") : "";
  const subject = get("subject").trim();
  const isReply = Boolean(get("in-reply-to").trim())
    || /^\s*(re|fw|fwd|aw|wg|השב|תגובה|הועבר|העברה)\s*(\[\d+\])?\s*:/i.test(subject);
  return { address, name, subject, isReply, proven: senderProven(headers, hostOf(address)) };
}

/**
 * Google writes its own checks at the top of each mail it receives. Without a pass there, "from the
 * electric company" is only what the sender typed, and a faked bill would be booked as an expense.
 */
function senderProven(headers: Header[], domain: string): boolean {
  const checks = headers.find((h) => h.name.toLowerCase() === "authentication-results")?.value ?? "";
  if (!/^\s*mx\.google\.com\s*;/i.test(checks) || !domain) return false;
  // Comments and quoted text can carry words the sender chose.
  const clean = checks.toLowerCase().replace(/"[^"]*"/g, " ").replace(/\([^()]*\)/g, " ");
  const aligned = (host: string) => host.includes(".") && (underDomain(domain, host) || underDomain(host, domain));
  return clean.split(";").some((part) => {
    const check = part.trim();
    if (/^dmarc=pass\b/.test(check)) return aligned(check.match(/header\.from=([^\s;]+)/)?.[1] ?? "");
    if (/^dkim=pass\b/.test(check)) return aligned(check.match(/header\.(?:i|d)=(?:[^\s@;]*@)?([^\s;]+)/)?.[1] ?? "");
    if (/^spf=pass\b/.test(check)) return aligned(check.match(/smtp\.mailfrom=(?:[^\s@;]*@)?([^\s;]+)/)?.[1] ?? "");
    return false;
  });
}

const digitsOf = (text: string | null | undefined): string | null => {
  const digits = (text ?? "").replace(/\D/g, "").replace(/^0+/, "");
  return digits.length >= 7 ? digits : null;
};
const plainName = (text: string) =>
  text.toLowerCase().replace(/["'`׳״.,()\-]/g, " ").replace(/\b(ltd|inc|llc)\b|בעמ|בע מ/g, " ").replace(/\s+/g, " ").trim();
const sameName = (a: string, b: string) => plainName(a) !== "" && plainName(a) === plainName(b);

/** The listed supplier this mail is from. A shared service counts only with the listed issuer. */
export function findSupplier(suppliers: MailSupplier[], address: string, issuer: string | null): MailSupplier | null {
  return suppliers.find((s) => {
    const fits = s.sender.startsWith("@") ? underDomain(hostOf(address), s.sender.slice(1)) : address === s.sender;
    return fits && (!s.issuer || (issuer !== null && sameName(s.issuer, issuer)));
  }) ?? null;
}

const BILL_WORDS =
  /invoice|receipt|billing|\bbill\b|payment|statement|subscription|חשבונית|קבלה|חשבון|תשלום|חיוב|ארנונה|אגרה/i;

export interface MailFacts {
  envelope: MailEnvelope;
  labels: string[];
  receivedAt: Date;
  fileNames: string[];
}

/** What can be settled before anyone reads the content: a reason to drop the mail, or null to read it. */
export function dropBeforeReading(mail: MailFacts, rules: MailRules): string | null {
  const { address, isReply, subject } = mail.envelope;
  if (mail.labels.some((l) => ["SENT", "DRAFT", "SPAM", "TRASH", "CHAT"].includes(l))) return "own_or_junk";
  if (!address || rules.ownAddresses.includes(address)) return "own_or_junk";
  if (mail.receivedAt < rules.since) return "too_old";
  const maybeListed = rules.suppliers.some((s) => findSupplier([{ ...s, issuer: null }], address, null));
  if (maybeListed) return null;
  if (isReply) return "forward_or_reply";
  // Mail from people who are not on the list is opened only when it says it is a bill.
  if (![subject, ...mail.fileNames].some((text) => BILL_WORDS.test(text))) return "not_a_bill";
  return null;
}

export interface BillFacts {
  isBill: boolean;
  amountCents: number;
  issuedAt: Date;
  issuer: string | null;
  issuerTaxNumber: string | null;
  /** The reader's own view: did the account's owner issue this document? */
  ownerIsIssuer: boolean | null;
}

export type Verdict =
  | { keep: false; reason: string }
  | { keep: true; supplier: MailSupplier | null; hold: MailHold | null };

/**
 * A bill that is only a link ("your monthly invoice is ready, click here", as Cellcom sends) shows no amount, so the
 * reader calls it no bill. From the exact address on the list the owner must hear of it, or the month is missed.
 */
const isLinkToBill = (mail: MailFacts, files: string, supplier: MailSupplier | null) =>
  files === "none" && supplier !== null && !supplier.bodyIsReceipt && !isSharedSender(mail.envelope.address)
  && supplier.sender === mail.envelope.address && /invoice|receipt|חשבונית|קבלה/i.test(mail.envelope.subject);

/** The whole decision on a mail that was read. Unsure always means "wait for the owner". */
export function judgeBill(mail: MailFacts, bill: BillFacts, files: "none" | "one" | "several", rules: MailRules): Verdict {
  const { envelope } = mail;
  const supplier = findSupplier(rules.suppliers, envelope.address, bill.issuer);
  const linkOnly = !bill.isBill && isLinkToBill(mail, files, supplier);
  if (!bill.isBill && !linkOnly) return { keep: false, reason: "not_a_bill" };
  const issuerTax = digitsOf(bill.issuerTaxNumber);
  if (bill.ownerIsIssuer || (issuerTax && issuerTax === rules.taxNumber)) return { keep: false, reason: "own_invoice" };

  const hold = ((): MailHold | null => {
    const issuer = plainName(bill.issuer ?? "");
    if (rules.ownNames.map(plainName).some((own) => own.length >= 4 && issuer.includes(own))) return "maybe_own";
    if (!envelope.proven) return "unverified_sender";
    if (!supplier) return "unknown_sender";
    // On a shared service only the issuer tells suppliers apart from the owner's own invoices.
    if (isSharedSender(envelope.address) && bill.ownerIsIssuer === null) return "maybe_own";
    if (envelope.isReply) return "reply";
    if (linkOnly) return "no_file";
    if (bill.amountCents <= 0) return "no_amount";
    if (files === "several") return "several_files";
    if (files === "none" && !supplier.bodyIsReceipt) return "no_file";
    if (bill.issuedAt < rules.since) return "before_start";
    return null;
  })();
  return { keep: true, supplier, hold };
}

const PAIR_WINDOW_MS = 45 * 24 * 60 * 60_000;
// Further apart than this, with no shared document number, it may as well be next month's bill.
const SURE_PAIR_MS = 21 * 24 * 60 * 60_000;

/** The bill this receipt pays (or the receipt that already came for this bill): one payment, one file. */
export async function findSamePayment(businessId: string, doc: {
  supplierId: string; amountCents: number; currency: string; issuedAt: Date; type: string; docNumber: string | null;
}): Promise<{ id: string; sure: boolean } | null> {
  const isInvoice = doc.type === "INVOICE";
  const at = doc.issuedAt.getTime();
  const [from, to] = isInvoice ? [at - 86_400_000, at + PAIR_WINDOW_MS] : [at - PAIR_WINDOW_MS, at + 86_400_000];
  const r = await pool.query<{ id: string; sure: boolean }>(
    `SELECT d.id, (($8::text IS NOT NULL AND d.mail_doc_number IS NOT DISTINCT FROM $8::text)
        OR abs(extract(epoch FROM d.issued_at - $9::timestamptz)) * 1000 <= ${SURE_PAIR_MS}) AS sure
      FROM documents d
      WHERE d.business_id = $1 AND d.mail_supplier_id = $2 AND d.amount_cents = $3 AND d.currency = $4
        AND d.status IN ('PENDING', 'SENT') AND d.mail_hold IS NULL
        AND ((d.issued_at BETWEEN $5 AND $6 AND (d.type = 'INVOICE') <> $7
              AND NOT EXISTS (SELECT 1 FROM documents p WHERE p.mail_paired_with = d.id))
          OR ($8::text IS NOT NULL AND d.mail_doc_number = $8::text))
      ORDER BY sure DESC, d.issued_at DESC LIMIT 1`,
    [businessId, doc.supplierId, doc.amountCents, doc.currency, new Date(from).toISOString(), new Date(to).toISOString(),
      isInvoice, doc.docNumber, doc.issuedAt.toISOString()],
  );
  return r.rows[0] ?? null;
}

// ─── the owner's list and the owner's word ───

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export async function addMailSupplier(businessId: string, input: {
  sender: string; label?: string; issuer?: string | null; bodyIsReceipt?: boolean;
}): Promise<string> {
  await ensureMailSchema();
  const sender = input.sender.trim().toLowerCase();
  if (!/^[^\s@<>]*@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(sender)) {
    throw badRequest("צריך כתובת מייל מלאה, או דומיין שמתחיל ב-@.");
  }
  const domain = sender.slice(sender.indexOf("@") + 1);
  if (sender.startsWith("@") && [...PUBLIC_MAIL_DOMAINS, ...SHARED_SENDERS].some((d) => underDomain(domain, d))) {
    throw badRequest("הרבה עסקים שולחים מהדומיין הזה. צריך כתובת מלאה של ספק אחד.");
  }
  const issuer = input.issuer?.trim() || null;
  if (isSharedSender(sender) && !issuer) {
    throw badRequest("מהכתובת הזו שולחים הרבה עסקים. חשבונית ראשונה מהספק תחכה לאישור, ומשם הוא נוסף לרשימה.");
  }
  await pool.query(
    `INSERT INTO mail_suppliers (id, business_id, sender, issuer, label, body_is_receipt) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (business_id, sender, COALESCE(issuer, '')) DO NOTHING`,
    [randomUUID(), businessId, sender, issuer, input.label?.trim() || issuer || domain, input.bodyIsReceipt ?? false],
  );
  const row = await pool.query<{ id: string }>(
    `SELECT id FROM mail_suppliers WHERE business_id = $1 AND sender = $2 AND COALESCE(issuer, '') = $3`,
    [businessId, sender, issuer ?? ""],
  );
  return row.rows[0].id;
}

/** Off the list: new bills wait for approval again, and so do the ones that have not gone out yet. */
export async function removeMailSupplier(businessId: string, supplierId: string): Promise<void> {
  await ensureMailSchema();
  await pool.query(
    `UPDATE documents SET status = 'REVIEW', mail_hold = 'unknown_sender', mail_supplier_id = NULL, updated_at = now()
      WHERE business_id = $1 AND mail_supplier_id = $2 AND status = 'PENDING' AND NOT mail_approved`,
    [businessId, supplierId],
  );
  await pool.query(`DELETE FROM mail_suppliers WHERE business_id = $1 AND id = $2`, [businessId, supplierId]);
}

/**
 * The owner put a document back to "waiting to go out". For a held mail bill that is the approval:
 * the hold ends and a new sender joins the list. Taking back an "ignore" is not an approval, so
 * that bill returns to the review list. A payment that already counts through another document is
 * set aside once; approved again after that, it goes. Returns the status to save.
 */
export async function statusAfterOwnerRelease(businessId: string, documentId: string): Promise<"PENDING" | "REVIEW" | "IGNORED"> {
  // to_jsonb: accounts without mail rules may not have these columns yet.
  const r = await pool.query<{ row: Record<string, any> }>(
    `SELECT to_jsonb(d) - 'raw_text' AS row FROM documents d WHERE d.business_id = $1 AND d.id = $2`,
    [businessId, documentId],
  );
  const doc = r.rows[0]?.row;
  if (!doc?.mail_hold) return "PENDING";
  if (doc.status === "IGNORED") return "REVIEW";

  let supplierId: string | null = doc.mail_supplier_id ?? null;
  if (doc.mail_hold === "unknown_sender" && doc.mail_sender) {
    const shared = isSharedSender(doc.mail_sender);
    // A shared service with no readable issuer: this bill goes, the sender stays off the list.
    if (!shared || doc.mail_issuer) {
      supplierId = await addMailSupplier(businessId, {
        sender: doc.mail_sender, label: doc.vendor_name, issuer: shared ? doc.mail_issuer : null,
      });
    }
  }
  if (supplierId && doc.amount_cents > 0 && doc.mail_hold !== "paired") {
    const same = await findSamePayment(businessId, {
      supplierId, amountCents: doc.amount_cents, currency: doc.currency, issuedAt: new Date(doc.issued_at),
      type: doc.type, docNumber: doc.mail_doc_number ?? null,
    });
    if (same?.sure) {
      await pool.query(
        `UPDATE documents SET mail_hold = 'paired', mail_paired_with = $3, mail_supplier_id = $4 WHERE business_id = $1 AND id = $2`,
        [businessId, documentId, same.id, supplierId],
      );
      return "IGNORED";
    }
  }
  await pool.query(
    `UPDATE documents SET mail_hold = NULL, mail_approved = true, mail_supplier_id = $3 WHERE business_id = $1 AND id = $2`,
    [businessId, documentId, supplierId],
  );
  return "PENDING";
}

// ─── setup and the list to read before anything is sent ───

export async function setUpMailRules(businessId: string, input: {
  since: string; taxNumber?: string; suppliers: Array<{ sender: string; label: string; bodyIsReceipt?: boolean }>;
}): Promise<void> {
  await ensureMailSchema();
  const r = await pool.query(
    `UPDATE businesses SET mail_suppliers_only = true, mail_read_since = $2, tax_number = COALESCE($3, tax_number) WHERE id = $1`,
    [businessId, new Date(input.since).toISOString(), input.taxNumber ?? null],
  );
  if (r.rowCount === 0) throw new Error("Business not found");
  for (const supplier of input.suppliers) await addMailSupplier(businessId, supplier);
}

export async function setMailSending(businessId: string, since: string | null): Promise<void> {
  await ensureMailSchema();
  await pool.query(`UPDATE accountant_contacts SET mail_invoices_since = $2 WHERE business_id = $1`, [
    businessId, since && new Date(since).toISOString(),
  ]);
}

/** The mailed bills an expenses bot may get, from $since on. Used by the sender and by the dry run alike. */
export const mailBillMayGo = (since: string) =>
  `(d.source = 'EMAIL' AND d.status = 'PENDING' AND d.mail_hold IS NULL
    AND (d.mail_approved OR (d.mail_supplier_id IS NOT NULL AND d.issued_at >= ${since}::timestamptz)))`;

export async function mailBillsDryRun(businessId: string) {
  const rules = await loadMailRules(businessId);
  if (!rules) return { on: false as const };
  const contact = await pool.query<{ since: Date | null }>(
    `SELECT mail_invoices_since AS since FROM accountant_contacts WHERE business_id = $1 LIMIT 1`, [businessId],
  );
  const row = `d.id, d.vendor_name AS vendor, d.amount_cents AS "amountCents", d.currency, d.issued_at AS "issuedAt",
    d.type, d.mail_sender AS sender, f.filename AS file`;
  const from = `FROM documents d LEFT JOIN document_files f ON f.document_id = d.id WHERE d.business_id = $1`;
  const go = await pool.query(`SELECT ${row} ${from} AND ${mailBillMayGo("$2")} ORDER BY d.issued_at`, [
    businessId, rules.since.toISOString(),
  ]);
  const held = await pool.query(
    `SELECT ${row}, d.mail_hold AS hold, d.mail_paired_with AS "pairedWith" ${from} AND d.source = 'EMAIL' AND d.mail_hold IS NOT NULL
      AND (d.status = 'REVIEW' OR d.mail_hold = 'paired') ORDER BY d.issued_at`,
    [businessId],
  );
  const seen = await pool.query<{ state: string; outcome: string | null; n: number }>(
    `SELECT state, outcome, count(*)::int AS n FROM mail_seen WHERE business_id = $1 GROUP BY 1, 2 ORDER BY 3 DESC`, [businessId],
  );
  return {
    on: true as const,
    since: rules.since,
    sendingSince: contact.rows[0]?.since ?? null,
    taxNumberKnown: rules.taxNumber !== null,
    suppliers: rules.suppliers,
    // A bill with no file cannot go to the bot.
    wouldGo: go.rows.filter((d: any) => d.file),
    noFile: go.rows.filter((d: any) => !d.file),
    waiting: held.rows.filter((d: any) => d.hold !== "paired"),
    paired: held.rows.filter((d: any) => d.hold === "paired"),
    seen: seen.rows,
  };
}
