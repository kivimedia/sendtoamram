import { env } from "../config";
import { store } from "../store";
import { getValidAccessToken } from "./oauth";
import { isAiEnabled, extractInvoiceFromText, extractInvoiceFromImage, extractInvoiceFromPdf, type VendorCategoryMapping, type ExtractedInvoice } from "./ai";

import { loadMailRules, type MailRules } from "./mail-suppliers";

// Max AI reads per run, inside a time budget well under the function's 300 s limit.
// Only a real AI call uses a slot: a file the AI could not read used to use one up, so
// five mislabelled PDFs at the top of the inbox meant no receipt was read at all.
const AI_BATCH_LIMIT = 25;
const AI_TIME_BUDGET_MS = 150_000;

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1";

interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet: string;
  payload: {
    headers: Array<{ name: string; value: string }>;
    mimeType: string;
    body?: { data?: string; size: number };
    parts?: Array<{
      mimeType: string;
      filename?: string;
      body?: { data?: string; attachmentId?: string; size: number };
      parts?: Array<any>;
    }>;
  };
  internalDate: string;
}

interface GmailListResponse {
  messages?: Array<{ id: string; threadId: string }>;
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

interface GmailHistoryResponse {
  history?: Array<{
    id: string;
    messagesAdded?: Array<{ message: { id: string; labelIds?: string[] } }>;
  }>;
  historyId: string;
  nextPageToken?: string;
}

// ─── Gmail API helpers ───

export async function gmailFetch(accessToken: string, path: string): Promise<any> {
  const response = await fetch(`${GMAIL_API}/users/me${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Gmail API ${path} failed (${response.status}): ${text}`);
  }
  return response.json();
}

async function fetchRecentMessageIds(accessToken: string, maxResults: number, afterDate?: Date): Promise<string[]> {
  let q = "has:attachment OR subject:(חשבונית OR invoice OR receipt OR קבלה OR payment OR תשלום OR billing OR הזמנה)";
  if (afterDate) {
    const y = afterDate.getFullYear();
    const m = String(afterDate.getMonth() + 1).padStart(2, "0");
    const d = String(afterDate.getDate()).padStart(2, "0");
    q = `after:${y}/${m}/${d} (${q})`;
  }
  const data: GmailListResponse = await gmailFetch(
    accessToken,
    `/messages?maxResults=${maxResults}&q=${encodeURIComponent(q)}`,
  );
  return (data.messages ?? []).map((m) => m.id);
}

async function fetchNewMessageIdsSinceHistory(
  accessToken: string,
  startHistoryId: string,
  onExpired: () => Promise<string[]> = () => fetchRecentMessageIds(accessToken, 50),
): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;

  try {
    do {
      const params = new URLSearchParams({
        startHistoryId,
        historyTypes: "messageAdded",
      });
      if (pageToken) params.set("pageToken", pageToken);

      const data: GmailHistoryResponse = await gmailFetch(
        accessToken,
        `/history?${params.toString()}`,
      );
      for (const entry of data.history ?? []) {
        for (const added of entry.messagesAdded ?? []) {
          ids.push(added.message.id);
        }
      }
      pageToken = data.nextPageToken;
    } while (pageToken);
  } catch (error: any) {
    // If history ID is invalid/expired, fall back to full fetch
    if (error.message?.includes("404") || error.message?.includes("historyId")) {
      console.warn("Gmail historyId expired, falling back to full fetch");
      return onExpired();
    }
    throw error;
  }

  return ids;
}

/** The mail worth opening for an account that reads only its listed suppliers. */
export function supplierMailQuery(rules: MailRules): string {
  // Gmail counts days in its own time zone, so ask one day early; the exact start is checked per mail.
  const from = new Date(rules.since.getTime() - 86_400_000).toISOString().slice(0, 10).replace(/-/g, "/");
  const senders = [...new Set(rules.suppliers.map((s) => `from:${s.sender.replace(/^@/, "")}`))];
  const bills = "subject:(חשבונית OR חשבון OR קבלה OR תשלום OR חיוב OR ארנונה OR אגרה OR invoice OR receipt OR payment OR billing OR bill OR statement OR subscription)";
  const files = "filename:(חשבונית OR קבלה OR חשבון OR invoice OR receipt OR bill)";
  return `after:${from} -in:sent -in:drafts -in:chats (${[...senders, bills, files].join(" OR ")})`;
}

async function listAllMessageIds(accessToken: string, query: string): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ maxResults: "500", q: query });
    if (pageToken) params.set("pageToken", pageToken);
    const data: GmailListResponse = await gmailFetch(accessToken, `/messages?${params.toString()}`);
    ids.push(...(data.messages ?? []).map((m) => m.id));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return ids;
}

