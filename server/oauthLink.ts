import type { SessionUser } from "./auth.js";

export interface LinkableAccount {
  id: string;
  email: string;
  name: string;
}

/**
 * When a provider vouches for an email that already has an Equidy email account, sign in to that account,
 * so one person keeps one portfolio whichever way they sign in. Unverified emails are never linked.
 *
 * Email sign-up doesn't verify the address, so anyone could have pre-registered it with a password they know.
 * `secureAccount` runs before linking, to cut off whatever credentials and sessions already exist.
 *
 * `keepSeparate` can refuse the link, for when switching accounts would hide data the person already has.
 *
 * Errors propagate so that sign-in fails and can be retried: falling back to the provider identity during a
 * database blip would drop a linked user into a different, empty account.
 */
export async function linkOAuthUser(
  user: SessionUser,
  emailVerified: boolean,
  findAccount: (email: string) => Promise<LinkableAccount | null>,
  secureAccount?: (account: LinkableAccount) => Promise<void>,
  keepSeparate?: (account: LinkableAccount) => Promise<boolean>,
): Promise<SessionUser> {
  if (!emailVerified || !user.email) return user;
  const account = await findAccount(user.email.trim().toLowerCase());
  if (!account || (await keepSeparate?.(account))) return user;
  await secureAccount?.(account);
  return { id: `email:${account.id}`, provider: "email", name: account.name, email: account.email, avatar: user.avatar };
}
