import { createHash, randomUUID } from "crypto";
import { pool } from "../db";
import { store } from "../store";
import { MAX_FILE_BYTES } from "./ad-invoices";
import { isAiEnabled, readMailBill, type MailBill, type VendorCategoryMapping } from "./ai";
import { attachmentKind, fetchGmailAttachment, fetchGmailMessage } from "./gmail-sync";
import {
  dropBeforeReading, findSamePayment, judgeBill, readEnvelope,
  type MailFacts, type MailHold, type MailRules,
} from "./mail-suppliers";

// One mail in, one verdict out, for accounts that read only their listed suppliers. Both readers
// (the 5-minute pickup and the 3-year scan) go through here, so they cannot disagree.

const MAX_ATTEMPTS = 5;
const RETRY_AFTER_MIN = 30;
// After MAX_ATTEMPTS a mail that still fails is tried less often, but never dropped.
const SLOW_RETRY_MIN = 6 * 60;
// A read that died with its run.
const STALE_MIN = 10;

interface Part {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: Part[];
}
interface FileRef { filename: string; mimeType: string; attachmentId: string }

const allParts = (part: Part): Part[] => [part, ...(part.parts ?? []).flatMap(allParts)];
const decode = (data: string) => Buffer.from(data, "base64url").toString("utf-8");

export function htmlToText(html: string): string {
  const named: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", shy: "", zwnj: "" };
  const codePoint = (n: number) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/<(br|\/p|\/div|\/tr|\/h\d|\/li|\/table)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) =>
      dec ? codePoint(Number(dec)) : hex ? codePoint(parseInt(hex, 16)) : named[name.toLowerCase()] ?? all)
    .split("\n").map((line) => line.replace(/[^\S\n]+/g, " ").trim()).filter(Boolean).join("\n");
}

export function bodyTextOf(payload: Part): string {
  const texts = (type: string) =>
    allParts(payload).filter((p) => p.mimeType === type && !p.filename && p.body?.data).map((p) => decode(p.body!.data!));
  const plain = texts("text/plain").join("\n").trim();
  return plain.length >= 40 ? plain : htmlToText(texts("text/html").join("\n")) || plain;
}

/**
 * The bill's own file. Two PDFs where neither is clearly the bill is a question for the owner.
 * paidInvoice: an invoice that came together with its own receipt (Anthropic and others who bill through Stripe).
 */
export function pickBillFile(payload: Part): { count: "none" | "one" | "several"; file: FileRef | null; paidInvoice?: boolean } {
  const files = allParts(payload)
    .filter((p) => p.filename && p.body?.attachmentId)
    .map((p) => ({ filename: p.filename!, mimeType: p.mimeType ?? "", attachmentId: p.body!.attachmentId! }));
  const pdfs = files.filter((f) => attachmentKind(f)?.kind === "pdf");
  const named = pdfs.filter((f) => /receipt|invoice|קבלה|חשבונית/i.test(f.filename));
  if (pdfs.length === 1 || named.length === 1) return { count: "one", file: named[0] ?? pdfs[0] };
  const invoice = pdfs.find((f) => /^invoice[-_ ]/i.test(f.filename));
  const receipt = pdfs.find((f) => /^receipt[-_ ]/i.test(f.filename));
  if (pdfs.length === 2 && invoice && receipt) return { count: "one", file: invoice, paidInvoice: true };
  if (pdfs.length > 1) return { count: "several", file: named[0] ?? pdfs[0] };
  // Pictures are mostly logos: one counts only when its name says it is the bill.
  const image = files.find((f) => attachmentKind(f)?.kind === "image" && /receipt|invoice|קבלה|חשבונית/i.test(f.filename));
  return image ? { count: "one", file: image } : { count: "none", file: null };
}

export interface MailIntake {
  /** Settled for good; false = to be tried again on a later run. */
  done: boolean;
  outcome: string;
  created: boolean;
  usedAi: boolean;
}

/** Of these mails, the ones with no verdict yet, in the same order. */
export async function mailsNotSettled(businessId: string, messageIds: string[]): Promise<string[]> {
  const r = await pool.query<{ id: string }>(
    `SELECT gmail_message_id AS id FROM mail_seen WHERE business_id = $1 AND state = 'done' AND gmail_message_id = ANY($2::text[])`,
    [businessId, messageIds],
  );
  const settled = new Set(r.rows.map((row) => row.id));
  return [...new Set(messageIds)].filter((id) => !settled.has(id));
}