/**
 * The pickup for an account that reads only its listed suppliers. The place in the mailbox moves
 * on only once every mail up to it was opened, and one that failed is on record to be tried again,
 * so a run that ends early loses nothing.
 */
async function syncListedSuppliers(
  accessToken: string,
  inbox: { id: string; businessId: string; gmailHistoryId?: string | null },
  rules: MailRules,
  vendorMappings: VendorCategoryMapping[],
  timeBudgetMs: number,
): Promise<{ newDocuments: number; aiRead: number; skippedNotReceipts: number }> {
  const { mailsNotSettled, mailsToRetry, takeInMail } = await import("./mail-intake");
  const startedAt = Date.now();
  const latestHistoryId = await getLatestHistoryId(accessToken);
  // Oldest first, as Gmail's history already is: a bill is taken before the receipt that pays it.
  const listAll = async () => (await listAllMessageIds(accessToken, supplierMailQuery(rules))).reverse();
  const listed = inbox.gmailHistoryId
    ? await fetchNewMessageIdsSinceHistory(accessToken, inbox.gmailHistoryId, listAll)
    : await listAll();
  const again = await mailsToRetry(inbox.businessId, inbox.id);
  const waiting = await mailsNotSettled(inbox.businessId, [...again, ...listed]);

  const total = { newDocuments: 0, aiRead: 0, skippedNotReceipts: 0 };
  let left = waiting.length;
  for (const messageId of waiting) {
    if (total.aiRead >= AI_BATCH_LIMIT || Date.now() - startedAt > timeBudgetMs) break;
    const mail = await takeInMail(accessToken, messageId, inbox, rules, vendorMappings);
    if (mail.outcome !== "no_reader") left--;
    if (mail.created) total.newDocuments++;
    if (mail.usedAi) total.aiRead++;
    if (mail.done && !mail.created) total.skippedNotReceipts++;
  }
  if (left === 0) await store.updateInboxSyncCursor(inbox.id, latestHistoryId);
  console.log(`[gmail-sync] Listed suppliers only: ${total.newDocuments} new, ${total.aiRead} AI reads, ${left} mails not opened yet`);
  return total;
}

export async function fetchGmailMessage(accessToken: string, messageId: string): Promise<GmailMessage> {
  return gmailFetch(accessToken, `/messages/${messageId}?format=full`);
}

export async function fetchGmailAttachment(accessToken: string, messageId: string, attachmentId: string): Promise<string> {
  const data = await gmailFetch(accessToken, `/messages/${messageId}/attachments/${attachmentId}`);
  // Gmail returns base64url encoding — convert to standard base64
  return (data.data as string).replace(/-/g, "+").replace(/_/g, "/");
}

interface AttachmentInfo {
  filename: string;
  mimeType: string;
  attachmentId: string;
}

export async function getLatestHistoryId(accessToken: string): Promise<string> {
  const profile = await gmailFetch(accessToken, "/profile");
  return profile.historyId;
}

// ─── Email → Document extraction ───

function extractPlainText(message: GmailMessage): string | null {
  if (message.payload.body?.data) {
    return Buffer.from(message.payload.body.data, "base64url").toString("utf-8");
  }
  const textPart = message.payload.parts?.find((p) => p.mimeType === "text/plain");
  if (textPart?.body?.data) {
    return Buffer.from(textPart.body.data, "base64url").toString("utf-8");
  }
  // Check nested parts (multipart/alternative inside multipart/mixed)
  for (const part of message.payload.parts ?? []) {
    if (part.parts) {
      const nested = part.parts.find((p: any) => p.mimeType === "text/plain");
      if (nested?.body?.data) {
        return Buffer.from(nested.body.data, "base64url").toString("utf-8");
      }
    }
  }
  return null;
}

/**
 * What the AI can read in an attachment. Gmail labels many receipt PDFs (Stripe, fal,
 * Supabase) as application/octet-stream, so the file name counts as much as the type.
 */
