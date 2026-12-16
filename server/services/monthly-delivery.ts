import { pool } from "../db";
import { generateMonthlyReport } from "./pdf";
import { env } from "../config";
import { storedFilesForPeriod } from "./ad-invoices";
import { formatTotals, shekelCents, totalsByCurrency } from "./money";

export interface DeliveryCandidate {
  businessId: string;
  businessName: string;
  accountantName: string;
  accountantEmail: string | null;
  accountantPhone: string | null;
}

export type DeliveryChannel = "email" | "whatsapp";

/**
 * Where the monthly report goes. An accountant with an email keeps getting it by email,
 * exactly as before. An accountant with only a phone number gets it on WhatsApp, sent
 * from the business's own linked WhatsApp (for example the expenses bot the owner
 * already sends receipts to, which files it under the owner's own number).
 */
export function pickDeliveryChannel(contact: {
  email?: string | null;
  phone?: string | null;
}): DeliveryChannel | null {
  if (contact.email && contact.email.trim()) return "email";
  if (contact.phone && toWhatsAppNumber(contact.phone)) return "whatsapp";
  return null;
}

/**
 * A phone as typed in settings ("050-123-4567", "+972 50 123 4567", "00972...")
 * turned into the digits WhatsApp wants ("972501234567"). Israeli local numbers
 * (leading 0) get the 972 prefix. Returns null when it cannot be a phone number.
 */
export function toWhatsAppNumber(phone: string): string | null {
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = `972${digits.slice(1)}`;
  if (digits.length < 10 || digits.length > 15) return null;
  return digits;
}

