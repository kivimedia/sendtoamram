// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "fs";

// Matan's dashboard showed ₪11,161 for November: $826.22 of Meta receipts added to shekels,
// and each dollar receipt listed with a shekel sign.

const answers: Array<[string, unknown[]]> = [
  ["FROM businesses", [{ id: "b", name: "עסק", accountantDisplayName: "עמרם" }]],
  ["GROUP BY 1", [
    { currency: "ILS", total: 1033449, current: 0, previous: 1033449 },
    { currency: "USD", total: 82622, current: 0, previous: 82622 },
  ]],
  ["FROM inbox_connections", [{ cnt: 0 }]],
  ["FROM documents", [{ documents: 3, amountCents: 1116071, sent: 0, pending: 3, review: 0 }]],
];

vi.mock("../../server/db", () => ({
  pool: {
    query: vi.fn(async (sql: string) => ({ rows: answers.find(([part]) => sql.includes(part))?.[1] ?? [] })),
  },
}));

describe("dashboard totals", () => {
  it("gives one total per currency, and amountCents holds shekels only", async () => {
    const { AppStorePg } = await import("../../server/store-pg");
    const summary = await new AppStorePg().getDashboardSummary("b");
    expect(summary.totals.amounts).toEqual([
      { currency: "ILS", cents: 1033449 },
      { currency: "USD", cents: 82622 },
    ]);
    expect(summary.totals.amountCents).toBe(1033449);
    // Shekels and dollars together have no one percentage.
    expect(summary.month.amountDeltaPercent).toBeNull();
  });
});

describe("amounts on screen", () => {
  it("shows each receipt in its own currency", async () => {
    const { formatAmount, formatAmounts } = await import("../lib/money");
    expect(formatAmount(65000, "USD")).toBe("$650");
    expect(formatAmount(1033449, "ILS")).toBe("₪10,334");
    expect(formatAmount(0, "USD")).toBe("ממתין לחילוץ");
    expect(formatAmounts([{ currency: "ILS", cents: 1033449 }, { currency: "USD", cents: 82622 }])).toBe("₪10,334 + $826");
    expect(formatAmounts([])).toBe("ממתין לחילוץ");
  });

  it("never shows an amount without its currency", () => {
    for (const page of ["src/pages/DashboardPage.tsx", "src/pages/accountant/AccountantClientPage.tsx"]) {
      const code = readFileSync(page, "utf8");
      expect(code).not.toMatch(/function formatAmount/);
      for (const [call] of code.matchAll(/formatAmount\([^()]*\)/g)) expect(call).toContain("currency");
    }
  });
});

describe("month to month change", () => {
  it("is a percentage only when there is one currency", async () => {
    const { amountDeltaPercent } = await import("../../server/services/money");
    const ils = (cents: number) => [{ currency: "ILS", cents }];
    expect(amountDeltaPercent(ils(150), ils(100))).toBe(50);
    expect(amountDeltaPercent(ils(150), ils(0))).toBe(100);
    expect(amountDeltaPercent(ils(150), [{ currency: "USD", cents: 100 }])).toBeNull();
  });
});
