// Which account to show. It is a choice, not a key: the server opens an account only for the
// signed-in owner (server/services/owner-auth.ts).
const ACTIVE_BUSINESS_ID_KEY = "sendtoamram.activeBusinessId";
const RETURN_PATH_KEY = "sendtoamram.afterSignIn";
const RETURN_PATHS = ["/dashboard", "/settings", "/onboarding"];

// Longer than the sign-in link in the mail lives, short enough not to steer a later visit.
const RETURN_PATH_MS = 30 * 60 * 1000;

/** The page and its tab, and nothing else that stood in the address. */
function cleanReturnPath(address: string): string | null {
  const [path, query] = address.split("?");
  if (!RETURN_PATHS.includes(path)) return null;
  const tab = new URLSearchParams(query).get("tab");
  return tab && /^[a-z]+$/.test(tab) ? `${path}?tab=${tab}` : path;
}

// Kept for the whole browser, not one tab: the sign-in link in the mail opens in a new one.
export function rememberReturnPath(address: string): void {
  const path = cleanReturnPath(address);
  if (path) window.localStorage.setItem(RETURN_PATH_KEY, JSON.stringify({ path, at: Date.now() }));
}

export function takeReturnPath(): string {
  const saved = window.localStorage.getItem(RETURN_PATH_KEY);
  window.localStorage.removeItem(RETURN_PATH_KEY);
  try {
    const { path, at } = JSON.parse(saved ?? "{}");
    if (Date.now() - at < RETURN_PATH_MS) return cleanReturnPath(String(path)) ?? "/dashboard";
  } catch {
    // Not ours; the dashboard is always right.
  }
  return "/dashboard";
}

export function getActiveBusinessId(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  return window.localStorage.getItem(ACTIVE_BUSINESS_ID_KEY);
}

export function setActiveBusinessId(businessId: string): void {
  if (typeof window === "undefined") {
    return;
  }
  window.localStorage.setItem(ACTIVE_BUSINESS_ID_KEY, businessId);
}

export function clearActiveBusinessId(): void {
  if (typeof window === "undefined") {
    return;
  }
  window.localStorage.removeItem(ACTIVE_BUSINESS_ID_KEY);
}
