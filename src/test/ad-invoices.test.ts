// @vitest-environment node
import { ownerCookie } from "./stubs/owner-cookie";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "crypto";
import type { FastifyInstance } from "fastify";
import { decodeIngestFile, MAX_FILE_BYTES, contentDisposition } from "../../server/services/ad-invoices";

// Google Ads statements and Meta ads receipts never reach a business's Gmail (they go to the ad
// account's payments contacts), so the app could not collect them. A collector now posts each PDF
// to /api/ingest/:businessId/documents; these tests hold the guard rails of that door.

const SECRET = "test-cron-secret-not-real";
const BUSINESS = "11111111-2222-4333-8444-555555555555";

function pdfBytes(size = 2000): Buffer {
  const head = Buffer.from("%PDF-1.5\n");
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), 0x20)]);
}

function payload(overrides: Record<string, unknown> = {}, bytes = pdfBytes()) {
  return {
    source: "GOOGLE_ADS",
    externalRef: "google-ads:000-000-0000:2026-11",
    vendorName: "Google Ads",
    type: "INVOICE",
    amountCents: 1033449,
    currency: "ILS",
    issuedAt: "2026-11-30T12:00:00.000Z",
    file: {
      filename: "google-ads-statement-2026-11.pdf",
      mimeType: "application/pdf",
      base64: bytes.toString("base64"),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    ...overrides,
  };
}

describe("decodeIngestFile", () => {
  it("accepts a real PDF and returns its checksum", async () => {
    const bytes = pdfBytes();
    const out = decodeIngestFile(payload({}, bytes).file as any);
    expect(out.bytes.length).toBe(bytes.length);
    expect(out.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("refuses bytes that are not a PDF", async () => {
    const file = { filename: "x.pdf", mimeType: "application/pdf" as const, base64: Buffer.from("<html>login</html>").toString("base64") };
    expect(() => decodeIngestFile(file)).toThrow(/not a PDF/);
  });

  it("refuses a checksum that does not match (a truncated copy)", async () => {
    const file = { ...payload().file, sha256: "0".repeat(64) } as any;
    expect(() => decodeIngestFile(file)).toThrow(/checksum/);
  });

  it("refuses a file over the size limit", async () => {
    const big = pdfBytes(MAX_FILE_BYTES + 10);
    expect(() => decodeIngestFile({ filename: "big.pdf", mimeType: "application/pdf", base64: big.toString("base64") })).toThrow(/larger/);
  });

  it("strips path characters from the file name", async () => {
    const out = decodeIngestFile({ ...payload().file, filename: "../../etc/passwd.pdf" } as any);
    expect(out.filename).not.toContain("/");
  });
});

describe("contentDisposition", () => {
  it("keeps a Hebrew file name for the download", async () => {
    const h = contentDisposition("קבלה מטא.pdf");
    expect(h).toContain("filename*=UTF-8''");
    expect(h).toContain(encodeURIComponent("קבלה מטא.pdf"));
    expect(h).toMatch(/^attachment; filename="[\x20-\x7e]+"/);
  });
});

describe("ingest route", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    process.env.CRON_SECRET = SECRET;
    delete process.env.DATABASE_URL;
    const { createServer } = await import("../../server/app");
    app = await createServer();
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const url = `/api/ingest/${BUSINESS}/documents`;

  it("refuses a post without the secret", async () => {
    const res = await app.inject({ method: "POST", url, payload: payload() });
    expect(res.statusCode).toBe(401);
  });

  it("refuses a wrong secret", async () => {
    const res = await app.inject({ method: "POST", url, payload: payload(), headers: { authorization: "Bearer wrong" } });
    expect(res.statusCode).toBe(401);
  });

  it("refuses an unknown source", async () => {
    const res = await app.inject({
      method: "POST", url, payload: payload({ source: "TIKTOK_ADS" }), headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(res.statusCode).toBe(400);
  });

  it("takes a 1 MB+ receipt PDF (Meta's are about 1 MB) without a 413", async () => {
    const res = await app.inject({
      method: "POST", url, payload: payload({}, pdfBytes(1_200_000)), headers: { authorization: `Bearer ${SECRET}` },
    });
    // Without a database the request gets past the body limit and validation, then stops at storage.
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/not configured/);
  });

  it("answers 404 for a document with no stored file", async () => {
    const res = await app.inject({ method: "GET", url: `/api/dashboard/${BUSINESS}/documents/${BUSINESS}/file`, headers: await ownerCookie(BUSINESS) });
    expect(res.statusCode).toBe(404);
  });
});

describe("ingest route with no CRON_SECRET set", () => {
  it("fails closed (the cron routes stay open, this one writes)", { timeout: 120_000 }, async () => {
    const Fastify = (await import("fastify")).default;
    const { env } = await import("../../server/config");
    const saved = env.CRON_SECRET;
    (env as any).CRON_SECRET = undefined;
    try {
      const { registerIngestRoutes } = await import("../../server/routes/ingest");
      const app = Fastify();
      await registerIngestRoutes(app);
      const res = await app.inject({ method: "POST", url: `/ingest/${BUSINESS}/documents`, payload: payload() });
      expect(res.statusCode).toBe(401);
      await app.close();
    } finally {
      (env as any).CRON_SECRET = saved;
    }
  });
});
