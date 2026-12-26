import { pool } from "../db";
import { AD_SOURCES, ensureAdInvoiceSchema } from "./ad-invoices";
import { expenseBotNumber } from "./expense-bots";
import { ensureMailSchema, mailBillMayGo } from "./mail-suppliers";

// An accountant contact that is an expenses bot gets each invoice as it arrives. The bot books
// every file it receives, so the rule here is: the same PDF never goes out twice, and when it is
// unclear whether a file arrived, it is held for a person instead of sent again.

const MAX_PER_RUN = 10;
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 60 * 60_000;
// A claim older than this belongs to a run that died or never heard back.
const CLAIM_STALE_MS = 10 * 60_000;
// The bot ticks a file within seconds. After this long nobody asks the sender about it any more.
const TICK_WAIT_MS = 7 * 24 * 60 * 60_000;

/** The files land in the owner's own WhatsApp, so only during the day. */
function isDaytimeInIsrael(now: Date): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Jerusalem", hour: "numeric", hourCycle: "h23" }).format(now),
  );
  return hour >= 8 && hour < 21;
}

/** Sender errors raised before anything reached WhatsApp. Every other error leaves it open. */
function provesNothingWasSent(message: string): boolean {
  return /not connected|empty document|bad-request|failed \(4\d\d\)/i.test(message);
}

let schemaReady: Promise<void> | null = null;

export function ensureBotDeliverySchema(): Promise<void> {
  schemaReady ??= (async () => {
    await ensureAdInvoiceSchema();
    await ensureMailSchema();
    await pool.query(`ALTER TABLE accountant_contacts ADD COLUMN IF NOT EXISTS bot_invoices_since timestamptz`);
    // Keyed by the file itself, not tied to the document row: deleting a document and collecting
    // it again must not book the expense again.
    await pool.query(`CREATE TABLE IF NOT EXISTS bot_deliveries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      business_id uuid NOT NULL,
      recipient text NOT NULL,
      sha256 text NOT NULL,
      document_id uuid NOT NULL,
      state text NOT NULL CHECK (state IN ('sending', 'refused', 'sent')),
      attempts integer NOT NULL DEFAULT 1,
      message_id text,
      last_error text,
      claimed_at timestamptz NOT NULL,
      sent_at timestamptz,
      UNIQUE (business_id, recipient, sha256)
    )`);
    await pool.query(`ALTER TABLE bot_deliveries ADD COLUMN IF NOT EXISTS bot_reaction text`);
    await pool.query(`ALTER TABLE bot_deliveries ADD COLUMN IF NOT EXISTS bot_reaction_at timestamptz`);
  })().catch((error) => {
    schemaReady = null;
    throw error;
  });
  return schemaReady;
}

export interface BotContact {
  businessId: string;
  businessName: string;
  accountantEmail: string | null;
  accountantPhone: string | null;
}

export interface BotDeliveryResult {
  sent: number;
  /** Documents whose amount a person has to confirm first; they go once approved. */
  waitingForReview: number;
  /** What a person has to look at, in plain words. */
  problems: string[];
  /** Files the bot put a reaction on since the last run, with the reaction. */
  ticked: string[];
  /** Sent in the last week with no reaction yet. For the record only: no tick proves nothing. */
  notTicked: string[];
  messageId?: string;
  reason?: string;
}

interface RunOptions {
  now?: Date;
  gapMs?: number;
}

interface PendingFile {
  documentId: string;
  vendor: string;
  issuedAt: Date;
  filename: string;
  mimeType: string;
  sha256: string;
  content: Uint8Array;
}

const describe = (doc: { vendor: string; issuedAt: Date }) =>
  `${doc.vendor} ${new Date(doc.issuedAt).toISOString().slice(0, 10)}`;

