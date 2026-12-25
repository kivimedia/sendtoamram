import { apiRequest } from "./api";

export interface OwnedBusiness {
  id: string;
  name: string;
}

export const getOwnerSession = () => apiRequest<{ businesses: OwnedBusiness[] }>("/owner/session");

export const getGoogleSignInUrl = () => apiRequest<{ authUrl: string }>("/owner/auth/google/start");

export const sendSignInLink = (email: string) =>
  apiRequest<{ ok: boolean }>("/owner/auth/send-link", { method: "POST", body: JSON.stringify({ email }) });

export const verifySignInLink = (token: string) =>
  apiRequest<{ businesses: OwnedBusiness[] }>("/owner/auth/verify", { method: "POST", body: JSON.stringify({ token }) });

export const signOut = () => apiRequest<{ ok: boolean }>("/owner/auth/logout", { method: "POST" });
