// @vitest-environment node
import { describe, it, expect } from "vitest";
// @ts-expect-error plain ESM script without types
import * as c from "../../scripts/collect-ad-invoices.mjs";

// The collector decides which Google statement row is "the month" and what amount to store.
// A wrong pick would hand the accountant the wrong month or the closing balance as the expense.

describe("months", () => {
  it("previous month crosses the year", () => {
    expect(c.previousMonth(new Date("2027-01-08T10:00:00Z"))).toBe("2026-12");
    expect(c.previousMonth(new Date("2026-12-07T10:00:00Z"))).toBe("2026-11");
  });

  it("names the statement row the way Google's list prints it", () => {
    expect(c.statementLabel("2026-11")).toBe("November 30, 2026");
    expect(c.statementLabel("2028-02")).toBe("February 29, 2028");
  });

  it("refuses a malformed month", () => {
    expect(() => c.monthBounds("2026-1")).toThrow();
  });
});

describe("parseGoogleStatement", () => {
  // Shape of `pdftotext -layout` on a statement: the four summary numbers come first.
  const text = `1,000.00      Google Ads    Statement\n12,345.67\n-10,000.00  2026  30 - 2026  1\n3,345.67\n  7,000.00  123\n`;

  it("reads opening, activity, payments and closing when they add up", () => {
    const s = c.parseGoogleStatement(text, 334567);
    expect(s).toMatchObject({ ok: true, opening: 100000, activity: 1234567, payments: -1000000, closing: 334567 });
  });

  it("fails when the numbers do not add up", () => {
    const s = c.parseGoogleStatement(text.replace("12,345.67", "12,345.66"), null);
    expect(s.ok).toBe(false);
    expect(s.reason).toMatch(/add up/);
  });

  it("fails when the closing amount differs from the documents list", () => {
    const s = c.parseGoogleStatement(text, 999);
    expect(s.ok).toBe(false);
    expect(s.reason).toMatch(/closing/);
  });

  it("fails on a page with no numbers (a sign-in page saved as PDF)", () => {
    expect(c.parseGoogleStatement("Sign in to continue", null).ok).toBe(false);
  });
});

describe("a Google statement with a fees line", () => {
  // October 2026 had 0.07 in fees. Unread, the document waits for review and never reaches the bot.
  const t = "881.14 Google Ads\n8,566.33\n0.07\n-8,381.14\n1,066.40\n";
  it("counts the fees as part of the month's expense", () => {
    expect(c.parseGoogleStatement(t, 106640)).toEqual({ ok: true, opening: 88114, activity: 856640, payments: -838114, closing: 106640 });
  });
  it("still refuses numbers that do not add up", () => {
    expect(c.parseGoogleStatement(t.replace("0.07", "0.08"), null).ok).toBe(false);
  });
});

describe("parseMetaReceiptSnippet", () => {
  it("reads the transaction, amount and currency", () => {
    const s = "Receipt for 123 (123) Transaction ID 111-222 Payment summary Amount billed $1,176.22 USD Date range Nov 23, 2026";
    expect(c.parseMetaReceiptSnippet(s)).toEqual({ txid: "111-222", amountCents: 117622, currency: "USD" });
  });

  it("returns null when the mail has no transaction id", () => {
    expect(c.parseMetaReceiptSnippet("Your ad account was updated")).toBeNull();
  });
});

describe("shimValue", () => {
  it("decodes a string literal the page returned", () => {
    expect(c.shimValue({ result: '"abc"' })).toBe("abc");
    expect(c.shimValue({ result: '{"a":1}' })).toBe('{"a":1}');
  });

  it("throws on a browser error", () => {
    expect(() => c.shimValue({ error: "MCP error -32001: Request timed out" })).toThrow(/timed out/);
  });
});

describe("passOnToBots", () => {
  const answer = (body: unknown, status = 200) => async (url: string, init: { headers: Record<string, string> }) => {
    expect(url).toBe("https://app.example/api/cron/bot-delivery");
    expect(init.headers.authorization).toBe("Bearer s3");
    return new Response(JSON.stringify(body), { status });
  };

  it("reports what was sent and every problem, so a stuck invoice reaches the failure mail", async () => {
    const r = await c.passOnToBots("https://app.example", "s3", answer({ ok: true, sent: 1, waitingForReview: 2, problems: ["stuck"] }));
    expect(r.sent).toBe(1);
    expect(r.problems).toEqual(["stuck", expect.stringContaining("2 invoice(s)")]);
  });

  it("fails loudly when the app refuses", async () => {
    await expect(c.passOnToBots("https://app.example", "s3", answer({}, 500))).rejects.toThrow("500");
  });
});