export function attachmentKind(att: { filename: string; mimeType: string }):
  | { kind: "pdf"; mediaType: "application/pdf" }
  | { kind: "image"; mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp" }
  | null {
  const name = (att.filename || "").toLowerCase();
  const mime = (att.mimeType || "").toLowerCase();
  if (mime === "application/pdf" || name.endsWith(".pdf")) return { kind: "pdf", mediaType: "application/pdf" };
  if (mime === "image/png" || name.endsWith(".png")) return { kind: "image", mediaType: "image/png" };
  if (mime === "image/jpeg" || name.endsWith(".jpg") || name.endsWith(".jpeg")) return { kind: "image", mediaType: "image/jpeg" };
  if (mime === "image/gif") return { kind: "image", mediaType: "image/gif" };
  if (mime === "image/webp") return { kind: "image", mediaType: "image/webp" };
  return null;
}

/** The attachment worth reading: a PDF named like a receipt or invoice, then any PDF, then an image. */
export function pickAttachment<T extends { filename: string; mimeType: string }>(attachments: T[]): T | null {
  const pdfs = attachments.filter((a) => attachmentKind(a)?.kind === "pdf");
  const named = pdfs.find((a) => /receipt|invoice|קבלה|חשבונית/i.test(a.filename));
  return named ?? pdfs[0] ?? attachments.find((a) => attachmentKind(a)?.kind === "image") ?? null;
}

export function extractDocumentFromEmail(
  message: GmailMessage,
  inbox: { id: string; businessId: string },
): {
  businessId: string;
  inboxConnectionId: string;
  source: string;
  type: string;
  status: string;
  vendorName: string;
  amountCents: number;
  currency: string;
  vatCents: number | null;
  issuedAt: string;
  confidence: number;
  category: string | null;
  rawText: string | null;
  gmailMessageId: string;
  attachments: AttachmentInfo[];
  attachmentFilenames: string[];
  hasInvoiceSignal: boolean;
  emailHeader: string;
} | null {
  const headers = Object.fromEntries(
    message.payload.headers.map((h) => [h.name.toLowerCase(), h.value]),
  );
  const subject = headers["subject"] ?? "";
  const from = headers["from"] ?? "";
  const date = new Date(parseInt(message.internalDate));

  // Extract sender name
  const vendorMatch = from.match(/^"?([^"<]+)"?\s*</);
  const vendorName = vendorMatch?.[1]?.trim() ?? from.split("@")[0]?.replace(/[._-]/g, " ") ?? "Unknown";

  const lowerSubject = subject.toLowerCase();
  const hasInvoiceSignal = /invoice|חשבונית|receipt|קבלה|payment|תשלום|billing|הזמנה|order|confirmation/.test(lowerSubject);

  const hasAttachment = message.payload.parts?.some(
    (p) =>
      p.filename &&
      p.filename.length > 0 &&
      (p.filename.endsWith(".pdf") || p.filename.endsWith(".png") ||
       p.filename.endsWith(".jpg") || p.filename.endsWith(".jpeg") ||
       p.filename.endsWith(".xlsx") || p.filename.endsWith(".csv")),
  );

  // Accept emails that have invoice signals OR attachments
  if (!hasInvoiceSignal && !hasAttachment) {
    return null;
  }

  const bodyText = extractPlainText(message);

  // Determine type
  let type = "INVOICE";
  if (/receipt|קבלה/.test(lowerSubject)) type = "RECEIPT";
  else if (/subscription|מנוי/.test(lowerSubject)) type = "SUBSCRIPTION";
  else if (/confirmation|אישור/.test(lowerSubject)) type = "PAYMENT_CONFIRMATION";

  // Try to extract amount from subject or snippet (basic regex)
  let amountCents = 0;
  const amountMatch = (subject + " " + (message.snippet ?? "")).match(
    /(?:₪|ILS|NIS)\s*([\d,]+\.?\d*)|(\d[\d,]*\.?\d*)\s*(?:₪|ILS|NIS)/,
  );
  if (amountMatch) {
    const raw = (amountMatch[1] ?? amountMatch[2]).replace(/,/g, "");
    amountCents = Math.round(parseFloat(raw) * 100);
  }

  // Collect downloadable attachments
  const attachments: AttachmentInfo[] = [];
  const attachmentFilenames: string[] = [];
  for (const part of message.payload.parts ?? []) {
    if (part.body?.attachmentId && part.filename && part.filename.length > 0) {
      const lower = part.filename.toLowerCase();
      if (lower.endsWith(".pdf") || lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
        attachments.push({
          filename: part.filename,
          mimeType: part.mimeType,
          attachmentId: part.body.attachmentId,
        });
        attachmentFilenames.push(part.filename);
      }
    }
  }

  return {
    businessId: inbox.businessId,
    inboxConnectionId: inbox.id,
    source: "EMAIL",
    type,
    status: "PENDING",
    vendorName,
    amountCents,
    currency: "ILS",
    vatCents: amountCents > 0 ? Math.floor(amountCents * 0.17) : null,
    issuedAt: date.toISOString(),
    confidence: hasInvoiceSignal && hasAttachment ? 0.85 : hasInvoiceSignal ? 0.65 : 0.45,
    category: null,
    rawText: bodyText?.substring(0, 2000) ?? null,
    gmailMessageId: message.id,
    attachments,
    attachmentFilenames,
    hasInvoiceSignal,
    emailHeader: `From: ${from}\nSubject: ${subject}`,
  };
}