/** Mails of this mailbox that were opened and have no verdict: a failed read, or a run cut short. */
export async function mailsToRetry(businessId: string, inboxId: string): Promise<string[]> {
  const r = await pool.query<{ id: string }>(
    `SELECT gmail_message_id AS id FROM mail_seen WHERE business_id = $1 AND inbox_connection_id = $2 AND state <> 'done' ORDER BY at`,
    [businessId, inboxId],
  );
  return r.rows.map((row) => row.id);
}

export async function takeInMail(
  accessToken: string,
  messageId: string,
  inbox: { id: string; businessId: string },
  rules: MailRules,
  vendorMappings: VendorCategoryMapping[] = [],
): Promise<MailIntake> {
  const { businessId } = inbox;
  const result = (outcome: string, extra: Partial<MailIntake> = {}): MailIntake =>
    ({ done: true, outcome, created: false, usedAi: false, ...extra });
  if (!isAiEnabled()) return result("no_reader", { done: false });

  // Only one run reads a mail, and a failed read rests before the next try.
  const claim = await pool.query<{ attempts: number }>(
    `INSERT INTO mail_seen (business_id, gmail_message_id, inbox_connection_id, state) VALUES ($1, $2, $3, 'reading')
     ON CONFLICT (business_id, gmail_message_id) DO UPDATE
       SET state = 'reading', inbox_connection_id = excluded.inbox_connection_id, attempts = mail_seen.attempts + 1, at = now()
       WHERE (mail_seen.state = 'failed' AND mail_seen.at < now() - make_interval(mins =>
              CASE WHEN mail_seen.attempts >= ${MAX_ATTEMPTS} THEN ${SLOW_RETRY_MIN} ELSE ${RETRY_AFTER_MIN} END))
          OR (mail_seen.state = 'reading' AND mail_seen.at < now() - interval '${STALE_MIN} minutes')
     RETURNING attempts`,
    [businessId, messageId, inbox.id],
  );
  if (claim.rows.length === 0) {
    const [open] = await mailsNotSettled(businessId, [messageId]);
    return result("not_mine", { done: open === undefined });
  }
  const lastTry = claim.rows[0].attempts >= MAX_ATTEMPTS;
  const settle = async (state: "done" | "failed", outcome: string) => {
    await pool.query(`UPDATE mail_seen SET state = $3, outcome = $4, at = now() WHERE business_id = $1 AND gmail_message_id = $2`,
      [businessId, messageId, state, outcome]);
  };

  let usedAi = false;
  try {
    if (await store.hasDocumentForGmailMessage(businessId, messageId)) {
      await settle("done", "already_here");
      return result("already_here");
    }
    const message = await fetchGmailMessage(accessToken, messageId);
    const picked = pickBillFile(message.payload);
    const mail: MailFacts = {
      envelope: readEnvelope(message.payload.headers),
      labels: message.labelIds ?? [],
      receivedAt: new Date(parseInt(message.internalDate)),
      fileNames: allParts(message.payload).map((p) => p.filename ?? "").filter(Boolean),
    };
    const drop = dropBeforeReading(mail, rules);
    if (drop) {
      await settle("done", drop);
      return result(drop);
    }

    const text = bodyTextOf(message.payload);
    let file: { filename: string; mimeType: string; bytes: Buffer } | null = null;
    if (picked.file) {
      const bytes = Buffer.from(await fetchGmailAttachment(accessToken, messageId, picked.file.attachmentId), "base64");
      const kind = attachmentKind(picked.file)!;
      // A file named .pdf that is not one would be sent as a broken document.
      const real = kind.kind === "image" || bytes.subarray(0, 1024).includes("%PDF-");
      if (real && bytes.length <= MAX_FILE_BYTES) {
        file = { filename: picked.file.filename.replace(/[\\/:*?"<>|\r\n]+/g, "_"), mimeType: kind.mediaType, bytes };
      }
    }

    let bill: MailBill | null = null;
    try {
      usedAi = true;
      bill = await readMailBill(businessId, {
        header: `From: ${mail.envelope.name} <${mail.envelope.address}>\nSubject: ${mail.envelope.subject}`,
        text, file: file && { mimeType: file.mimeType, base64: file.bytes.toString("base64") },
      }, { names: rules.ownNames, taxNumber: rules.taxNumber, addresses: rules.ownAddresses }, vendorMappings);
    } catch (error) {
      console.error(`[mail-intake] could not read ${messageId}:`, error);
    }
    if (!bill && !lastTry) {
      await settle("failed", "unreadable");
      return result("unreadable", { done: false, usedAi });
    }

    const received = mail.receivedAt;
    const printed = bill?.issuedAt ? new Date(bill.issuedAt) : received;
    // A date after the mail came is a due date or a guess.
    const issuedAt = Number.isNaN(printed.getTime()) || printed.getTime() > received.getTime() ? received : printed;
    const verdict = bill
      ? judgeBill(mail, {
          isBill: bill.isReceipt !== false, amountCents: bill.amountCents, issuedAt,
          issuer: bill.issuerName, issuerTaxNumber: bill.issuerTaxNumber, ownerIsIssuer: bill.ownerIsIssuer,
        }, file ? picked.count : "none", rules)
      : { keep: true as const, supplier: null, hold: "unreadable" as MailHold };
    if (verdict.keep === false) {
      await settle("done", verdict.reason);
      return result(verdict.reason, { usedAi });
    }

    let { hold } = verdict;
    const { supplier } = verdict;
    if (!file && supplier?.bodyIsReceipt && text) {
      const { generateMailPdf } = await import("./pdf");
      file = {
        filename: `${supplier.label}-${issuedAt.toISOString().slice(0, 10)}.pdf`.replace(/[\\/:*?"<>|\r\n]+/g, "_"),
        mimeType: "application/pdf",
        bytes: await generateMailPdf({ from: mail.envelope.address, subject: mail.envelope.subject, receivedAt: received, text }),
      };
    }
    const sha256 = file && createHash("sha256").update(file.bytes).digest("hex");
    if (sha256) {
      const twin = await pool.query(`SELECT 1 FROM document_files WHERE business_id = $1 AND sha256 = $2 LIMIT 1`, [businessId, sha256]);
      if (twin.rows.length > 0) {
        await settle("done", "same_file");
        return result("same_file", { usedAi });
      }
    }

    // An invoice that came with its receipt is already paid. Read as INVOICE one time and RECEIPT the next, two equal
    // charges in one month would look like a bill and its payment, and one of them would be lost.
    const type = picked.paidInvoice ? "RECEIPT" : ["INVOICE", "RECEIPT", "SUBSCRIPTION", "PAYMENT_CONFIRMATION"].includes(bill?.type ?? "") ? bill!.type : "INVOICE";
    const amountCents = Math.max(0, bill?.amountCents ?? 0);
    const currency = bill?.currency ?? "ILS";
    let pairedWith: string | null = null;
    if (supplier && !hold) {
      const same = await findSamePayment(businessId, {
        supplierId: supplier.id, amountCents, currency, issuedAt, type, docNumber: bill?.documentNumber ?? null,
      });
      if (same) {
        pairedWith = same.id;
        hold = same.sure ? "paired" : "maybe_paired";
      }
    }

    const vendor = supplier?.label ?? bill?.issuerName ?? (mail.envelope.name || mail.envelope.address);
    const learned = await store.getVendorCategoryMapping(businessId, vendor);
    const documentId = randomUUID();
    // One statement, so a bill can never be saved without its file.
    await pool.query(
      `WITH doc AS (
         INSERT INTO documents
           (id, business_id, inbox_connection_id, source, type, status, vendor_name, amount_cents, currency, vat_cents,
            issued_at, confidence, category, raw_text, gmail_message_id,
            mail_sender, mail_issuer, mail_doc_number, mail_supplier_id, mail_hold, mail_paired_with)
         VALUES ($1, $2, $3, 'EMAIL', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
         RETURNING id, business_id)
       INSERT INTO document_files (id, document_id, business_id, filename, mime_type, size_bytes, sha256, content)
       SELECT $21::uuid, doc.id, doc.business_id, $22::text, $23::text, $24::int, $25::text, $26::bytea FROM doc WHERE $25::text IS NOT NULL`,
      [
        documentId, businessId, inbox.id, type,
        hold === "paired" ? "IGNORED" : hold ? "REVIEW" : "PENDING",
        vendor, amountCents, currency, bill?.vatCents ?? null, issuedAt.toISOString(), bill?.confidence ?? 0.1,
        learned?.category ?? bill?.category ?? null, text.slice(0, 2000) || null, messageId,
        mail.envelope.address, bill?.issuerName ?? null, bill?.documentNumber ?? null, supplier?.id ?? null, hold, pairedWith,
        randomUUID(), file?.filename ?? null, file?.mimeType ?? null, file?.bytes.length ?? null, sha256 ?? null, file?.bytes ?? null,
      ],
    );
    const outcome = hold ? `held:${hold}` : "taken";
    await settle("done", outcome);
    return result(outcome, { created: true, usedAi });
  } catch (error) {
    // A mail deleted before it was read is over; anything else is tried again.
    const gone = /\/messages\/[^/]+ failed \(404\)|format=full failed \(404\)/.test(error instanceof Error ? error.message : "");
    console.error(`[mail-intake] ${messageId} ${gone ? "is gone" : "failed"}:`, error);
    await settle(gone ? "done" : "failed", gone ? "gone" : "error");
    return result(gone ? "gone" : "error", { done: gone, usedAi });
  }
}
