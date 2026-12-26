import { appUrl, getEnv } from "./env.js";
import type { SessionUser } from "./auth.js";

// Clerk sign-in. Optional: needs CLERK_SECRET_KEY here and VITE_CLERK_PUBLISHABLE_KEY in the browser.
// The browser signs in with Clerk and sends its token once. After verifying it, Equidy starts its
// normal session cookie, so the rest of the server doesn't change.

const NEW_USER_WINDOW_MS = 5 * 60_000;

export const clerkEnabled = () => !!getEnv("CLERK_SECRET_KEY");

/** The site's address with and without www, the only pages allowed to send Clerk tokens here. */
function allowedOrigins(): string[] {
  const url = new URL(appUrl());
  const bare = url.hostname.replace(/^www\./, "");
  const port = url.port ? `:${url.port}` : "";
  return [`${url.protocol}//${bare}${port}`, `${url.protocol}//www.${bare}${port}`];
}

interface ClerkEmail { emailAddress: string; verification?: { status?: string } | null }

/** The primary email if verified, else any verified email, else null. Unverified addresses are never used. */
export function verifiedEmail(person: { primaryEmailAddress?: ClerkEmail | null; emailAddresses?: ClerkEmail[] }): string | null {
  const isVerified = (e?: ClerkEmail | null): e is ClerkEmail => e?.verification?.status === "verified";
  if (isVerified(person.primaryEmailAddress)) return person.primaryEmailAddress.emailAddress;
  return (person.emailAddresses ?? []).find(isVerified)?.emailAddress ?? null;
}

export async function verifyClerkUser(token: string): Promise<{ user: SessionUser; isNew: boolean }> {
  const secretKey = getEnv("CLERK_SECRET_KEY");
  if (!secretKey) throw new Error("Clerk isn't configured.");
  const { createClerkClient, verifyToken } = await import("@clerk/backend");
  const claims = await verifyToken(token, { secretKey, authorizedParties: allowedOrigins() });
  const person = await createClerkClient({ secretKey }).users.getUser(claims.sub);
  const email = verifiedEmail(person);
  const name = [person.firstName, person.lastName].filter(Boolean).join(" ") || person.username || email?.split("@")[0] || "Equidy user";
  return {
    user: { id: `clerk:${person.id}`, provider: "clerk", name, email, avatar: person.imageUrl ?? null },
    isNew: Date.now() - person.createdAt < NEW_USER_WINDOW_MS,
  };
}

/** Removes the person from Clerk when they delete their Equidy account. */
export async function deleteClerkUser(id: string): Promise<void> {
  const secretKey = getEnv("CLERK_SECRET_KEY");
  if (!secretKey) return;
  const { createClerkClient } = await import("@clerk/backend");
  try {
    await createClerkClient({ secretKey }).users.deleteUser(id);
  } catch (err) {
    // Already gone (e.g. a previous attempt deleted it, then a later step failed): deletion is idempotent.
    if (isClerkNotFound(err)) return;
    throw err;
  }
}

/** Reasons Clerk gives when the token itself is bad (as opposed to key/JWKS outages or misconfiguration). */
const BAD_TOKEN_REASONS: ReadonlySet<string> = new Set([
  "token-expired",
  "token-invalid",
  "token-invalid-algorithm",
  "token-invalid-authorized-parties",
  "token-invalid-issuer",
  "token-invalid-signature",
  "token-not-active-yet",
  "token-iat-in-the-future",
  "token-verification-failed",
  "jwk-kid-mismatch",
]);

/** True when Clerk itself rejected the token or user (a bad sign-in), as opposed to an outage or misconfiguration. */
export function isClerkRejection(err: unknown): boolean {
  const e = err as { name?: string; reason?: unknown } | null;
  if (e?.name === "TokenVerificationError") return typeof e.reason === "string" && BAD_TOKEN_REASONS.has(e.reason);
  return isClerkNotFound(err);
}

function isClerkNotFound(err: unknown): boolean {
  const e = err as { status?: number; errors?: { code?: string }[] } | null;
  return e?.status === 404 || !!e?.errors?.some((x) => x.code === "resource_not_found");
}
