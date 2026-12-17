/**
 * A phone as typed in settings ("050-123-4567", "+972 50 123 4567", "00972...")
 * turned into the digits WhatsApp wants ("972501234567"). Israeli local numbers
 * (leading 0) get the 972 prefix. Returns null when it cannot be a phone number.
 */
export function toWhatsAppNumber(phone: string): string | null {
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = `972${digits.slice(1)}`;
  if (digits.length < 10 || digits.length > 15) return null;
  return digits;
}

/**
 * Bots that book every file they receive as an expense. They get each invoice itself, once, as
 * it arrives, and never the monthly summary: it would be booked as one more expense.
 * 055-305-5098 = SUMIT's expenses bot (help.sumit.co.il, article 5762285).
 */
const EXPENSE_BOTS = new Set(["972553055098"]);

/** The bot's WhatsApp number when this contact is one. An email wins, as for any accountant. */
export function expenseBotNumber(contact: { email?: string | null; phone?: string | null }): string | null {
  if (contact.email?.trim()) return null;
  const number = contact.phone ? toWhatsAppNumber(contact.phone) : null;
  return number && EXPENSE_BOTS.has(number) ? number : null;
}
