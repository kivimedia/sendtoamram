/** The cookie of a visitor who signed in to these accounts. */
export async function ownerCookie(...businessIds: string[]): Promise<{ cookie: string }> {
  const { createOwnerSession, OWNER_COOKIE } = await import("../../../server/services/owner-auth");
  return { cookie: `${OWNER_COOKIE}=${createOwnerSession(businessIds)}` };
}
