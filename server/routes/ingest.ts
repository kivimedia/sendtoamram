import { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../config";
import {
  contentDisposition,
  getDocumentFile,
  ingestAdDocument,
  ingestSchema,
} from "../services/ad-invoices";

const mailBillsSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("setup"),
    since: z.string().datetime({ offset: true }),
    taxNumber: z.string().regex(/^\d{8,9}$/).optional(),
    suppliers: z.array(z.object({
      sender: z.string().min(3).max(200), label: z.string().min(1).max(120), bodyIsReceipt: z.boolean().optional(),
    })).max(50),
  }),
  z.object({ action: z.literal("send-on"), since: z.string().datetime({ offset: true }) }),
  z.object({ action: z.literal("send-off") }),
]);

const businessParamsSchema = z.object({ businessId: z.string().uuid() });
const documentParamsSchema = z.object({ businessId: z.string().min(1), documentId: z.string().uuid() });

export async function registerIngestRoutes(app: FastifyInstance): Promise<void> {
  // Machine route for the ad invoice collector. Refuses everything unless CRON_SECRET is set
  // AND sent (the cron routes stay open when it is unset; this one writes, so it fails closed).
  app.post("/ingest/:businessId/documents", { bodyLimit: 6 * 1024 * 1024 }, async (request, reply) => {
    if (!env.CRON_SECRET || request.headers.authorization !== `Bearer ${env.CRON_SECRET}`) {
      reply.code(401);
      return { error: "Unauthorized" };
    }
    const { businessId } = businessParamsSchema.parse(request.params);
    const input = ingestSchema.parse(request.body);
    const result = await ingestAdDocument(businessId, input);
    reply.code(result.created ? 201 : 200);
    return { ok: true, ...result };
  });

  // Mailed bills for an expenses bot: GET lists what would go, sending nothing; POST sets up the
  // supplier list, and switches the sending on once that list was read by a person.
  app.route({
    method: ["GET", "POST"],
    url: "/ingest/:businessId/mail-bills",
    handler: async (request, reply) => {
      if (!env.CRON_SECRET || request.headers.authorization !== `Bearer ${env.CRON_SECRET}`) {
        reply.code(401);
        return { error: "Unauthorized" };
      }
      const { businessId } = businessParamsSchema.parse(request.params);
      const { mailBillsDryRun, setMailSending, setUpMailRules } = await import("../services/mail-suppliers");
      if (request.method === "POST") {
        const body = mailBillsSchema.parse(request.body);
        if (body.action === "setup") await setUpMailRules(businessId, body as Parameters<typeof setUpMailRules>[1]);
        else await setMailSending(businessId, body.action === "send-on" ? body.since : null);
      }
      return mailBillsDryRun(businessId);
    },
  });

  app.get("/dashboard/:businessId/documents/:documentId/file", async (request, reply) => {
    const { businessId, documentId } = documentParamsSchema.parse(request.params);
    const file = await getDocumentFile(businessId, documentId);
    if (!file) {
      reply.code(404);
      return { message: "No file stored for this document" };
    }
    reply.header("Content-Type", file.mimeType);
    reply.header("Content-Disposition", contentDisposition(file.filename));
    reply.header("Cache-Control", "private, no-store");
    return reply.send(file.content);
  });
}
