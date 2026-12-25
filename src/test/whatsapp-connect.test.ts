// @vitest-environment node
import { ownerCookie } from "./stubs/owner-cookie";
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";

// 16-Dec-2026: a client pressed Connect WhatsApp and got "Internal server error". The site
// called the sender with "Content-Type: application/json" and no body, which the sender
// refuses (400). Also pinned here: the link is saved so the page can show it, and a message
// from anyone but the owner never gets an answer (the linked number is the owner's own
// WhatsApp, so every customer who writes to them reaches this webhook).

const BIZ = "11111111-1111-4111-8111-111111111111";
const store = vi.hoisted(() => ({
  connectWhatsApp: vi.fn(async () => ({ provider: "baileys", status: "pending" })),
  getOnboardingState: vi.fn(async () => ({ whatsapp: null as any })),
}));
const chat = vi.hoisted(() => ({
  handleWhatsAppInbound: vi.fn(async () => undefined),
  handleWhatsAppMediaInbound: vi.fn(async () => undefined),
}));
vi.mock("../../server/store", async (orig) => ({ ...(await orig<any>()), store }));
vi.mock("../../server/services/whatsapp-chat", () => chat);

let app: FastifyInstance;
const calls: Array<{ url: string; init: RequestInit }> = [];
let live = { businessId: BIZ, status: "connecting", qrDataUrl: null, connectedJid: null, lastError: null } as any;

beforeAll(async () => {
  process.env.WHATSAPP_BRIDGE_URL = "http://bridge.test";
  process.env.WHATSAPP_BRIDGE_SECRET = "test-secret-not-real";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const type = new Headers(init.headers).get("content-type");
    // What the real sender (Fastify defaults) answers.
    if (type?.includes("json") && !init.body) {
      return new Response('{"code":"FST_ERR_CTP_EMPTY_JSON_BODY"}', { status: 400 });
    }
    return new Response(JSON.stringify(live), { status: 200 });
  });
  const { createServer } = await import("../../server/app");
  app = await createServer();
  await app.ready();
}, 120_000);

afterAll(async () => {
  await app.close();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  calls.length = 0;
  vi.clearAllMocks();
});

const inbound = (fromPhone: string) =>
  app.inject({
    method: "POST",
    url: "/api/whatsapp/webhook/inbound",
    headers: { "x-bridge-secret": "test-secret-not-real" },
    payload: { businessId: BIZ, fromPhone, text: "היי, כמה עולה מופע?" },
  });

describe("Connect WhatsApp", () => {
  it("reaches the sender and saves the link", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/whatsapp/connect",
      headers: await ownerCookie(BIZ),
      payload: { businessId: BIZ, phoneE164: "+972500000000", customerName: "Owner" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().session.status).toBe("connecting");
    expect(new Headers(calls[0].init.headers).get("x-bridge-secret")).toBe("test-secret-not-real");
    expect(store.connectWhatsApp).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, provider: "BAILEYS", phoneE164: "+972500000000" }),
    );
  });

  it("disconnect reaches the sender too", async () => {
    const res = await app.inject({ method: "DELETE", url: `/api/whatsapp/session/${BIZ}`, headers: await ownerCookie(BIZ) });
    expect(res.statusCode).toBe(200);
  });
});

describe("messages that reach a linked WhatsApp", () => {
  it("never answers a customer", async () => {
    store.getOnboardingState.mockResolvedValue({ whatsapp: { customerPhoneE164: "+972500000000" } });
    const res = await inbound("972541111111");
    expect(res.statusCode).toBe(200);
    expect(chat.handleWhatsAppInbound).not.toHaveBeenCalled();
  });

  it("never answers anyone when no owner number is saved", async () => {
    store.getOnboardingState.mockResolvedValue({ whatsapp: null });
    await inbound("972541111111");
    expect(chat.handleWhatsAppInbound).not.toHaveBeenCalled();
  });

  it("answers the owner's own number", async () => {
    store.getOnboardingState.mockResolvedValue({ whatsapp: { customerPhoneE164: "+972500000000" } });
    await inbound("972500000000");
    expect(chat.handleWhatsAppInbound).toHaveBeenCalledTimes(1);
  });
});
