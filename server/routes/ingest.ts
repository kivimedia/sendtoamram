import { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../config";
import {
  contentDisposition,
  getDocumentFile,
  ingestAdDocument,
  ingestSchema,
} from "../services/ad-invoices";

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

  // The business id is the key to everything in this app (no login), so the file follows the same rule.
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
