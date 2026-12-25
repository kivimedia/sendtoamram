import { env } from "../config";
import { store } from "../store";
import { createSignInLinkToken } from "./owner-auth";

// One email per address a minute, so the form cannot be used to flood someone's mailbox.
// Kept per server instance: it slows a flood down, it is not a hard limit.
const lastSent = new Map<string, number>();
const GAP_MS = 60 * 1000;

export async function sendOwnerSignInEmail(address: string): Promise<void> {
  const email = address.toLowerCase();
  const now = Date.now();
  for (const [key, at] of lastSent) if (now - at > GAP_MS) lastSent.delete(key);
  if (lastSent.has(email)) return;

  const businesses = await store.findBusinessesForSignIn(email);
  if (businesses.length === 0) return;
  if (!env.RESEND_API_KEY) throw new Error("RESEND_API_KEY is not configured");
  lastSent.set(email, now);

  const link = `${env.FRONTEND_BASE_URL}/signin?token=${encodeURIComponent(createSignInLinkToken(email))}`;
  const { Resend } = await import("resend");
  const result = await new Resend(env.RESEND_API_KEY).emails.send({
    from: env.RESEND_FROM_EMAIL,
    to: email,
    subject: "כניסה לחשבון שלך ב-SendToAmram",
    html: `
<!DOCTYPE html>
<html dir="rtl" lang="he">
<head><meta charset="utf-8"></head>
<body style="font-family:Arial,sans-serif;direction:rtl;text-align:right;background:#f5f5f5;margin:0;padding:20px;">
  <div style="max-width:500px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;">
    <div style="background:#c2410c;padding:24px 32px;">
      <h1 style="color:#fff;margin:0;font-size:22px;">SendToAmram</h1>
    </div>
    <div style="padding:24px 32px;">
      <p style="font-size:16px;color:#222;">שלום,</p>
      <p style="font-size:16px;color:#222;">לחיצה על הכפתור תכניס אותך לחשבון שלך:</p>
      <div style="text-align:center;margin:24px 0;">
        <a href="${link}" style="display:inline-block;padding:14px 32px;background:#c2410c;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold;font-size:16px;">כניסה לחשבון</a>
      </div>
      <p style="font-size:14px;color:#444;">הקישור תקף ל-15 דקות. אם לא ביקשת להיכנס, אפשר להתעלם מהמייל הזה.</p>
    </div>
  </div>
</body>
</html>`,
  });
  if (result.error) {
    lastSent.delete(email);
    throw new Error(result.error.message);
  }
}