export function lastMonthKey(now = new Date()): string {
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}`;
}

export function whatsappCaption(businessName: string, monthKey: string, count: number, totals: string): string {
  return `דוח חודשי של ${businessName} לחודש ${monthKey}: ${count} מסמכים, סך הכל ${totals}. נשלח אוטומטית מ-SendToAmram.`;
}

/**
 * Bots that book every file they receive as an expense. They get the receipts only: the
 * summary PDF would be booked as one more expense, on top of the receipts it adds up.
 * 055-305-5098 = SUMIT's expenses bot (help.sumit.co.il, article 5762285).
 */
const EXPENSE_BOTS = new Set(["972553055098"]);

export interface DeliveryResult {
  delivered: boolean;
  channel?: DeliveryChannel;
  to?: string;
  documentCount?: number;
  messageId?: string;
  filesSent?: number;
  failedFiles?: string[];
  reason?: string;
}

/**
 * Build last month's (or the given month's) report for one business and send it on the
 * accountant's channel. Records the delivery only after the send succeeded.
 */
export async function deliverMonthlyReport(
  biz: DeliveryCandidate,
  monthKey: string,
  options: { resend?: boolean } = {},
): Promise<DeliveryResult> {
  const channel = pickDeliveryChannel({ email: biz.accountantEmail, phone: biz.accountantPhone });
  if (!channel) return { delivered: false, reason: "no email or phone for the accountant" };

  if (!options.resend) {
    const existing = await pool.query(
      `SELECT id FROM monthly_summaries
       WHERE business_id = $1 AND month_key = $2 AND delivered_at IS NOT NULL`,
      [biz.businessId, monthKey],
    );
    if (existing.rows.length > 0) {
      return { delivered: false, channel, reason: `already delivered ${monthKey}` };
    }
  }

  const monthStart = new Date(`${monthKey}-01T00:00:00Z`);
  const nextMonth = new Date(monthStart);
  nextMonth.setMonth(nextMonth.getMonth() + 1);

  const docsResult = await pool.query(
    `SELECT vendor_name AS "vendor", amount_cents AS "amountCents",
            currency, issued_at AS "issuedAt", category, status, type
     FROM documents
     WHERE business_id = $1 AND issued_at >= $2 AND issued_at < $3
     ORDER BY issued_at ASC`,
    [biz.businessId, monthStart.toISOString(), nextMonth.toISOString()],
  );

  if (docsResult.rows.length === 0) {
    return { delivered: false, channel, reason: `no documents for ${monthKey}` };
  }

  const pdfBuffer = await generateMonthlyReport(
    biz.businessId,
    monthKey,
    biz.businessName,
    biz.accountantName,
    docsResult.rows,
  );

  const totalAmount = shekelCents(totalsByCurrency(docsResult.rows)); // the saved column is shekels
  const totals = formatTotals(docsResult.rows);
  // Ad platform statements and receipts collected for the month go along as the real PDFs.
  const stored = await storedFilesForPeriod(biz.businessId, monthStart, nextMonth);
  if (stored.skipped > 0) {
    console.warn(`[monthly-delivery] ${stored.skipped} stored file(s) left out (size limit) for ${biz.businessName}`);
  }
  const fileName = `sendtoamram-${monthKey}.pdf`;
  let to: string;
  let messageId: string | undefined;
  let filesSent = 0;
  const failedFiles: string[] = [];

  if (channel === "email") {
    if (!env.RESEND_API_KEY) {
      return { delivered: false, channel, reason: "email is not configured (no RESEND_API_KEY)" };
    }
    to = biz.accountantEmail!.trim();
    const { Resend } = await import("resend");
    const resend = new Resend(env.RESEND_API_KEY);
    const result = await resend.emails.send({
      from: env.RESEND_FROM_EMAIL,
      to,
      subject: `${biz.businessName} - דוח חודשי ${monthKey} | SendToAmram`,
      html: `
        <div dir="rtl" style="font-family:Arial,sans-serif;text-align:right;">
          <p>שלום ${biz.accountantName},</p>
          <p>מצורף דוח חודשי של ${biz.businessName} לחודש ${monthKey}.</p>
          <p><strong>${docsResult.rows.length}</strong> מסמכים בסך כולל של <strong>${totals}</strong>.</p>
          <p style="color:#555;font-size:12px;">נשלח אוטומטית מ-SendToAmram</p>
        </div>`,
      attachments: [{ filename: fileName, content: pdfBuffer }, ...stored.files],
    });
    if (result.error) {
      throw new Error(`Resend: ${result.error.message}`);
    }
    messageId = result.data?.id;
  } else {
    to = toWhatsAppNumber(biz.accountantPhone!)!;
    const { bridgeGetStatus, bridgeSendDocument } = await import("./whatsapp-bridge-client");
    const session = await bridgeGetStatus(biz.businessId);
    if (session.status !== "connected") {
      return {
        delivered: false,
        channel,
        to,
        reason: `the business WhatsApp is not linked (bridge status: ${session.status})`,
      };
    }
    const report = {
      filename: fileName,
      content: pdfBuffer,
      caption: whatsappCaption(biz.businessName, monthKey, docsResult.rows.length, totals) as string | undefined,
    };
    const receipts = stored.files.map((f) => ({ ...f, caption: undefined as string | undefined }));
    const files = EXPENSE_BOTS.has(to) ? receipts : [report, ...receipts];
    if (files.length === 0) {
      return { delivered: false, channel, to, reason: `no receipt files stored for ${monthKey}` };
    }
    for (const file of files) {
      try {
        const sent = await bridgeSendDocument(biz.businessId, to, file.content, file.filename, file.caption);
        if (!sent.ok) throw new Error("WhatsApp bridge did not accept the document");
        messageId ??= sent.messageId;
        filesSent++;
      } catch (error) {
        // Nothing went out yet: fail the delivery, it can be tried again. After the first file,
        // keep going and record it, or a retry would send the same receipts twice.
        if (filesSent === 0) throw error;
        failedFiles.push(file.filename);
        console.error(`[monthly-delivery] WhatsApp did not take ${file.filename} for ${biz.businessName}:`, error);
      }
    }
  }

  await pool.query(
    `INSERT INTO monthly_summaries (id, business_id, month_key, total_documents, total_amount_cents, delivered_at)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, now())
     ON CONFLICT (business_id, month_key) DO UPDATE SET delivered_at = now()`,
    [biz.businessId, monthKey, docsResult.rows.length, totalAmount],
  );
  await pool.query(
    `UPDATE accountant_contacts SET last_delivered_at = now() WHERE business_id = $1`,
    [biz.businessId],
  );

  return { delivered: true, channel, to, documentCount: docsResult.rows.length, messageId, ...(filesSent ? { filesSent, failedFiles } : {}) };
}

const CANDIDATE_SELECT = `
  SELECT b.id AS "businessId", b.name AS "businessName",
         ac.name AS "accountantName", ac.email AS "accountantEmail", ac.phone AS "accountantPhone"
  FROM businesses b
  JOIN accountant_contacts ac ON ac.business_id = b.id`;

export async function getDeliveryCandidate(businessId: string): Promise<DeliveryCandidate | null> {
  const result = await pool.query<DeliveryCandidate>(
    `${CANDIDATE_SELECT} WHERE b.id = $1 LIMIT 1`,
    [businessId],
  );
  return result.rows[0] ?? null;
}

export async function checkAndRunMonthlyDeliveries(): Promise<{ delivered: number }> {
  const today = new Date().getDate();

  // Businesses whose delivery day is today, with auto delivery on and somewhere to send it
  const candidates = await pool.query<DeliveryCandidate>(
    `${CANDIDATE_SELECT}
     WHERE ac.monthly_delivery_day = $1
       AND ac.auto_monthly_delivery = true
       AND (COALESCE(TRIM(ac.email), '') != '' OR COALESCE(TRIM(ac.phone), '') != '')`,
    [today],
  );

  const monthKey = lastMonthKey();
  let delivered = 0;

  for (const biz of candidates.rows) {
    try {
      const result = await deliverMonthlyReport(biz, monthKey);
      if (result.delivered) {
        delivered++;
        console.log(`[monthly-delivery] Delivered ${monthKey} by ${result.channel} to ${result.to} for ${biz.businessName}`);
      } else {
        console.log(`[monthly-delivery] Not sent for ${biz.businessName}: ${result.reason}`);
      }
    } catch (error) {
      console.error(`[monthly-delivery] Failed for ${biz.businessName}:`, error);
    }
  }

  return { delivered };
}
