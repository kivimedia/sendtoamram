// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

// The monthly report used to go only by email. An accountant (or the expenses bot the
// owner feeds) with only a phone number now gets the PDF on WhatsApp, sent from the
// business's own linked WhatsApp, and an accountant with an email keeps getting email.

const queries: Array<{ sql: string; params: unknown[] }> = [];
let deliveredAlready = false;
let docs: Array<Record<string, unknown>> = [];

vi.mock("../../server/db", () => ({
  pool: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes("FROM monthly_summaries")) return { rows: deliveredAlready ? [{ id: "x" }] : [] };
      if (sql.includes("FROM documents")) return { rows: docs };
      return { rows: [] };
    }),
  },
}));

vi.mock("../../server/services/pdf", () => ({
  generateMonthlyReport: vi.fn(async () => Buffer.from("%PDF-1.4 test report")),
}));

const bridge = {
  status: "connected" as string,
  failOn: "" as string,
  sent: [] as Array<{ businessId: string; to: string; file: Buffer; fileName: string; caption?: string }>,
};

vi.mock("../../server/services/whatsapp-bridge-client", () => ({
  bridgeGetStatus: vi.fn(async (businessId: string) => ({ businessId, status: bridge.status })),
  bridgeSendDocument: vi.fn(async (businessId: string, to: string, file: Buffer, fileName: string, caption?: string) => {
    if (fileName === bridge.failOn) throw new Error("Bridge API failed (500): bad-request");
    bridge.sent.push({ businessId, to, file, fileName, caption });
    return { ok: true, messageId: "WA-MSG-1" };
  }),
}));

let storedFiles: Array<{ filename: string; content: Buffer }> = [];
vi.mock("../../server/services/ad-invoices", () => ({
  storedFilesForPeriod: vi.fn(async () => ({ files: storedFiles, skipped: 0 })),
}));

const resendSend = vi.fn(async () => ({ data: { id: "email-1" }, error: null }));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: resendSend };
  },
}));

const BIZ = {
  businessId: "biz-1",
  businessName: "עסק לדוגמה",
  accountantName: "רואה החשבון",
};

beforeEach(() => {
  queries.length = 0;
  deliveredAlready = false;
  docs = [
    { vendor: "A", amountCents: 10000, currency: "ILS", issuedAt: "2026-10-03", category: "כללי", status: "pending", type: "invoice" },
    { vendor: "B", amountCents: 25050, currency: "ILS", issuedAt: "2026-10-20", category: "כללי", status: "pending", type: "invoice" },
  ];
  bridge.status = "connected";
  bridge.sent.length = 0;
  bridge.failOn = "";
  storedFiles = [];
  resendSend.mockClear();
  process.env.RESEND_API_KEY = "re_test_not_real";
});

describe("phone numbers for WhatsApp", () => {
  it("turns the Israeli number as typed into WhatsApp digits", async () => {
    const { toWhatsAppNumber } = await import("../../server/services/monthly-delivery");
    expect(toWhatsAppNumber("050-123-4567")).toBe("972501234567");
    expect(toWhatsAppNumber("+972 50 123 4567")).toBe("972501234567");
    expect(toWhatsAppNumber("00972501234567")).toBe("972501234567");
    expect(toWhatsAppNumber("12")).toBeNull();
  });
});

describe("which channel the report goes on", () => {
  it("keeps email for an accountant with an email, even with a phone", async () => {
    const { pickDeliveryChannel } = await import("../../server/services/monthly-delivery");
    expect(pickDeliveryChannel({ email: "amram@example.com", phone: "050-123-4567" })).toBe("email");
  });
  it("uses WhatsApp when there is only a phone", async () => {
    const { pickDeliveryChannel } = await import("../../server/services/monthly-delivery");
    expect(pickDeliveryChannel({ email: "", phone: "050-123-4567" })).toBe("whatsapp");
    expect(pickDeliveryChannel({ email: null, phone: "050-123-4567" })).toBe("whatsapp");
  });
  it("sends nothing with neither", async () => {
    const { pickDeliveryChannel } = await import("../../server/services/monthly-delivery");
    expect(pickDeliveryChannel({ email: " ", phone: "" })).toBeNull();
  });
});

