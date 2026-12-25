// Which account to show. It is a choice, not a key: the server opens an account only for the
// signed-in owner (server/services/owner-auth.ts).
const ACTIVE_BUSINESS_ID_KEY = "sendtoamram.activeBusinessId";
const RETURN_PATH_KEY = "sendtoamram.afterSignIn";
const RETURN_PATHS = ["/dashboard", "/settings", "/onboarding"];

export function rememberReturnPath(path: string): void {
  if (RETURN_PATHS.includes(path)) window.sessionStorage.setItem(RETURN_PATH_KEY, path);
}

export function takeReturnPath(): string {
  const path = window.sessionStorage.getItem(RETURN_PATH_KEY) ?? "";
  window.sessionStorage.removeItem(RETURN_PATH_KEY);
  return RETURN_PATHS.includes(path) ? path : "/dashboard";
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
