// @vitest-environment node
import { ownerCookie } from "./stubs/owner-cookie";
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";

// 24-Dec-2026: the Google callback sent the visitor back with "success" without waiting for
// the new sign-in to be saved. On Vercel the function can be frozen as soon as it answers,
// so the save could be lost, and a save that failed still looked like a success.

const BIZ = "11111111-1111-4111-8111-111111111111";
const store = vi.hoisted(() => ({
  upsertOAuthInbox: vi.fn(),
  getOnboardingState: vi.fn(),
}));
vi.mock("../../server/store", async (orig) => ({ ...(await orig<any>()), store }));
vi.mock("../../server/services/oauth", async (orig) => ({
  ...(await orig<any>()),
  isOAuthConfigured: () => true,
  buildOAuthStartUrl: () => "https://accounts.example/start",
  parseOAuthState: () => ({ provider: "gmail", businessId: BIZ, issuedAt: Date.now() }),
  exchangeOAuthCode: async () => ({ accessToken: "a", refreshToken: "r", tokenType: "Bearer", scope: "s", expiresAt: null }),
  fetchOAuthProfile: async () => ({ email: "owner@example.com", externalAccountId: "1" }),
}));

let app: FastifyInstance;
beforeAll(async () => {
  const { createServer } = await import("../../server/app");
  app = await createServer();
  await app.ready();
}, 120_000);
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.resetAllMocks();
});

const callback = async () => {
  const res = await app.inject({ method: "GET", url: "/api/oauth/gmail/callback?code=c&state=s", headers: await ownerCookie(BIZ) });
  return new URL(String(res.headers.location)).searchParams;
};

describe("Google callback", () => {
  it("answers only after the sign-in is saved", async () => {
    let saved = false;
    store.upsertOAuthInbox.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 150));
      saved = true;
    });
    const q = await callback();
    expect(saved).toBe(true);
    expect(q.get("oauth")).toBe("success");
    expect(q.get("businessId")).toBe(BIZ);
  });

  it("says error, not success, when the save fails", async () => {
    // Handled on its own as well, so the old code fails this test instead of crashing the run.
    const failed = Promise.reject(new Error("database is down"));
    failed.catch(() => undefined);
    store.upsertOAuthInbox.mockReturnValue(failed);
    const q = await callback();
    expect(q.get("oauth")).toBe("error");
    expect(q.get("message")).toBe("database is down");
  });

  it("does not start a sign-in for a business that does not exist", async () => {
    const missing = Promise.reject(new Error("Business not found"));
    missing.catch(() => undefined);
    store.getOnboardingState.mockReturnValue(missing);
    const res = await app.inject({ method: "GET", url: `/api/oauth/gmail/start?businessId=${BIZ}`, headers: await ownerCookie(BIZ) });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });
});
