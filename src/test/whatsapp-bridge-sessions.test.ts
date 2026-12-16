// The WhatsApp sender keeps one linked WhatsApp per business. Two things must hold
// or a monthly report silently skips WhatsApp:
//  1. After WhatsApp drops the link (it always does once, right after the code is
//     scanned, asking for a restart), the sender really reconnects.
//  2. After the sender itself restarts, a business that already scanned the code
//     is connected again without anyone pressing Connect in the app.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

type Handler = (update: Record<string, unknown>) => unknown;

const sockets: Array<{ handlers: Record<string, Handler[]>; emit: (ev: string, u: Record<string, unknown>) => Promise<void> }> = [];

const socketOptions: Array<Record<string, unknown>> = [];

vi.mock("@whiskeysockets/baileys", () => ({
  DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  useMultiFileAuthState: async () => ({ state: {}, saveCreds: () => undefined }),
  fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
  makeWASocket: (options: Record<string, unknown>) => {
    socketOptions.push(options);
    const handlers: Record<string, Handler[]> = {};
    const sock = {
      handlers,
      user: { id: "15550000000:1@s.whatsapp.net" },
      ev: {
        on: (ev: string, fn: Handler) => {
          (handlers[ev] ??= []).push(fn);
        },
      },
      emit: async (ev: string, u: Record<string, unknown>) => {
        for (const fn of handlers[ev] ?? []) await fn(u);
      },
      end: () => undefined,
      logout: async () => undefined,
    };
    sockets.push(sock);
    return sock;
  },
}));

vi.mock("qrcode", () => ({ toDataURL: async () => "data:image/png;base64,AAAA" }));

let dir = "";

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  sockets.length = 0;
  socketOptions.length = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "amram-wa-test-"));
  process.env.SESSIONS_DIR = dir;
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("WhatsApp sender sessions", () => {
  it("reconnects after WhatsApp asks for a restart right after the code is scanned", async () => {
    const s = await import("../../whatsapp-bridge/sessions");
    await s.startSession("biz-a");
    expect(sockets.length).toBe(1);

    await sockets[0].emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
    await vi.advanceTimersByTimeAsync(3500);

    expect(sockets.length).toBe(2);
    await sockets[1].emit("connection.update", { connection: "open" });
    expect(s.getSessionStatus("biz-a").status).toBe("connected");
  });

  it("reconnects a business that already linked, when the sender starts again", async () => {
    fs.mkdirSync(path.join(dir, "biz-linked"), { recursive: true });
    fs.writeFileSync(path.join(dir, "biz-linked", "creds.json"), "{}");
    fs.mkdirSync(path.join(dir, "biz-never-scanned"), { recursive: true });

    const s = await import("../../whatsapp-bridge/sessions");
    const restored = await s.restoreSavedSessions();

    expect(restored).toEqual(["biz-linked"]);
    expect(sockets.length).toBe(1);
    await sockets[0].emit("connection.update", { connection: "open" });
    expect(s.getSessionStatus("biz-linked").status).toBe("connected");
    expect(s.getSessionStatus("biz-never-scanned").status).toBe("idle");
  });

  it("restoring with no saved sessions folder starts nothing", async () => {
    process.env.SESSIONS_DIR = path.join(dir, "missing");
    const s = await import("../../whatsapp-bridge/sessions");
    expect(await s.restoreSavedSessions()).toEqual([]);
    expect(sockets.length).toBe(0);
  });

  it("pressing Connect again after the retries ran out gets a full set of retries", async () => {
    const s = await import("../../whatsapp-bridge/sessions");
    await s.startSession("biz-b");
    for (let i = 0; i < 6; i++) {
      await sockets[sockets.length - 1].emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 408 } } },
      });
      await vi.advanceTimersByTimeAsync(3500);
    }
    expect(s.getSessionStatus("biz-b").status).toBe("failed");

    await s.startSession("biz-b");
    const before = sockets.length;
    await sockets[before - 1].emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
    await vi.advanceTimersByTimeAsync(3500);
    expect(sockets.length).toBe(before + 1);
  });

  it("a disconnected business stays disconnected", async () => {
    const s = await import("../../whatsapp-bridge/sessions");
    await s.startSession("biz-c");
    await s.disconnectSession("biz-c");
    await sockets[0].emit("connection.update", { connection: "close" });
    await vi.advanceTimersByTimeAsync(3500);
    expect(sockets.length).toBe(1);
  });

  it("does not mark the owner online, which would silence their phone, and reads no messages", async () => {
    const s = await import("../../whatsapp-bridge/sessions");
    await s.startSession("biz-d");
    expect(socketOptions[0].markOnlineOnConnect).toBe(false);
    expect(sockets[0].handlers["messages.upsert"]).toBeUndefined();
  });
});