type EmailDoc = NonNullable<ReturnType<typeof extractDocumentFromEmail>>;

/**
 * One AI read of the best source in the email. A PDF is read as a document; an image only
 * when the email looks like a bill (otherwise it is usually a logo, signature or photo, and
 * the text says more for less); everything else is read from the email text.
 * Returns null when there was nothing to read (no AI call made).
 */
export async function readWithAi(
  accessToken: string,
  messageId: string,
  doc: EmailDoc,
  businessId: string,
  vendorMappings: VendorCategoryMapping[],
): Promise<ExtractedInvoice | null> {
  const att = pickAttachment(doc.attachments);
  const kind = att ? attachmentKind(att) : null;
  if (att && kind && (kind.kind === "pdf" || doc.hasInvoiceSignal)) {
    const data = await fetchGmailAttachment(accessToken, messageId, att.attachmentId);
    return kind.kind === "pdf"
      ? extractInvoiceFromPdf(businessId, data, undefined, vendorMappings)
      : extractInvoiceFromImage(businessId, data, kind.mediaType, undefined, vendorMappings);
  }
  if (doc.rawText) return extractInvoiceFromText(businessId, `${doc.emailHeader}\n\n${doc.rawText}`, vendorMappings);
  return null;
}

/** Copy what the AI read onto the document, keeping the currency it found. */
function applyExtraction(doc: EmailDoc, extracted: ExtractedInvoice): void {
  if (extracted.confidence <= 0.2) return;
  doc.vendorName = extracted.vendorName || doc.vendorName;
  if (extracted.amountCents > 0) {
    doc.amountCents = extracted.amountCents;
    doc.currency = extracted.currency || doc.currency;
    doc.vatCents = extracted.vatCents;
  } else {
    doc.vatCents = extracted.vatCents ?? doc.vatCents;
  }
  doc.category = extracted.category || doc.category;
  doc.confidence = extracted.confidence;
  doc.type = extracted.type || doc.type;
  if (extracted.issuedAt && extracted.issuedAt !== new Date().toISOString().slice(0, 10)) {
    const issued = new Date(extracted.issuedAt);
    if (!Number.isNaN(issued.getTime())) doc.issuedAt = issued.toISOString();
  }
}

// ─── Main sync function ───

export interface SyncOptions {
  /** Quick scan mode: skip AI, skip attachments, 3-month window, max 10 messages */
  quickScan?: boolean;
}

