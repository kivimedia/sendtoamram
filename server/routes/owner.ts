import { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../config";
import { store } from "../store";
import { buildGoogleSignInUrl, isOAuthConfigured } from "../services/oauth";
import {
  clearOwnerSession,
  readSignInLinkToken,
  setOwnerSession,
  signedInAccounts,
  startOAuthNonce,
} from "../services/owner-auth";
import { sendOwnerSignInEmail } from "../services/owner-email";

const emailSchema = z.object({ email: z.string().trim().email() });
const tokenSchema = z.object({ token: z.string().min(1).max(2000) });

export async function registerOwnerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/owner/session", async (request) => ({
    businesses: await store.getBusinessNames(signedInAccounts(request)),
  }));

  // The answer, and roughly how long it takes, are the same whether or not the address has an account.
  app.post("/owner/auth/send-link", async (request) => {
    const { email } = emailSchema.parse(request.body);
    await Promise.all([
      sendOwnerSignInEmail(email).catch((error) => console.error("[owner-auth] Sign-in email failed:", error)),
      new Promise((resolve) => setTimeout(resolve, env.NODE_ENV === "test" ? 0 : 1500)),
    ]);
    return { ok: true };
  });

  app.post("/owner/auth/verify", async (request, reply) => {
    const { token } = tokenSchema.parse(request.body);
    const email = readSignInLinkToken(token);
    const businesses = email ? await store.findBusinessesForSignIn(email) : [];
    if (businesses.length === 0) {
      throw Object.assign(new Error("הקישור לא תקין או שפג תוקפו. אפשר לבקש קישור חדש."), { statusCode: 401 });
    }
    setOwnerSession(reply, businesses.map((b: { id: string }) => b.id));
    return { businesses };
  });

  app.get("/owner/auth/google/start", async (_request, reply) => {
    if (!isOAuthConfigured("gmail", env)) {
      throw new Error("Google sign-in is not configured on the server");
    }
    return { authUrl: buildGoogleSignInUrl(startOAuthNonce(reply), env) };
  });

  app.post("/owner/auth/logout", async (_request, reply) => {
    clearOwnerSession(reply);
    return { ok: true };
  });
}