describe("delivering the monthly report", () => {
  it("sends the PDF as a WhatsApp document to the bot number and records the delivery", async () => {
    const { deliverMonthlyReport } = await import("../../server/services/monthly-delivery");
    const result = await deliverMonthlyReport(
      { ...BIZ, accountantEmail: null, accountantPhone: "050-123-4567" },
      "2026-10",
    );
    expect(result).toMatchObject({ delivered: true, channel: "whatsapp", to: "972501234567", documentCount: 2, messageId: "WA-MSG-1" });
    expect(bridge.sent).toHaveLength(1);
    expect(bridge.sent[0].businessId).toBe("biz-1");
    expect(bridge.sent[0].fileName).toBe("sendtoamram-2026-10.pdf");
    expect(bridge.sent[0].file.toString()).toContain("%PDF");
    expect(bridge.sent[0].caption).toContain("2026-10");
    expect(bridge.sent[0].caption).toContain("2 מסמכים");
    expect(resendSend).not.toHaveBeenCalled();
    expect(queries.some((q) => q.sql.includes("INSERT INTO monthly_summaries"))).toBe(true);
  });

  it("never adds dollars to shekels: each currency gets its own total", async () => {
    docs = [
      { vendor: "Meta Ads", amountCents: 65000, currency: "USD", issuedAt: "2026-11-23", type: "RECEIPT" },
      { vendor: "Meta Ads", amountCents: 17622, currency: "USD", issuedAt: "2026-11-30", type: "RECEIPT" },
      { vendor: "Google Ads", amountCents: 1033449, currency: "ILS", issuedAt: "2026-11-30", type: "INVOICE" },
    ];
    const { deliverMonthlyReport } = await import("../../server/services/monthly-delivery");
    await deliverMonthlyReport({ ...BIZ, accountantEmail: null, accountantPhone: "050-123-4567" }, "2026-11");
    const caption = bridge.sent[0].caption!;
    expect(caption).not.toContain("11,161");
    expect(caption).toContain("₪10,334");
    expect(caption).toContain("$826");
  });

  it("sends the SUMIT expenses bot only the receipts: it books every file as an expense, so a summary would count twice", async () => {
    storedFiles = [
      { filename: "meta.pdf", content: Buffer.from("%PDF meta") },
      { filename: "google.pdf", content: Buffer.from("%PDF google") },
    ];
    const { deliverMonthlyReport } = await import("../../server/services/monthly-delivery");
    const bot = { ...BIZ, accountantEmail: null, accountantPhone: "+972553055098" };
    const result = await deliverMonthlyReport(bot, "2026-10");
    expect(result).toMatchObject({ delivered: true, to: "972553055098", filesSent: 2 });
    expect(bridge.sent.map((s) => s.fileName)).toEqual(["meta.pdf", "google.pdf"]);
  });

  it("sends the expenses bot nothing, and records nothing, when no receipt file is stored", async () => {
    const { deliverMonthlyReport } = await import("../../server/services/monthly-delivery");
    const bot = { ...BIZ, accountantEmail: null, accountantPhone: "+972553055098" };
    expect((await deliverMonthlyReport(bot, "2026-10")).delivered).toBe(false);
    expect(bridge.sent).toHaveLength(0);
    expect(queries.some((q) => q.sql.includes("INSERT INTO monthly_summaries"))).toBe(false);
  });

  it("records the delivery and names the file when a later file fails, so a retry does not send everything twice", async () => {
    storedFiles = [{ filename: "meta.pdf", content: Buffer.from("%PDF meta") }];
    bridge.failOn = "meta.pdf";
    const { deliverMonthlyReport } = await import("../../server/services/monthly-delivery");
    const result = await deliverMonthlyReport({ ...BIZ, accountantEmail: null, accountantPhone: "050-123-4567" }, "2026-10");
    expect(result).toMatchObject({ delivered: true, filesSent: 1, failedFiles: ["meta.pdf"] });
    expect(queries.some((q) => q.sql.includes("INSERT INTO monthly_summaries"))).toBe(true);
  });

  it("does not send or record anything when the business WhatsApp is not linked", async () => {
    bridge.status = "qr";
    const { deliverMonthlyReport } = await import("../../server/services/monthly-delivery");
    const result = await deliverMonthlyReport(
      { ...BIZ, accountantEmail: null, accountantPhone: "050-123-4567" },
      "2026-10",
    );
    expect(result.delivered).toBe(false);
    expect(result.reason).toContain("not linked");
    expect(bridge.sent).toHaveLength(0);
    expect(queries.some((q) => q.sql.includes("INSERT INTO monthly_summaries"))).toBe(false);
  });

  it("still emails an accountant who has an email, and never touches WhatsApp", async () => {
    const { deliverMonthlyReport } = await import("../../server/services/monthly-delivery");
    const result = await deliverMonthlyReport(
      { ...BIZ, accountantEmail: "amram@example.com", accountantPhone: "050-123-4567" },
      "2026-10",
    );
    expect(result).toMatchObject({ delivered: true, channel: "email", to: "amram@example.com" });
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(bridge.sent).toHaveLength(0);
  });

  it("skips a month already delivered unless asked to send it again", async () => {
    deliveredAlready = true;
    const { deliverMonthlyReport } = await import("../../server/services/monthly-delivery");
    const contact = { ...BIZ, accountantEmail: null, accountantPhone: "050-123-4567" };
    expect((await deliverMonthlyReport(contact, "2026-10")).delivered).toBe(false);
    expect(bridge.sent).toHaveLength(0);
    expect((await deliverMonthlyReport(contact, "2026-10", { resend: true })).delivered).toBe(true);
    expect(bridge.sent).toHaveLength(1);
  });
});