export async function syncGmailInbox(
  inboxConnectionId: string,
  options?: SyncOptions,
): Promise<{ newDocuments: number; aiRead?: number; skippedNotReceipts?: number }> {
  const { quickScan = false } = options ?? {};
  const inbox = await store.getInboxConnection(inboxConnectionId);
  if (!inbox || !inbox.oauthConnectionId) {
    throw new Error("No OAuth connection for this inbox");
  }

  // Skip incremental sync if a deep scan is active for this inbox
  const hasActiveScan = await store.hasActiveScanForInbox(inboxConnectionId);
  if (hasActiveScan) {
    console.log(`[gmail-sync] Skipping incremental sync for inbox ${inboxConnectionId} — deep scan active`);
    return { newDocuments: 0 };
  }

  const oauth = await store.getOAuthConnection(inbox.oauthConnectionId);
  if (!oauth) {
    throw new Error("OAuth connection not found");
  }

  const accessToken = await getValidAccessToken(oauth, store, env);
  // Read before any mail is: when the rules cannot be read, this throws and nothing is opened.
  const rules = await loadMailRules(inbox.businessId);
  if (rules) {
    const mappings = await store.getVendorCategoryMappings(inbox.businessId);
    // The owner is waiting on the page during a quick scan; the pickup goes on from there.
    return syncListedSuppliers(accessToken, inbox, rules, mappings, quickScan ? 25_000 : AI_TIME_BUDGET_MS);
  }

  // Determine sync strategy
  const historyId = inbox.gmailHistoryId;
  let messageIds: string[];

  if (quickScan) {
    // Quick scan: last 3 months, max 10 messages, no AI
    const threeMonthsAgo = new Date();
    threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
    messageIds = await fetchRecentMessageIds(accessToken, 10, threeMonthsAgo);
  } else if (historyId) {
    messageIds = await fetchNewMessageIdsSinceHistory(accessToken, historyId);
  } else {
    messageIds = await fetchRecentMessageIds(accessToken, 50);
  }

  console.log(`[gmail-sync] Found ${messageIds.length} messages to process for inbox ${inboxConnectionId}${quickScan ? " (quick scan)" : ""}`);

  // Load learned vendor→category mappings for AI prompt enhancement
  let vendorMappings: VendorCategoryMapping[] = [];
  if (!quickScan && isAiEnabled()) {
    try {
      const mappings = await store.getVendorCategoryMappings(inbox.businessId);
      vendorMappings = mappings.map(m => ({
        vendorNameOriginal: m.vendorNameOriginal,
        category: m.category,
      }));
    } catch { /* ignore */ }
  }

  let newDocuments = 0;
  let aiProcessed = 0;
  let skippedNotReceipts = 0;
  const startedAt = Date.now();

  for (const messageId of messageIds) {
    if (await store.hasDocumentForGmailMessage(inbox.businessId, messageId)) {
      continue;
    }

    try {
      const message = await fetchGmailMessage(accessToken, messageId);
      const doc = extractDocumentFromEmail(message, inbox);
      if (!doc) continue;

      const aiAllowed = !quickScan && isAiEnabled() && aiProcessed < AI_BATCH_LIMIT
        && Date.now() - startedAt < AI_TIME_BUDGET_MS;
      if (aiAllowed) {
        try {
          const extracted = await readWithAi(accessToken, messageId, doc, inbox.businessId, vendorMappings);
          if (extracted) {
            aiProcessed++;
            // No confidence threshold: models score this verdict differently (Haiku 4.5 gives
            // 0.1-0.2, Haiku 5.5 gives 0.9+). On the 19-Nov 38-email check no real receipt
            // was ever called "not a receipt" by any model.
            if (extracted.isReceipt === false) {
              // Not a bill at all (client email, screenshot, notification): do not save it.
              skippedNotReceipts++;
              continue;
            }
            applyExtraction(doc, extracted);
          }
        } catch (aiErr) {
          aiProcessed++; // a failing reader still costs time; the cap keeps it bounded
          console.error(`[gmail-sync] AI extraction failed for ${messageId}:`, aiErr);
          // Continue with regex-extracted data
        }
      }

      // Apply learned vendor→category override (exact match wins over AI)
      if (!quickScan && doc.vendorName) {
        try {
          const mapping = await store.getVendorCategoryMapping(inbox.businessId, doc.vendorName);
          if (mapping) {
            doc.category = mapping.category;
            doc.confidence = Math.max(doc.confidence, 0.9);
          }
        } catch { /* ignore */ }
      }

      await store.createDocument(doc);
      newDocuments++;
    } catch (error) {
      console.error(`[gmail-sync] Failed to process message ${messageId}:`, error);
    }
  }

  // Update sync cursor
  try {
    const latestHistoryId = await getLatestHistoryId(accessToken);
    await store.updateInboxSyncCursor(inboxConnectionId, latestHistoryId);
  } catch (error) {
    console.error("[gmail-sync] Failed to update history cursor:", error);
  }

  console.log(`[gmail-sync] Sync complete: ${newDocuments} new documents, ${aiProcessed} AI reads, ${skippedNotReceipts} not receipts`);
  return { newDocuments, aiRead: aiProcessed, skippedNotReceipts };
}

export async function syncAllGmailInboxes(): Promise<{
  total: number; aiRead: number; skippedNotReceipts: number; failedInboxes: number;
}> {
  let total = 0;
  let aiRead = 0;
  let skippedNotReceipts = 0;
  let failedInboxes = 0;
  // Get all businesses that have connected Gmail inboxes
  // We'll iterate all connected Gmail inboxes across all businesses
  try {
    const { pool } = await import("../db");
    const result = await pool.query(
      `SELECT id FROM inbox_connections
       WHERE provider = 'GMAIL' AND status = 'CONNECTED'
         AND auth_method = 'OAUTH' AND oauth_connection_id IS NOT NULL`,
    );
    for (const row of result.rows) {
      try {
        const result = await syncGmailInbox(row.id);
        total += result.newDocuments;
        aiRead += result.aiRead ?? 0;
        skippedNotReceipts += result.skippedNotReceipts ?? 0;
      } catch (error) {
        failedInboxes++;
        console.error(`[gmail-sync] Failed to sync inbox ${row.id}:`, error);
      }
    }
  } catch {
    // Fallback for JSON store
    // Can't easily iterate all businesses in JSON mode without exposing internals
    console.log("[gmail-sync] Periodic sync skipped (no DATABASE_URL)");
  }
  return { total, aiRead, skippedNotReceipts, failedInboxes };
}