/** Sends one business's new invoices to its expenses bot. Safe to run at any time, any number of times. */
export async function deliverNewInvoicesToBot(biz: BotContact, options: RunOptions = {}): Promise<BotDeliveryResult> {
  const now = options.now ?? new Date();
  const result: BotDeliveryResult = { sent: 0, waitingForReview: 0, problems: [], ticked: [], notTicked: [] };
  const to = expenseBotNumber({ email: biz.accountantEmail, phone: biz.accountantPhone });
  if (!to) return { ...result, reason: "the accountant is not an expenses bot" };
  await ensureBotDeliverySchema();

  // The first run for a bot starts at the current month, so nobody's old invoices pour in.
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const contact = await pool.query<{ since: Date; mailSince: Date | null }>(
    `UPDATE accountant_contacts SET bot_invoices_since = COALESCE(bot_invoices_since, $2)
      WHERE business_id = $1 RETURNING bot_invoices_since AS since, mail_invoices_since AS "mailSince"`,
    [biz.businessId, monthStart.toISOString()],
  );
  const since = contact.rows[0]?.since ?? monthStart;
  const mailSince = contact.rows[0]?.mailSince ?? null;
  // What the ad collector brought is always the owner's own expense. A mailed bill goes only from a
  // listed supplier or on the owner's word, and only once mail was switched on for this bot. The
  // rest, WhatsApp documents too, can be invoices the owner issued to customers.
  const eligible = [biz.businessId, new Date(since).toISOString(), [...AD_SOURCES]];

  const review = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM documents
      WHERE business_id = $1 AND issued_at >= $2 AND source = ANY($3::text[]) AND status = 'REVIEW'`,
    eligible,
  );
  result.waitingForReview = review.rows[0]?.n ?? 0;

  const waiting = await pool.query<PendingFile>(
    `SELECT d.id AS "documentId", d.vendor_name AS vendor, d.issued_at AS "issuedAt",
            f.filename, f.mime_type AS "mimeType", f.sha256, f.content
       FROM documents d
       JOIN document_files f ON f.document_id = d.id
       LEFT JOIN bot_deliveries b
         ON b.business_id = d.business_id AND b.recipient = $4 AND b.sha256 = f.sha256
      WHERE d.business_id = $1
        AND ((d.issued_at >= $2 AND d.source = ANY($3::text[]) AND d.status = 'PENDING')
          OR ($7::timestamptz IS NOT NULL AND ${mailBillMayGo("$7")}))
        AND (b.id IS NULL OR (b.state = 'refused' AND b.attempts < $5 AND b.claimed_at <= $6))
      ORDER BY d.issued_at ASC
      LIMIT ${MAX_PER_RUN}`,
    [...eligible, to, MAX_ATTEMPTS, new Date(now.getTime() - RETRY_AFTER_MS).toISOString(),
      mailSince && new Date(mailSince).toISOString()],
  );

  if (waiting.rows.length > 0) {
    if (!isDaytimeInIsrael(now)) result.reason = "waiting for the morning in Israel";
    else await sendFiles(biz, to, waiting.rows, now, options.gapMs ?? 5_000, result);
  }

  await noteBotTicks(biz, to, now, result);

  const stuck = await pool.query<{ vendor: string; issuedAt: Date; state: string; attempts: number }>(
    `SELECT d.vendor_name AS vendor, d.issued_at AS "issuedAt", b.state, b.attempts
       FROM bot_deliveries b JOIN documents d ON d.id = b.document_id
      WHERE b.business_id = $1 AND b.recipient = $2 AND d.status <> 'IGNORED'
        AND ((b.state = 'refused' AND b.attempts >= $3)
          OR (b.state = 'sending' AND (b.last_error IS NOT NULL OR b.claimed_at <= $4)))`,
    [biz.businessId, to, MAX_ATTEMPTS, new Date(now.getTime() - CLAIM_STALE_MS).toISOString()],
  );
  for (const row of stuck.rows) {
    result.problems.push(
      row.state === "refused"
        ? `${describe(row)}: WhatsApp refused it ${row.attempts} times, it was not sent`
        : `${describe(row)}: unclear whether the bot got it, held so it is not booked twice`,
    );
  }
  return result;
}

async function noteBotTicks(biz: BotContact, to: string, now: Date, result: BotDeliveryResult): Promise<void> {
  const open = await pool.query<{ id: string; messageId: string; vendor: string; issuedAt: Date }>(
    `SELECT b.id, b.message_id AS "messageId", d.vendor_name AS vendor, d.issued_at AS "issuedAt"
       FROM bot_deliveries b JOIN documents d ON d.id = b.document_id
      WHERE b.business_id = $1 AND b.recipient = $2 AND b.state = 'sent' AND b.message_id IS NOT NULL
        AND b.bot_reaction IS NULL AND b.claimed_at > $3
      ORDER BY b.claimed_at`,
    [biz.businessId, to, new Date(now.getTime() - TICK_WAIT_MS).toISOString()],
  );
  if (open.rows.length === 0) return;

  let reactions: Record<string, { text: string; at: string }> = {};
  try {
    const { bridgeGetFileReactions } = await import("./whatsapp-bridge-client");
    reactions = await bridgeGetFileReactions(biz.businessId, open.rows.map((row) => row.messageId));
  } catch (error) {
    console.error(`[bot-delivery] no ticks read for ${biz.businessName}:`, error);
  }
  for (const row of open.rows) {
    const reaction = reactions[row.messageId];
    if (!reaction) {
      result.notTicked.push(describe(row));
      continue;
    }
    await pool.query(`UPDATE bot_deliveries SET bot_reaction = $2, bot_reaction_at = $3 WHERE id = $1`, [
      row.id, reaction.text, reaction.at,
    ]);
    result.ticked.push(`${describe(row)}: ${reaction.text}`);
  }
}

async function sendFiles(
  biz: BotContact, to: string, files: PendingFile[], now: Date, gapMs: number, result: BotDeliveryResult,
): Promise<void> {
  const { bridgeGetStatus, bridgeSendDocument } = await import("./whatsapp-bridge-client");
  const session = await bridgeGetStatus(biz.businessId);
  if (session.status !== "connected") {
    result.reason = `the business WhatsApp is not linked (bridge status: ${session.status})`;
    result.problems.push(`${files.length} invoice(s) wait: ${result.reason}`);
    return;
  }

  let first = true;
  for (const file of files) {
    // The claim is written before the send, and only one run can win it.
    const claim = await pool.query<{ id: string }>(
      `INSERT INTO bot_deliveries (business_id, recipient, sha256, document_id, state, claimed_at)
       VALUES ($1, $2, $3, $4, 'sending', $5)
       ON CONFLICT (business_id, recipient, sha256) DO UPDATE
         SET state = 'sending', attempts = bot_deliveries.attempts + 1, document_id = $4, claimed_at = $5, last_error = NULL
         WHERE bot_deliveries.state = 'refused' AND bot_deliveries.attempts < $6 AND bot_deliveries.claimed_at <= $7
       RETURNING id`,
      [biz.businessId, to, file.sha256, file.documentId, now.toISOString(), MAX_ATTEMPTS,
        new Date(now.getTime() - RETRY_AFTER_MS).toISOString()],
    );
    const claimId = claim.rows[0]?.id;
    if (!claimId) continue;

    if (!first && gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
    first = false;

    let messageId: string | undefined;
    try {
      const sent = await bridgeSendDocument(biz.businessId, to, Buffer.from(file.content), file.filename, undefined, file.mimeType);
      if (!sent.ok) throw new Error("the sender did not confirm the document");
      messageId = sent.messageId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[bot-delivery] ${describe(file)} for ${biz.businessName}: ${message}`);
      await pool.query(`UPDATE bot_deliveries SET state = $2, last_error = $3 WHERE id = $1`, [
        claimId, provesNothingWasSent(message) ? "refused" : "sending", message.slice(0, 500),
      ]);
      continue;
    }

    result.sent++;
    result.messageId ??= messageId;
    await pool.query(`UPDATE bot_deliveries SET state = 'sent', message_id = $2, sent_at = now() WHERE id = $1`, [
      claimId, messageId ?? null,
    ]);
    await pool.query(`UPDATE documents SET status = 'SENT', updated_at = now() WHERE id = $1`, [file.documentId]);
    await pool.query(`UPDATE accountant_contacts SET last_delivered_at = now() WHERE business_id = $1`, [biz.businessId]);
  }
}

