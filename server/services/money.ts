export interface MoneyRow {
  amountCents: number;
  currency?: string | null;
}

export interface CurrencyAmount {
  currency: string;
  cents: number;
}

const SYMBOLS: Record<string, string> = { ILS: "₪", USD: "$", EUR: "€", GBP: "£" };

export function currencySymbol(currency?: string | null): string {
  const code = currencyOf({ amountCents: 0, currency });
  return SYMBOLS[code] ?? `${code} `;
}

export function currencyOf(row: MoneyRow): string {
  return row.currency?.trim().toUpperCase() || "ILS";
}

/**
 * One total per currency, shekels first. Receipts in dollars (Meta Ads, most software) must
 * never be added to shekel ones: the accountant would book a wrong sum.
 */
export function totalsByCurrency(rows: MoneyRow[]): CurrencyAmount[] {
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
      return `${currencySymbol(currency)}${amount}`;
    })
    .join(" + ");
}

export function shekelCents(amounts: CurrencyAmount[]): number {
  return amounts.find((a) => a.currency === "ILS")?.cents ?? 0;
}

/** Change against the month before, or null when more than one currency is involved. */
export function amountDeltaPercent(current: CurrencyAmount[], previous: CurrencyAmount[]): number | null {
  const now = current.filter((a) => a.cents !== 0);
  const before = previous.filter((a) => a.cents !== 0);
  if (new Set([...now, ...before].map((a) => a.currency)).size > 1) return null;
  const previousCents = before[0]?.cents ?? 0;
  if (previousCents === 0) return 100;
  return Number(((((now[0]?.cents ?? 0) - previousCents) / previousCents) * 100).toFixed(1));
}
