import { createHash, randomUUID } from "crypto";
import { z } from "zod";
import { pool } from "../db";

// Ad platform billing documents (Google Ads monthly statements, Meta ads receipts) never reach
// a business's own Gmail: Google mails them to the account's payments contacts and only shows
// statements in Billing > Documents; Meta mails receipts to whoever manages the ad account.
// A collector that can open those pages (scripts/collect-ad-invoices.mjs) posts each PDF here,
// and the document lands in the business's list like any receipt found in its inbox, with the
// PDF itself kept so it can be downloaded and handed to the accountant.

export const AD_SOURCES = ["GOOGLE_ADS", "META_ADS"] as const;
export type AdSource = (typeof AD_SOURCES)[number];

// Vercel refuses request bodies over 4.5 MB; a Meta receipt PDF is about 1 MB.
export const MAX_FILE_BYTES = 3 * 1024 * 1024;

export const ingestSchema = z.object({
  source: z.enum(AD_SOURCES),
  /** Stable id of the document at its platform, e.g. "google-ads:991-082-8342:2026-11". Re-posting it changes nothing. */
  externalRef: z.string().min(3).max(200),
  vendorName: z.string().min(1).max(120),
  type: z.enum(["INVOICE", "RECEIPT", "PAYMENT_CONFIRMATION"]).default("INVOICE"),
  amountCents: z.number().int().min(0),
  currency: z.string().regex(/^[A-Z]{3}$/),
  issuedAt: z.string().datetime({ offset: true }),
  category: z.string().min(1).max(40).default("שיווק"),
  comments: z.string().max(2000).nullable().optional(),
  rawText: z.string().max(20000).nullable().optional(),
  /** Set when the collector could not confirm the amount from the PDF: the document waits for review. */
  needsReview: z.boolean().default(false),
  file: z.object({
    filename: z.string().min(1).max(200),
    mimeType: z.literal("application/pdf"),
    base64: z.string().min(8),
    sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }),
});

export type IngestInput = z.infer<typeof ingestSchema>;

export interface DecodedFile {
  filename: string;
  mimeType: string;
  bytes: Buffer;
  sha256: string;
}

/** Decodes and checks the PDF the collector sent: real PDF bytes, size limit, matching checksum. */
export function decodeIngestFile(file: IngestInput["file"]): DecodedFile {
  const bytes = Buffer.from(file.base64, "base64");
  if (bytes.length === 0) throw badRequest("file is empty");
  if (bytes.length > MAX_FILE_BYTES) throw badRequest(`file is larger than ${MAX_FILE_BYTES} bytes`);
  if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw badRequest("file is not a PDF");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (file.sha256 && file.sha256 !== sha256) throw badRequest("file checksum does not match");
  const filename = file.filename.replace(/[\\/:*?"<>|\r\n]+/g, "_");
  return { filename, mimeType: file.mimeType, bytes, sha256 };
}

function badRequest(message: string): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = 400;
  return err;
}

let schemaReady: Promise<void> | null = null;

/** Adds the file table and the external reference column once per process (idempotent DDL). */
export function ensureAdInvoiceSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS external_ref text`);
      // documents.source was CHECKed to EMAIL/WHATSAPP, so the first ad document answered 500.
      const check = await pool.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = 'documents'::regclass AND conname = 'documents_source_check'`,
      );
      if (check.rows.length > 0 && !AD_SOURCES.every((s) => check.rows[0].def.includes(`'${s}'`))) {
        await pool.query(`ALTER TABLE documents DROP CONSTRAINT documents_source_check,
          ADD CONSTRAINT documents_source_check CHECK (source = ANY (ARRAY['EMAIL', 'WHATSAPP', ${AD_SOURCES.map((s) => `'${s}'`).join(", ")}]))`);
      }
      // The owner's "ignore" needs a status of its own: until 17-Dec-2026 every press answered 400.
      const status = await pool.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = 'documents'::regclass AND conname = 'documents_status_check'`,
      );
      if (status.rows.length > 0 && !status.rows[0].def.includes("'IGNORED'")) {
        await pool.query(`ALTER TABLE documents DROP CONSTRAINT documents_status_check,
          ADD CONSTRAINT documents_status_check CHECK (status = ANY (ARRAY['SENT', 'PENDING', 'REVIEW', 'IGNORED']))`);
      }
      await pool.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS documents_business_external_ref
           ON documents (business_id, external_ref) WHERE external_ref IS NOT NULL`,
      );
      await pool.query(`CREATE TABLE IF NOT EXISTS document_files (
        id uuid PRIMARY KEY,
        document_id uuid NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE,
        business_id uuid NOT NULL,
        filename text NOT NULL,
        mime_type text NOT NULL,
        size_bytes integer NOT NULL,
        sha256 text NOT NULL,
        content bytea NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    })().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

export interface IngestResult {
  documentId: string;
  created: boolean;
  fileStored: boolean;
  sha256: string;
  sizeBytes: number;
}

/**
 * Saves one ad platform document for a business. The same externalRef twice is one document:
 * the second call only adds the PDF if the first one had none, and never changes what the
 * owner may have edited since.
 */
export async function ingestAdDocument(businessId: string, input: IngestInput): Promise<IngestResult> {
  if (!process.env.DATABASE_URL) throw new Error("Database not configured");
  const file = decodeIngestFile(input.file);
  await ensureAdInvoiceSchema();

  const business = await pool.query(`SELECT 1 FROM businesses WHERE id = $1`, [businessId]);
  if (business.rowCount === 0) throw new Error("Business not found");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM documents WHERE business_id = $1 AND external_ref = $2 FOR UPDATE`,
      [businessId, input.externalRef],
    );
    let documentId: string;
    let created = false;
    if (existing.rows.length > 0) {
      documentId = existing.rows[0].id;
    } else {
      documentId = randomUUID();
      created = true;
      await client.query(
        `INSERT INTO documents
           (id, business_id, inbox_connection_id, source, type, status, vendor_name, amount_cents,
            currency, vat_cents, issued_at, confidence, category, raw_text, gmail_message_id,
            comments, attachment_filenames, external_ref)
         VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, NULL, $9, $10, $11, $12, NULL, $13, $14, $15)`,
        [
          documentId, businessId, input.source, input.type,
          input.needsReview ? "REVIEW" : "PENDING",
          input.vendorName, input.amountCents, input.currency, input.issuedAt,
          input.needsReview ? 0.5 : 0.99,
          input.category, input.rawText ?? null, input.comments ?? null,
          [file.filename], input.externalRef,
        ],
      );
    }
    const stored = await client.query(
      `INSERT INTO document_files (id, document_id, business_id, filename, mime_type, size_bytes, sha256, content)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (document_id) DO NOTHING`,
      [randomUUID(), documentId, businessId, file.filename, file.mimeType, file.bytes.length, file.sha256, file.bytes],
    );
    await client.query("COMMIT");
    return { documentId, created, fileStored: (stored.rowCount ?? 0) > 0, sha256: file.sha256, sizeBytes: file.bytes.length };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getDocumentFile(
  businessId: string,
  documentId: string,
): Promise<{ filename: string; mimeType: string; content: Buffer } | null> {
  if (!process.env.DATABASE_URL) return null;
  await ensureAdInvoiceSchema();
  const r = await pool.query(
    `SELECT filename, mime_type AS "mimeType", content FROM document_files
      WHERE business_id = $1 AND document_id = $2`,
    [businessId, documentId],
  );
  return r.rows[0] ?? null;
}

