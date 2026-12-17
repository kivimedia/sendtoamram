import { FastifyInstance } from "fastify";
import {
  startSession,
  getSessionStatus,
  getFileReactions,
  sendMessage,
  sendDocument,
  disconnectSession,
  listActiveSessions,
  restoreSavedSessions,
} from "./sessions";

interface BridgeConfig {
  webhookUrl: string;
  bridgeSecret: string;
}

export function registerBridgeRoutes(app: FastifyInstance, config: BridgeConfig): void {
  // Reading the linked WhatsApp's incoming messages is off unless FORWARD_INBOUND=1: the
  // linked number is the owner's own, so it would pass on every customer's message.
  const onInboundMessage = process.env.FORWARD_INBOUND === "1" ? forwardInbound : undefined;

  // Callback for inbound messages → forward to Vercel webhook
  function forwardInbound(
    businessId: string,
    fromPhone: string,
    text?: string,
    imageBase64?: string,
    mimeType?: string,
  ): void {
    if (!config.webhookUrl) {
      console.log(`[bridge] No webhook URL configured, skipping inbound from ${fromPhone}`);
      return;
    }

    const body: Record<string, any> = { businessId, fromPhone };
    if (text) body.text = text;
    if (imageBase64) {
      body.imageBase64 = imageBase64;
      body.mimeType = mimeType;
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (config.bridgeSecret) {
      headers["X-Bridge-Secret"] = config.bridgeSecret;
    }

    fetch(config.webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }).catch((err) => {
      console.error(`[bridge] Failed to forward inbound to webhook:`, err);
    });
  }

  // Start/connect a session
  app.post<{ Params: { businessId: string } }>(
    "/sessions/:businessId/connect",
    async (request) => {
      const { businessId } = request.params;
      await startSession(businessId, onInboundMessage);
      return getSessionStatus(businessId);
    },
  );

  // Get session status
  app.get<{ Params: { businessId: string } }>(
    "/sessions/:businessId/status",
    async (request) => {
      const { businessId } = request.params;
      return getSessionStatus(businessId);
    },
  );

  // Send a text message
  app.post<{ Params: { businessId: string }; Body: { to: string; text: string } }>(
    "/sessions/:businessId/send",
    async (request) => {
      const { businessId } = request.params;
      const { to, text } = request.body;
      return sendMessage(businessId, to, text);
    },
  );

  // Send a document (base64 in the body; a monthly report PDF is well under 20 MB)
  app.post<{
    Params: { businessId: string };
    Body: { to: string; base64: string; fileName: string; mimetype?: string; caption?: string };
  }>(
    "/sessions/:businessId/send-document",
    { bodyLimit: 20 * 1024 * 1024 },
    async (request) => {
      const { businessId } = request.params;
      const { to, base64, fileName, mimetype, caption } = request.body;
      return sendDocument(
        businessId,
        to,
        base64,
        fileName,
        mimetype || "application/pdf",
        caption,
      );
    },
  );

  // Reactions (an expenses bot's tick) to files sent from here, by message id
  app.post<{ Params: { businessId: string }; Body: { messageIds: string[] } }>(
    "/sessions/:businessId/file-reactions",
    async (request) => {
      const { businessId } = request.params;
      const { messageIds } = request.body;
      return { reactions: getFileReactions(businessId, messageIds) };
    },
  );

  // Disconnect/destroy session
  app.delete<{ Params: { businessId: string } }>(
    "/sessions/:businessId",
    async (request) => {
      const { businessId } = request.params;
      await disconnectSession(businessId);
      return { ok: true };
    },
  );

  // List all active sessions
  app.get("/sessions", async () => {
    return { sessions: listActiveSessions() };
  });

  // Reconnect every business that linked before this start, so a restart of the
  // sender never quietly drops a linked WhatsApp until someone presses Connect.
  restoreSavedSessions(onInboundMessage)
    .then((ids) => console.log(`[bridge] Restored ${ids.length} saved session(s)`))
    .catch((err) => console.error(`[bridge] Restoring saved sessions failed:`, err));
}
