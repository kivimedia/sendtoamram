import { currencySymbol, type CurrencyAmount } from "../../server/services/money";

export { currencySymbol };

const NOT_READ_YET = "ממתין לחילוץ";

export function formatAmount(cents: number | null | undefined, currency: string | null | undefined): string {
  if (!cents) return NOT_READ_YET;
  return `${currencySymbol(currency)}${(cents / 100).toLocaleString("he-IL", { maximumFractionDigits: 0 })}`;
}

/** "₪10,334 + $826": different currencies are listed side by side, never added up. */
export function formatAmounts(amounts: CurrencyAmount[] | undefined): string {
  const shown = (amounts ?? []).filter((a) => a.cents !== 0);
  return shown.length ? shown.map((a) => formatAmount(a.cents, a.currency)).join(" + ") : NOT_READ_YET;
}