/** Ids of the documents (out of the given ones) that carry a stored PDF. */
export async function documentIdsWithFiles(businessId: string): Promise<Set<string>> {
  if (!process.env.DATABASE_URL) return new Set();
  try {
    await ensureAdInvoiceSchema();
    const r = await pool.query<{ document_id: string }>(
      `SELECT document_id FROM document_files WHERE business_id = $1`,
      [businessId],
    );
    return new Set(r.rows.map((row) => row.document_id));
  } catch (error) {
    console.error("[ad-invoices] file list failed:", error);
    return new Set();
  }
}

/**
 * Stored PDFs of a business's documents issued in [from, to), for the monthly accountant mail.
 * Stops adding files past maxTotalBytes (Resend takes 40 MB per mail) and says how many it left out.
 */
export async function storedFilesForPeriod(
  businessId: string,
  from: Date,
  to: Date,
  maxTotalBytes = 25 * 1024 * 1024,
): Promise<{ files: { filename: string; content: Buffer }[]; skipped: number }> {
  if (!process.env.DATABASE_URL) return { files: [], skipped: 0 };
  await ensureAdInvoiceSchema();
  const r = await pool.query<{ filename: string; content: Buffer; size_bytes: number }>(
    `SELECT f.filename, f.content, f.size_bytes
       FROM document_files f JOIN documents d ON d.id = f.document_id
      WHERE f.business_id = $1 AND d.issued_at >= $2 AND d.issued_at < $3 AND d.status <> 'IGNORED'
        AND to_jsonb(d) ->> 'mail_hold' IS NULL
      ORDER BY d.issued_at ASC`,
    [businessId, from.toISOString(), to.toISOString()],
  );
  const files: { filename: string; content: Buffer }[] = [];
  let total = 0;
  let skipped = 0;
  for (const row of r.rows) {
    if (total + row.size_bytes > maxTotalBytes) { skipped++; continue; }
    total += row.size_bytes;
    files.push({ filename: row.filename, content: row.content });
  }
  return { files, skipped };
}

/** RFC 5987 header so a Hebrew or odd file name still downloads with its name. */
export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]+/g, "_").replace(/"/g, "");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
