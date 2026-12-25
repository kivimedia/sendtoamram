import { FastifyInstance } from "fastify";
import { z } from "zod";
import { store } from "../store";
import { syncGmailInbox } from "../services/gmail-sync";
import { env } from "../config";
import { setOwnerSession, signedInAccounts } from "../services/owner-auth";

const startPayloadSchema = z.object({
  email: z.string().email().optional(),
  fullName: z.string().min(1).optional(),
  businessName: z.string().min(1).optional(),
  accountantName: z.string().min(1).optional(),
  accountantEmail: z.string().email().optional(),
});

const connectInboxPayloadSchema = z.object({
  businessId: z.string().min(1),
  provider: z.enum(["gmail", "outlook", "imap", "yahoo", "icloud"]),
  email: z.string().email().optional(),
});

const scanPayloadSchema = z.object({
  businessId: z.string().min(1),
  targetCount: z.number().int().positive().max(500).optional(),
});

const businessParamsSchema = z.object({
  businessId: z.string().min(1),
});

export async function registerOnboardingRoutes(app: FastifyInstance): Promise<void> {
  // Always opens a NEW account, and only the browser that opened it is signed in to it.
  // An email is taken only from our own tools (CRON_SECRET), to prepare an account for a client
  // who then signs in with that address: from a visitor it would be an unproven claim.
  app.post("/onboarding/start", async (request, reply) => {
    const { email, fullName, ...body } = startPayloadSchema.parse(request.body);
    if (env.CRON_SECRET && request.headers.authorization === `Bearer ${env.CRON_SECRET}`) {
      return store.startOnboarding({ ...body, email, fullName });
    }
    const started = await store.startOnboarding(body);
    setOwnerSession(reply, [started.business.id, ...signedInAccounts(request)]);
    return started;
  });

  app.get("/onboarding/state/:businessId", async (request) => {
    const { businessId } = businessParamsSchema.parse(request.params);
    return store.getOnboardingState(businessId);
  });

  app.post("/onboarding/connect-inbox", async (request) => {
    const body = connectInboxPayloadSchema.parse(request.body);
    return store.connectInbox(body);
  });

  app.post("/onboarding/scan", async (request) => {
    const body = scanPayloadSchema.parse(request.body);

    // Quick scan: 3-month window, max 10 messages, NO AI (free preview for non-paying users)
    const gmailInboxes = await store.getGmailInboxes(body.businessId);
    for (const inbox of gmailInboxes) {
      try {
        await syncGmailInbox(inbox.id, { quickScan: true });
      } catch (error) {
        console.error(`[scan] Gmail sync failed for inbox ${inbox.id}:`, error);
      }
    }

    return store.runScan(body);
  });
}
