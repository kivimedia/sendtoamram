import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  type WASocket,
  type BaileysEventMap,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import * as path from "path";
import * as fs from "fs";
import * as QRCode from "qrcode";

const SESSIONS_DIR = process.env.SESSIONS_DIR ?? "./sessions";

interface SessionInfo {
  socket: WASocket | null;
  status: "idle" | "connecting" | "qr" | "connected" | "failed";
  qrDataUrl: string | null;
  connectedJid: string | null;
  lastError: string | null;
  retryCount: number;
}

const sessions = new Map<string, SessionInfo>();

function getSessionDir(businessId: string): string {
  return path.join(SESSIONS_DIR, businessId);
}

function getSession(businessId: string): SessionInfo {
  if (!sessions.has(businessId)) {
    sessions.set(businessId, {
      socket: null,
      status: "idle",
      qrDataUrl: null,
      connectedJid: null,
      lastError: null,
      retryCount: 0,
    });
  }
  return sessions.get(businessId)!;
}

export interface FileReaction {
  text: string;
  at: string;
}

interface SentFile {
  sentAt: string;
  reaction?: FileReaction;
}

// The files this sender sent, so it can tell that an expenses bot ticked one. Kept beside the
// saved link, because the tick can come after a restart.
const MAX_SENT_FILES = 500;

function sentFilesPath(businessId: string): string {
  return path.join(getSessionDir(businessId), "sent-files.json");
}

function readSentFiles(businessId: string): Record<string, SentFile> {
  try {
    const saved = JSON.parse(fs.readFileSync(sentFilesPath(businessId), "utf8"));
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

/** Never throws: the file is already sent, and an error here would look like a failed send. */
function writeSentFiles(businessId: string, files: Record<string, SentFile>): void {
  try {
    const newest = Object.entries(files).slice(-MAX_SENT_FILES);
    const target = sentFilesPath(businessId);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(Object.fromEntries(newest)));
    fs.renameSync(`${target}.tmp`, target);
  } catch (err) {
    console.error(`[${businessId}] Could not save the list of sent files:`, err);
  }
}

/** Reactions to files this sender sent. Any other message is ignored and never written down. */
function noteReactions(businessId: string, events: BaileysEventMap["messages.reaction"]): void {
  const files = readSentFiles(businessId);
  let changed = false;
  for (const { key, reaction } of events) {
    const file = key?.id ? files[key.id] : undefined;
    if (!file || reaction.key?.fromMe) continue;
    if (reaction.text) file.reaction = { text: reaction.text, at: new Date().toISOString() };
    else delete file.reaction;
    changed = true;
  }
  if (changed) writeSentFiles(businessId, files);
}

export function getFileReactions(businessId: string, messageIds: string[]): Record<string, FileReaction> {
  const files = readSentFiles(businessId);
  const found: Record<string, FileReaction> = {};
  for (const id of messageIds) {
    const reaction = files[id]?.reaction;
    if (reaction) found[id] = reaction;
  }
  return found;
}

export function getSessionStatus(businessId: string): {
  businessId: string;
  status: string;
  qrDataUrl: string | null;
  connectedJid: string | null;
  lastError: string | null;
} {
  const session = getSession(businessId);
  return {
    businessId,
    status: session.status,
    qrDataUrl: session.qrDataUrl,
    connectedJid: session.connectedJid,
    lastError: session.lastError,
  };
}

export async function startSession(
  businessId: string,
  onInboundMessage?: (businessId: string, fromPhone: string, text?: string, imageBase64?: string, mimeType?: string) => void,
  opts: { reconnect?: boolean } = {},
): Promise<SessionInfo> {
  const session = getSession(businessId);

  // Already connected or connecting. A reconnect after a drop is the one caller
  // that must get past this: the drop handler marks the session "connecting" so
  // the app shows the right state, and without the flag the retry would stop here
  // and the business would sit at "connecting" forever.
  if (!opts.reconnect && ["connected", "connecting", "qr"].includes(session.status)) {
    return session;
  }

  // Someone pressed Connect: start with a full set of retries. Codes nobody scanned use
  // them up, and the one restart WhatsApp asks for after a scan needs at least one.
  if (!opts.reconnect) session.retryCount = 0;

  session.status = "connecting";
  session.lastError = null;
  session.qrDataUrl = null;

  const sessionDir = getSessionDir(businessId);
  fs.mkdirSync(sessionDir, { recursive: true });

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();

    const socket = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: true,
      browser: ["SendToAmram", "Chrome", "1.0"],
      // This is the owner's own WhatsApp: showing as online here would stop the
      // notifications on their phone.
      markOnlineOnConnect: false,
    });

    session.socket = socket;

    socket.ev.on("creds.update", saveCreds);

    socket.ev.on("connection.update", async (update) => {
      // A socket that was replaced or disconnected on purpose has no say any more.
      if (session.socket !== socket || sessions.get(businessId) !== session) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        session.status = "qr";
        session.qrDataUrl = await QRCode.toDataURL(qr);
        console.log(`[${businessId}] QR code generated`);
      }

      if (connection === "close") {
        const reason = (lastDisconnect?.error as Boom)?.output?.statusCode;
        const shouldReconnect = reason !== DisconnectReason.loggedOut;

        if (shouldReconnect && session.retryCount < 5) {
          session.retryCount++;
          session.status = "connecting";
          session.socket = null;
          console.log(`[${businessId}] Reconnecting (attempt ${session.retryCount}, reason ${reason ?? "unknown"})...`);
          setTimeout(() => startSession(businessId, onInboundMessage, { reconnect: true }), 3000);
        } else {
          session.status = "failed";
          session.lastError = `Connection closed: ${reason ?? "unknown"}`;
          session.socket = null;
          if (reason === DisconnectReason.loggedOut) {
            // Clean up session files
            fs.rmSync(sessionDir, { recursive: true, force: true });
          }
          console.log(`[${businessId}] Session ended: ${session.lastError}`);
        }
      }

      if (connection === "open") {
        session.status = "connected";
        session.connectedJid = socket.user?.id ?? null;
        session.retryCount = 0;
        session.qrDataUrl = null;
        console.log(`[${businessId}] Connected as ${session.connectedJid}`);
      }
    });

    // Only reactions, and of those only the ones on files we sent: an expenses bot ticks what it took.
    socket.ev.on("messages.reaction", (events) => noteReactions(businessId, events));

    // Handle inbound messages. Off unless asked for: this is the owner's own WhatsApp, so
    // these are their customers' private messages and nothing here needs them.
    if (onInboundMessage) socket.ev.on("messages.upsert", async (m) => {

      for (const msg of m.messages) {
        if (msg.key.fromMe) continue;
        const fromPhone = msg.key.remoteJid?.replace(/@.*$/, "") ?? "";
        if (!fromPhone) continue;

        // Text message
        const text = msg.message?.conversation ??
          msg.message?.extendedTextMessage?.text;

        if (text) {
          onInboundMessage(businessId, fromPhone, text);
          continue;
        }

        // Image message
        const imageMessage = msg.message?.imageMessage;
        if (imageMessage) {
          try {
            const stream = await (socket as any).downloadMediaMessage(msg);
            const chunks: Buffer[] = [];
            for await (const chunk of stream) {
              chunks.push(chunk);
            }
            const imageBuffer = Buffer.concat(chunks);
            const base64 = imageBuffer.toString("base64");
            const mimeType = imageMessage.mimetype ?? "image/jpeg";
            onInboundMessage(businessId, fromPhone, undefined, base64, mimeType);
          } catch (err) {
            console.error(`[${businessId}] Failed to download media:`, err);
          }
        }
      }
    });

    return session;
  } catch (error: any) {
    session.status = "failed";
    session.lastError = error.message;
    console.error(`[${businessId}] Failed to start session:`, error);
    return session;
  }
}

