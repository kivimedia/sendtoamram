// @vitest-environment node
// SUMIT's bot puts a green tick on a file it took. The sender may see that tick and nothing else:
// the linked WhatsApp is the owner's own, full of their customers' private messages.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

type Handler = (payload: unknown) => unknown;
const sockets: Array<{ handlers: Record<string, Handler[]>; emit: (ev: string, p: unknown) => Promise<void> }> = [];
let sentCount = 0;

vi.mock("@whiskeysockets/baileys", () => ({
  DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  useMultiFileAuthState: async () => ({ state: {}, saveCreds: () => undefined }),
  fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
  makeWASocket: () => {
    const handlers: Record<string, Handler[]> = {};
    const sock = {
      handlers,
      user: { id: "15550000000:1@s.whatsapp.net" },
      ev: { on: (ev: string, fn: Handler) => { (handlers[ev] ??= []).push(fn); } },
      emit: async (ev: string, p: unknown) => { for (const fn of handlers[ev] ?? []) await fn(p); },
      sendMessage: async () => ({ key: { id: `OUT-${++sentCount}` } }),
      end: () => undefined,
    };
    sockets.push(sock);
    return sock;
  },
}));
vi.mock("qrcode", () => ({ toDataURL: async () => "data:image/png;base64,AAAA" }));

let dir = "";
const reaction = (id: string, text: string, fromMe = false) => [
  { key: { id, fromMe: true, remoteJid: "999@lid" }, reaction: { text, key: { id: "IN-1", fromMe, remoteJid: "999@lid" } } },
];

async function linked(businessId: string) {
  const s = await import("../../whatsapp-bridge/sessions");
  await s.startSession(businessId);
  await sockets[sockets.length - 1].emit("connection.update", { connection: "open" });
  return s;
}

beforeEach(() => {
  vi.resetModules();
  sockets.length = 0;
  sentCount = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "amram-ticks-"));
  process.env.SESSIONS_DIR = dir;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("ticks on files we sent", () => {
  it("remembers the tick on our own file, across a restart of the sender", async () => {
    const s = await linked("biz-a");
    const { messageId } = await s.sendDocument("biz-a", "972553055098", "JVBERg==", "a.pdf", "application/pdf");
    expect(s.getFileReactions("biz-a", [messageId!])).toEqual({});
    await sockets[0].emit("messages.reaction", reaction(messageId!, "✅"));
    expect(s.getFileReactions("biz-a", [messageId!])[messageId!].text).toBe("✅");

    vi.resetModules();
    const restarted = await import("../../whatsapp-bridge/sessions");
    expect(restarted.getFileReactions("biz-a", [messageId!])[messageId!].text).toBe("✅");
  });

  it("a file sent before a restart still gets its tick after it", async () => {
    const s = await linked("biz-a");
    const { messageId } = await s.sendDocument("biz-a", "972553055098", "JVBERg==", "a.pdf", "application/pdf");
    vi.resetModules();
    const again = await linked("biz-a");
    await sockets[1].emit("messages.reaction", reaction(messageId!, "✅"));
    expect(again.getFileReactions("biz-a", [messageId!])[messageId!].text).toBe("✅");
  });

  it("keeps nothing about any other message, and never listens to messages", async () => {
    const s = await linked("biz-a");
    await s.sendDocument("biz-a", "972553055098", "JVBERg==", "a.pdf", "application/pdf");
    await sockets[0].emit("messages.reaction", reaction("A-CUSTOMER-CHAT", "❤️"));
    expect(s.getFileReactions("biz-a", ["A-CUSTOMER-CHAT"])).toEqual({});
    const onDisk = fs.readdirSync(path.join(dir, "biz-a")).map((f) => fs.readFileSync(path.join(dir, "biz-a", f), "utf8")).join("");
    expect(onDisk).not.toContain("A-CUSTOMER-CHAT");
    expect(onDisk).not.toContain("❤️");
    expect(sockets[0].handlers["messages.upsert"]).toBeUndefined();
  });

  it("the owner's own reaction is not the bot's, and a tick taken back is forgotten", async () => {
    const s = await linked("biz-a");
    const { messageId } = await s.sendDocument("biz-a", "972553055098", "JVBERg==", "a.pdf", "application/pdf");
    await sockets[0].emit("messages.reaction", reaction(messageId!, "👍", true));
    expect(s.getFileReactions("biz-a", [messageId!])).toEqual({});
    await sockets[0].emit("messages.reaction", reaction(messageId!, "✅"));
    await sockets[0].emit("messages.reaction", reaction(messageId!, ""));
    expect(s.getFileReactions("biz-a", [messageId!])).toEqual({});
  });

  it("a list of sent files that cannot be read or written never stops a send", async () => {
    const s = await linked("biz-a");
    fs.writeFileSync(path.join(dir, "biz-a", "sent-files.json"), "{broken");
    expect((await s.sendDocument("biz-a", "972553055098", "JVBERg==", "a.pdf", "application/pdf")).ok).toBe(true);
    fs.rmSync(path.join(dir, "biz-a", "sent-files.json"), { force: true });
    fs.mkdirSync(path.join(dir, "biz-a", "sent-files.json", "in-the-way"), { recursive: true });
    expect((await s.sendDocument("biz-a", "972553055098", "JVBERg==", "b.pdf", "application/pdf")).ok).toBe(true);
  });
});