/** Every business whose accountant is an expenses bot and whose automatic sending is on. */
export async function deliverNewInvoicesToBots(options: RunOptions = {}): Promise<{
  sent: number; waitingForReview: number; problems: string[]; ticked: string[]; notTicked: string[];
}> {
  const total = { sent: 0, waitingForReview: 0, problems: [] as string[], ticked: [] as string[], notTicked: [] as string[] };
  const contacts = await pool.query<BotContact>(
    `SELECT b.id AS "businessId", b.name AS "businessName", ac.email AS "accountantEmail", ac.phone AS "accountantPhone"
       FROM businesses b JOIN accountant_contacts ac ON ac.business_id = b.id
      WHERE ac.auto_monthly_delivery = true AND COALESCE(TRIM(ac.email), '') = '' AND COALESCE(TRIM(ac.phone), '') != ''`,
  );
  for (const biz of contacts.rows) {
    if (!expenseBotNumber({ email: biz.accountantEmail, phone: biz.accountantPhone })) continue;
    try {
      const result = await deliverNewInvoicesToBot(biz, options);
      total.sent += result.sent;
      total.waitingForReview += result.waitingForReview;
      total.problems.push(...result.problems.map((p) => `${biz.businessName}: ${p}`));
      total.ticked.push(...result.ticked.map((t) => `${biz.businessName}: ${t}`));
      total.notTicked.push(...result.notTicked.map((t) => `${biz.businessName}: ${t}`));
    } catch (error) {
      console.error(`[bot-delivery] failed for ${biz.businessName}:`, error);
      total.problems.push(`${biz.businessName}: the run failed (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return total;
}
