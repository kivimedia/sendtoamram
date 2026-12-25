import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Building2, Loader2, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  OwnedBusiness,
  getGoogleSignInUrl,
  getOwnerSession,
  sendSignInLink,
  verifySignInLink,
} from "@/lib/owner-api";
import { clearActiveBusinessId, getActiveBusinessId, setActiveBusinessId, takeReturnPath } from "@/lib/session";

const errorText: Record<string, string> = {
  no_account: "לא מצאנו חשבון עם הכתובת הזו. אפשר לנסות כתובת אחרת, או לפתוח חשבון חדש.",
  cancelled: "הכניסה עם Google בוטלה. אפשר לנסות שוב.",
  expired: "הכניסה לא הושלמה. אפשר לנסות שוב מהדפדפן הזה.",
  failed: "הכניסה עם Google לא הצליחה. אפשר לנסות שוב, או לקבל קישור למייל.",
};

const SignInPage = () => {
  const navigate = useNavigate();
  const [link] = useState(() => new URLSearchParams(window.location.search));
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState("");
  const [error, setError] = useState(errorText[link.get("error") ?? ""] ?? "");
  const [busy, setBusy] = useState<"" | "checking" | "google" | "email">("checking");
  const [choices, setChoices] = useState<OwnedBusiness[]>([]);

  const enter = (businessId: string) => {
    setActiveBusinessId(businessId);
    navigate(takeReturnPath(), { replace: true });
  };

  useEffect(() => {
    const token = link.get("token");
    // The link in the email signs in whoever holds it, so it does not stay in the address bar.
    if (window.location.search) window.history.replaceState(null, "", "/signin");
    (token ? verifySignInLink(token) : getOwnerSession())
      .then(({ businesses }) => {
        const saved = businesses.find((b) => b.id === getActiveBusinessId());
        if (saved) enter(saved.id);
        else if (businesses.length === 1) enter(businesses[0].id);
        else setChoices(businesses);
      })
      .catch((err) => {
        if (token) setError(err instanceof Error ? err.message : "הכניסה לא הצליחה.");
      })
      .finally(() => setBusy(""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const withGoogle = async () => {
    setBusy("google");
    setError("");
    try {
      window.location.href = (await getGoogleSignInUrl()).authUrl;
    } catch {
      setError(errorText.failed);
      setBusy("");
    }
  };

  const withEmail = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy("email");
    setError("");
    try {
      await sendSignInLink(email.trim());
      setSentTo(email.trim());
    } catch {
      setError("לא הצלחנו לשלוח את הקישור. בדקו את הכתובת ונסו שוב.");
    } finally {
      setBusy("");
    }
  };

  const startNew = () => {
    clearActiveBusinessId();
    navigate("/onboarding");
  };

  return (
    <main className="min-h-screen bg-background flex items-center justify-center p-4" dir="rtl">
      <div className="w-full max-w-md bg-card rounded-2xl shadow-elevated border border-border p-6 sm:p-8">
        <h1 className="font-display text-3xl font-bold text-foreground mb-2">כניסה לחשבון</h1>

        {busy === "checking" ? (
          <p className="flex items-center gap-2 text-foreground" role="status">
            <Loader2 className="w-5 h-5 animate-spin" /> בודקים אם כבר התחברת...
          </p>
        ) : choices.length > 0 ? (
          <div className="space-y-3">
            <p className="text-foreground mb-4">לאיזה עסק להיכנס?</p>
            {choices.map((business) => (
              <Button key={business.id} variant="outline" className="w-full h-12 justify-start text-base text-foreground" onClick={() => enter(business.id)}>
                <Building2 className="w-4 h-4" /> <span className="truncate block">{business.name}</span>
              </Button>
            ))}
          </div>
        ) : (
          <>
            <p className="text-foreground mb-6">
              כדי לשמור על החשבוניות שלך, צריך להתחבר. השתמשו במייל שחיברתם ראשון, או במייל שרשום בהגדרות החשבון.
            </p>
            {error && (
              <p className="text-foreground border border-destructive rounded-xl p-3 mb-4" role="alert">{error}</p>
            )}
            <Button className="w-full h-12 text-base font-bold bg-foreground text-background hover:bg-foreground/90" onClick={withGoogle} disabled={busy !== ""}>
              {busy === "google" ? "עוברים ל-Google..." : "כניסה עם Google"}
            </Button>
            <p className="text-center text-foreground my-4">או</p>
            {sentTo ? (
              <div className="rounded-xl border border-border p-4" role="status">
                <p className="text-foreground">
                  אם יש חשבון עם הכתובת <strong dir="ltr" className="break-all">{sentTo}</strong>, שלחנו אליה קישור כניסה. הוא תקף ל-15 דקות.
                </p>
                <Button variant="outline" className="w-full h-12 mt-3 text-base text-foreground" onClick={() => setSentTo("")}>
                  כתובת אחרת
                </Button>
              </div>
            ) : (
              <form onSubmit={withEmail} className="space-y-3">
                <label htmlFor="signin-email" className="block text-foreground font-medium">המייל שלך</label>
                <Input
                  id="signin-email"
                  type="email"
                  autoComplete="email"
                  required
                  dir="ltr"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="h-12 text-base text-foreground"
                />
                <Button type="submit" variant="outline" className="w-full h-12 text-base text-foreground" disabled={busy !== ""}>
                  <Mail className="w-4 h-4" /> {busy === "email" ? "שולחים..." : "שלחו לי קישור כניסה"}
                </Button>
              </form>
            )}
            <div className="mt-6 pt-4 border-t border-border text-center">
              <Button variant="ghost" className="h-12 text-base text-foreground" onClick={startNew}>אין לי חשבון, רוצה לפתוח חדש</Button>
            </div>
          </>
        )}
      </div>
    </main>
  );
};

export default SignInPage;
