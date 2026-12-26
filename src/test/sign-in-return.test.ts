import { beforeEach, describe, expect, it, vi } from "vitest";
import { rememberReturnPath, takeReturnPath } from "@/lib/session";

// A link to a settings tab, opened signed out, has to end on that tab after signing in.
describe("where a visitor lands after signing in", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.useRealTimers();
  });

  it("is the tab the link named, without the account's id, and only once", () => {
    rememberReturnPath("/settings?businessId=11111111-1111-4111-8111-111111111111&tab=inboxes");
    expect(takeReturnPath()).toBe("/settings?tab=inboxes");
    expect(takeReturnPath()).toBe("/dashboard");
  });

  it("holds in a new browser tab, where the sign-in link from the mail opens", () => {
    rememberReturnPath("/settings?tab=inboxes");
    window.sessionStorage.clear();
    expect(takeReturnPath()).toBe("/settings?tab=inboxes");
  });

  it("is never another site, an unknown page or a stale one", () => {
    for (const address of ["//evil.example/settings", "/admin", "https://evil.example?tab=inboxes"]) {
      rememberReturnPath(address);
      expect(takeReturnPath()).toBe("/dashboard");
    }
    window.localStorage.setItem("sendtoamram.afterSignIn", JSON.stringify({ path: "//evil.example", at: Date.now() }));
    expect(takeReturnPath()).toBe("/dashboard");
    rememberReturnPath("/settings?tab=<script>");
    expect(takeReturnPath()).toBe("/settings");
    vi.useFakeTimers({ now: Date.now() - 31 * 60_000 });
    rememberReturnPath("/settings?tab=inboxes");
    vi.useRealTimers();
    expect(takeReturnPath()).toBe("/dashboard");
  });
});