/**
 * Sessions live in memory, so a restart of the sender forgets every linked
 * business until someone presses Connect in the app again, and a monthly report
 * sent in between skips WhatsApp. On start, reconnect every business whose folder
 * holds saved credentials (it scanned the code before). A folder without them
 * never finished linking and is left alone, so no new code is shown to anyone.
 */
export async function restoreSavedSessions(
  onInboundMessage?: (businessId: string, fromPhone: string, text?: string, imageBase64?: string, mimeType?: string) => void,
): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const restored: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!fs.existsSync(path.join(SESSIONS_DIR, entry.name, "creds.json"))) continue;
    restored.push(entry.name);
    await startSession(entry.name, onInboundMessage);
    console.log(`[${entry.name}] Restoring saved session`);
  }
  return restored;
}

export async function sendMessage(
  businessId: string,
  to: string,
  text: string,
): Promise<{ ok: boolean; messageId?: string }> {
  const session = getSession(businessId);
  if (session.status !== "connected" || !session.socket) {
    throw new Error("Session is not connected");
  }

  // Ensure phone number is in WhatsApp JID format
  const jid = to.includes("@") ? to : `${to.replace(/^\+/, "")}@s.whatsapp.net`;

  const result = await session.socket.sendMessage(jid, { text });
  return { ok: true, messageId: result?.key?.id ?? undefined };
}

/**
 * Send a file (the monthly report PDF) as a WhatsApp document.
 * Used when the accountant, or the expenses bot the owner feeds, takes files on WhatsApp.
 */
export async function sendDocument(
  businessId: string,
  to: string,
  base64: string,
  fileName: string,
  mimetype: string,
  caption?: string,
): Promise<{ ok: boolean; messageId?: string }> {
  const session = getSession(businessId);
  if (session.status !== "connected" || !session.socket) {
    throw new Error("Session is not connected");
  }

  const jid = to.includes("@") ? to : `${to.replace(/^\+/, "")}@s.whatsapp.net`;
  const document = Buffer.from(base64, "base64");
  if (document.length === 0) {
    throw new Error("Empty document");
  }

  const result = await session.socket.sendMessage(jid, {
    document,
    fileName,
    mimetype,
    ...(caption ? { caption } : {}),
  });
  if (result?.key?.id) {
    writeSentFiles(businessId, { ...readSentFiles(businessId), [result.key.id]: { sentAt: new Date().toISOString() } });
  }
  return { ok: true, messageId: result?.key?.id ?? undefined };
}

export async function disconnectSession(businessId: string): Promise<void> {
  const session = getSession(businessId);
  const socket = session.socket;
  session.socket = null;
  session.status = "idle";
  session.qrDataUrl = null;
  session.connectedJid = null;
  sessions.delete(businessId);
  socket?.end(undefined);
}

export function listActiveSessions(): Array<{
  businessId: string;
  status: string;
  connectedJid: string | null;
}> {
  return Array.from(sessions.entries()).map(([businessId, session]) => ({
    businessId,
    status: session.status,
    connectedJid: session.connectedJid,
  }));
}
