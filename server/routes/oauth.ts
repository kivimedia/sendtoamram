import { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../config";
import { store } from "../store";
import {
  OAuthProvider,
  buildOAuthStartUrl,
  exchangeOAuthCode,
  fetchOAuthProfile,
  isOAuthConfigured,
  parseOAuthState,
} from "../services/oauth";
import { loadMailRules } from "../services/mail-suppliers";
import { OAUTH_NONCE_COOKIE, readCookie, setOwnerSession, signedInAccounts } from "../services/owner-auth";

const providerSchema = z.object({
  provider: z.enum(["gmail", "outlook"]),
});

const startQuerySchema = z.object({
  businessId: z.string().min(1),
});

const callbackQuerySchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

function onboardingRedirect(params: {
  status: "success" | "error";
  provider: OAuthProvider;
  businessId?: string;
  message?: string;
}): string {
  const query = new URLSearchParams();
  query.set("oauth", params.status);
  query.set("provider", params.provider);
  if (params.businessId) {
    query.set("businessId", params.businessId);
  }
  if (params.message) {
    query.set("message", params.message);
  }
  return `${env.FRONTEND_BASE_URL}/onboarding?${query.toString()}`;
}

function signInRedirect(error?: string): string {
  return `${env.FRONTEND_BASE_URL}/signin?${error ? `error=${error}` : "done=1"}`;
}

export async function registerOAuthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/oauth/:provider/start", async (request) => {
    const { provider } = providerSchema.parse(request.params);
    const { businessId } = startQuerySchema.parse(request.query);
    await store.getOnboardingState(businessId);

    if (!isOAuthConfigured(provider, env)) {
      throw new Error(`${provider} OAuth is not configured on the server`);
    }
    return {
      provider,
      authUrl: buildOAuthStartUrl(provider, businessId, env),
    };
  });

  app.get("/oauth/:provider/callback", async (request, reply) => {
    const { provider } = providerSchema.parse(request.params);
    const query = callbackQuerySchema.parse(request.query);

    // Google telling us who the visitor is. The nonce ties the answer to the browser that asked.
    const visit = query.state ? parseOAuthState(query.state, env) : null;
    if (visit?.signIn) {
      if (query.error || !query.code) return reply.redirect(signInRedirect("cancelled"));
      if (provider !== "gmail" || visit.nonce !== readCookie(request, OAUTH_NONCE_COOKIE)) {
        return reply.redirect(signInRedirect("expired"));
      }
      try {
        const tokens = await exchangeOAuthCode("gmail", query.code, env);
        const profile = await fetchOAuthProfile("gmail", tokens.accessToken, env);
        const businesses = profile.emailVerified ? await store.findBusinessesForSignIn(profile.email) : [];
        if (businesses.length === 0) return reply.redirect(signInRedirect("no_account"));
        setOwnerSession(reply, businesses.map((b: { id: string }) => b.id));
        return reply.redirect(signInRedirect());
      } catch (error) {
        console.error("[oauth] Google sign-in failed:", error);
        return reply.redirect(signInRedirect("failed"));
      }
    }

    if (query.error) {
      return reply.redirect(
        onboardingRedirect({
          status: "error",
          provider,
          message: query.error_description ?? query.error,
        }),
      );
    }
    if (!query.code || !query.state) {
      return reply.redirect(
        onboardingRedirect({
          status: "error",
          provider,
          message: "Missing OAuth callback parameters",
        }),
      );
    }

    const state = parseOAuthState(query.state, env);
    if (!state || state.provider !== provider) {
      return reply.redirect(
        onboardingRedirect({
          status: "error",
          provider,
          message: "Invalid OAuth state",
        }),
      );
    }

    // Only the signed-in owner can add a mailbox to an account. Without this, a connect link made
    // for one account and opened by somebody else would put that person's mailbox in it.
    if (!signedInAccounts(request).includes(state.businessId)) {
      return reply.redirect(signInRedirect("expired"));
    }

    try {
      const tokens = await exchangeOAuthCode(provider, query.code, env);
      const profile = await fetchOAuthProfile(provider, tokens.accessToken, env);
      await store.upsertOAuthInbox({
        businessId: state.businessId,
        provider,
        email: profile.email,
        externalAccountId: profile.externalAccountId,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenType: tokens.tokenType,
        scope: tokens.scope,
        expiresAt: tokens.expiresAt,
      });

      // An account with a supplier list came from its settings, and the set-up page's scan buttons
      // are not its next step: back to the mailboxes tab.
      if (await loadMailRules(state.businessId).catch(() => null)) {
        return reply.redirect(`${env.FRONTEND_BASE_URL}/settings?tab=inboxes&connected=${provider}`);
      }
      return reply.redirect(
        onboardingRedirect({
          status: "success",
          provider,
          businessId: state.businessId,
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "OAuth connection failed";
      return reply.redirect(
        onboardingRedirect({
          status: "error",
          provider,
          businessId: state.businessId,
          message,
        }),
      );
    }
  });
}
