export interface MoneyRow {
  amountCents: number;
  currency?: string | null;
}

const SYMBOLS: Record<string, string> = { ILS: "₪", USD: "$", EUR: "€", GBP: "£" };

export function currencyOf(row: MoneyRow): string {
  return row.currency?.trim().toUpperCase() || "ILS";
}

/**
 * One total per currency, shekels first. Receipts in dollars (Meta Ads, most software) must
 * never be added to shekel ones: the accountant would book a wrong sum.
 */
export function totalsByCurrency(rows: MoneyRow[]): { currency: string; cents: number }[] {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const currency = currencyOf(row);
    totals.set(currency, (totals.get(currency) ?? 0) + (row.amountCents || 0));
  }
  if (totals.size === 0) totals.set("ILS", 0);
  return [...totals]
    .map(([currency, cents]) => ({ currency, cents }))
    .sort((a, b) => Number(b.currency === "ILS") - Number(a.currency === "ILS") || a.currency.localeCompare(b.currency));
}

/** "₪10,334 + $826", for the WhatsApp caption and the email. */
export function formatTotals(rows: MoneyRow[]): string {
  return totalsByCurrency(rows)
    .map(({ currency, cents }) => {
      const amount = (cents / 100).toLocaleString("he-IL", { maximumFractionDigits: 0 });
      return `${SYMBOLS[currency] ?? `${currency} `}${amount}`;
    })
    .join(" + ");
}
