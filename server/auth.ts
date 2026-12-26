import express, { type Request, type Response, type NextFunction } from "express";
import crypto from "node:crypto";
import { Apple, Google, MicrosoftEntraId, OAuth2RequestError, decodeIdToken, generateCodeVerifier, generateState } from "arctic";
import { AccountError, accountsEnabled, createAccount, deleteAccount, findAccount, normalizeEmail, rateLimit, setPassword, verifyAccount, type Account, isEmailProven, markEmailProven } from "./accounts.js";
import { passwordResetAvailable, requestPasswordReset, resetPassword } from "./passwordReset.js";
import { linkOAuthUser } from "./oauthLink.js";
import { appUrl, getEnv } from "./env.js";
import { deleteUserData, hasUserData } from "./userdata.js";
import { clerkEnabled, deleteClerkUser, isClerkRejection, verifyClerkUser } from "./clerk.js";
import { sendWelcomeEmail } from "./email.js";
import { reportError } from "./monitoring.js";
import { asyncHandler } from "./async.js";
import { accountBody, parseBody, tokenBody } from "./schemas.js";
import { hasSessionReset, isSessionRevoked, markUserDeleted, revokeSessionsBefore } from "./tombstones.js";
import { ipKey } from "./ipKey.js";

// Sign-in: email + password accounts (stored in Postgres, see accounts.ts) and OAuth with
// Google, Microsoft (Entra ID) and Apple. Each OAuth provider is enabled when its credentials are set.

export type ProviderId = "google" | "microsoft" | "apple";

export interface SessionUser {
  id: string; // "email:<id>", "clerk:<id>" or "<provider>:<subject>"
  provider: ProviderId | "email" | "clerk";
  name: string;
  email: string | null;
  avatar: string | null;
}

const APP_URL = appUrl();
const SECURE = APP_URL.startsWith("https://");
const SESSION_COOKIE = "equidy_session";
const SESSION_DAYS = 30;
const IS_PRODUCTION = process.env.NODE_ENV === "production" || !!process.env.VERCEL;
// In production a missing secret fails closed (no sessions) rather than using a per-instance random key,
// which would silently break sign-in across serverless instances.
const SECRET: string | null = getEnv("SESSION_SECRET") || (IS_PRODUCTION ? null : crypto.randomBytes(32).toString("hex"));
if (!SECRET) console.error("[equidy] SESSION_SECRET is not set in production — sign-in is disabled until it is configured.");
else if (!getEnv("SESSION_SECRET")) console.warn("[equidy] SESSION_SECRET not set — sessions will reset when the server restarts.");

const callback = (p: ProviderId) => `${APP_URL}/api/auth/${p}/callback`;

function pemToPkcs8(pem: string): Uint8Array {
  const b64 = pem.replace(/\\n/g, "\n").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return new Uint8Array(Buffer.from(b64, "base64"));
}

const env = (k: string) => getEnv(k);
const google = env("GOOGLE_CLIENT_ID") && env("GOOGLE_CLIENT_SECRET") ? new Google(env("GOOGLE_CLIENT_ID")!, env("GOOGLE_CLIENT_SECRET")!, callback("google")) : null;
const microsoft =
  env("MICROSOFT_CLIENT_ID") && env("MICROSOFT_CLIENT_SECRET")
    ? new MicrosoftEntraId(env("MICROSOFT_TENANT") || "common", env("MICROSOFT_CLIENT_ID")!, env("MICROSOFT_CLIENT_SECRET")!, callback("microsoft"))
    : null;
const apple =
  env("APPLE_CLIENT_ID") && env("APPLE_TEAM_ID") && env("APPLE_KEY_ID") && env("APPLE_PRIVATE_KEY")
    ? new Apple(env("APPLE_CLIENT_ID")!, env("APPLE_TEAM_ID")!, env("APPLE_KEY_ID")!, pemToPkcs8(env("APPLE_PRIVATE_KEY")!), callback("apple"))
    : null;
const directProviders: Record<ProviderId, boolean> = { google: !!google, microsoft: !!microsoft, apple: !!apple };

export async function getProviders(): Promise<Record<ProviderId, boolean>> {
  return directProviders;
}

export const authEnabled = () => accountsEnabled() || clerkEnabled() || Object.values(directProviders).some(Boolean);

// ---------------- cookies & signed sessions ----------------

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = safeDecode(part.slice(i + 1).trim());
  }
  return out;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value; // malformed escape: keep it raw; it will fail signature checks
  }
}

function setCookie(res: Response, name: string, value: string, opts: { maxAge: number; sameSite?: "Lax" | "None" }) {
  const sameSite = opts.sameSite ?? "Lax";
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", `Max-Age=${opts.maxAge}`, `SameSite=${sameSite}`];
  if (SECURE || sameSite === "None") parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

const sign = (data: string) => {
  if (!SECRET) throw new Error("SESSION_SECRET is not configured.");
  return crypto.createHmac("sha256", SECRET).update(data).digest("base64url");
};

// authAt is when the user actually signed in. Renewals keep it, so a renewed cookie can't outlive a revocation.
function encodeSession(user: SessionUser, authAt: number) {
  const body = Buffer.from(JSON.stringify({ user, authAt, exp: Date.now() + SESSION_DAYS * 86_400_000 })).toString("base64url");
  return `${body}.${sign(body)}`;
}

type Session = { user: SessionUser; issuedAt: number; authAt: number };

/** The signed-in user, when their cookie was issued and when they signed in, or null (also null when no SESSION_SECRET is set in production). */
function readSessionDetails(req: Request): Session | null {
  if (!SECRET) return null;
  const raw = parseCookies(req)[SESSION_COOKIE];
  if (!raw) return null;
  const [body, sig] = raw.split(".");
  if (!body || !sig) return null;
  const expected = sign(body);
  const sigBytes = Buffer.from(sig);
  const expectedBytes = Buffer.from(expected);
  if (sigBytes.length !== expectedBytes.length || !crypto.timingSafeEqual(sigBytes, expectedBytes)) return null;
  try {
    const { user, exp, authAt } = JSON.parse(Buffer.from(body, "base64url").toString()) as { user: SessionUser; exp: number; authAt?: number };
    const issuedAt = exp - SESSION_DAYS * 86_400_000;
    // Cookies from before authAt was recorded only have their issue time.
    return exp > Date.now() ? { user, issuedAt, authAt: authAt ?? issuedAt } : null;
  } catch {
    return null;
  }
}

export function readSession(req: Request): SessionUser | null {
  return readSessionDetails(req)?.user ?? null;
}

const REVOCATION_REPORT_INTERVAL_MS = 60_000;
// Throttled per mode so a fail-open event cannot suppress a fail-closed report.
const lastRevocationReport: Record<"open" | "closed", number> = { open: 0, closed: 0 };

/**
 * True when the session belongs to an account deleted or reset after the session was issued.
 * If the check is unavailable it fails open for low-risk routes; `strict` routes (per-user data) throw instead.
 */
async function sessionRevoked(session: Session, strict = false): Promise<boolean> {
  try {
    return await isSessionRevoked(session.user.id, session.authAt);
  } catch (err) {
    console.warn("[equidy] deleted-account check unavailable:", err instanceof Error ? err.message : String(err));
    // Report at most once a minute and never block the request on the monitoring flush.
    const mode = strict ? "closed" : "open";
    if (Date.now() - lastRevocationReport[mode] > REVOCATION_REPORT_INTERVAL_MS) {
      lastRevocationReport[mode] = Date.now();
      void reportError(err, `session revocation check (failing ${mode})`);
    }
    if (strict) throw err;
    return false;
  }
}

/** The signed-in user, or null when there is no session or its account was deleted. */
async function liveSessionUser(req: Request, strict = false): Promise<SessionUser | null> {
  return (await liveSession(req, strict))?.user ?? null;
}

async function liveSession(req: Request, strict = false): Promise<Session | null> {
  const session = readSessionDetails(req);
  if (!session || (await sessionRevoked(session, strict))) return null;
  return session;
}

// Returning users stay signed in: once a session is a day old, the next visit re-issues it for another full term.
const RENEW_AFTER_MS = 86_400_000;

/** Blocks a route unless the visitor is signed in — only when sign-in is configured at all. */
export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!authEnabled()) {
    // Fail closed in production so a missing sign-in configuration never exposes paid AI routes.
    if (IS_PRODUCTION) return void res.status(503).json({ error: "Sign-in isn't configured on this server." });
    return next();
  }
  liveSessionUser(req).then((user) => {
    if (user) return void next();
    res.status(401).json({ error: "Please sign in to continue." });
  }, next);
}

/** Blocks a route unless there is a real signed-in user (for per-user data such as sync and bank links). */
export function requireUser(req: Request, res: Response, next: NextFunction) {
  // Strict: if revocation can't be checked, refuse rather than trust a possibly revoked session.
  liveSessionUser(req, true).then((user) => {
    if (!user) return void res.status(401).json({ error: "Please sign in to continue." });
    res.locals.user = user;
    next();
  }, (err) => {
    console.error("[equidy] requireUser failed:", err);
    void reportError(err, "requireUser");
    res.status(503).json({ error: "Temporarily unavailable. Please try again shortly." });
  });
}

// ---------------- routes ----------------

type Claims = { sub: string; email?: string; email_verified?: boolean | string; name?: string; picture?: string; preferred_username?: string; given_name?: string; family_name?: string };

function userFrom(provider: ProviderId, c: Claims, appleName?: string): SessionUser {
  const email = c.email ?? c.preferred_username ?? null;
  const name = appleName || c.name || [c.given_name, c.family_name].filter(Boolean).join(" ") || email?.split("@")[0] || "Equidy user";
  return { id: `${provider}:${c.sub}`, provider, name, email, avatar: c.picture ?? null };
}

function fail(res: Response, message: string) {
  res.redirect(`${APP_URL}/login?error=${encodeURIComponent(message)}`);
}

export const authRouter = express.Router();
authRouter.use(express.urlencoded({ extended: false })); // Apple posts its callback as a form

authRouter.get("/session", asyncHandler(async (req, res) => {
  // Never mint a fresh cookie from a session whose revocation status is unknown (DB outage).
  let session: Session | null;
  let revocationChecked = true;
  try {
    session = await liveSession(req, true);
  } catch (err) {
    console.warn("[equidy] /session revocation check failed, serving unverified session:", err);
    revocationChecked = false;
    session = readSessionDetails(req);
  }
  if (session && revocationChecked && Date.now() - session.issuedAt > RENEW_AFTER_MS) startSession(res, session.user, session.authAt);
  res.json({
    user: session?.user ?? null,
    providers: await getProviders(),
    accounts: accountsEnabled(),
    passwordReset: passwordResetAvailable(),
    clerk: clerkEnabled(),
  });
}));

authRouter.post("/logout", (_req, res) => {
  setCookie(res, SESSION_COOKIE, "", { maxAge: 0 });
  res.json({ ok: true });
});

function startSession(res: Response, user: SessionUser, authAt = Date.now()) {
  setCookie(res, SESSION_COOKIE, encodeSession(user, authAt), { maxAge: SESSION_DAYS * 86_400 });
}

const SIGNIN_ATTEMPTS_PER_ACCOUNT = 20;
const DEVICE_COOKIE = "equidy_device";
const DEVICE_DAYS = 365;

// Remembers that this browser has signed in to an account before. It grants nothing on its own;
// it only moves that browser to a separate rate-limit bucket, so strangers can't lock the owner out.
const deviceToken = (email: string) => sign(`device:${normalizeEmail(email)}`);
const isKnownDevice = (req: Request, email: string) => !!SECRET && parseCookies(req)[DEVICE_COOKIE] === deviceToken(email);
const rememberDevice = (res: Response, email: string) => setCookie(res, DEVICE_COOKIE, deviceToken(email), { maxAge: DEVICE_DAYS * 86_400 });

function accountRoute(action: "signup" | "signin") {
  return async (req: Request, res: Response) => {
    try {
      await rateLimit(`${action}:${ipKey(req.ip)}`);
      const body = parseBody(accountBody, req.body);
      if (!body) throw new AccountError("Enter a valid email address and password.");
      // Per-account cap on top of the per-IP one, so many IPs can't guess one account's password.
      if (action === "signin") {
        const bucket = isKnownDevice(req, body.email) ? "signin-device" : "signin-acct";
        await rateLimit(`${bucket}:${normalizeEmail(body.email)}`, SIGNIN_ATTEMPTS_PER_ACCOUNT);
      }
      const acct = action === "signup" ? await createAccount(body) : await verifyAccount(body);
      const user = emailSessionUser(acct);
      startSession(res, user);
      rememberDevice(res, acct.email);
      // No welcome email here: the address is unverified and the name is user-chosen text.
      res.json({ user });
    } catch (err) {
      if (err instanceof AccountError) return void res.status(err.status).json({ error: err.message });
      console.error(`[equidy] ${action} failed:`, err);
      await reportError(err, `POST /api/auth/${action}`);
      res.status(500).json({ error: "Something went wrong on our side. Please try again." });
    }
  };
}

authRouter.post("/signup", express.json(), accountRoute("signup"));
authRouter.post("/signin", express.json(), accountRoute("signin"));

const emailSessionUser = (acct: Account): SessionUser => ({ id: `email:${acct.id}`, provider: "email", name: acct.name, email: acct.email, avatar: null });

const RESET_REQUESTS_PER_IP = 5;
const RESET_REQUESTS_PER_EMAIL = 3;

async function sendAccountError(res: Response, err: unknown, where: string) {
  if (err instanceof AccountError) return void res.status(err.status).json({ error: err.message });
  console.error(`[equidy] ${where} failed:`, err);
  await reportError(err, where);
  res.status(500).json({ error: "Something went wrong on our side. Please try again." });
}

// Forgot password: always answers the same way, so it can't reveal whether an email has an account.
authRouter.post("/forgot", express.json(), async (req, res) => {
  try {
    const email = (req.body as { email?: unknown } | undefined)?.email;
    await rateLimit(`forgot:${ipKey(req.ip)}`, RESET_REQUESTS_PER_IP);
    if (typeof email === "string" && email.trim()) await rateLimit(`forgot-email:${normalizeEmail(email)}`, RESET_REQUESTS_PER_EMAIL);
    await requestPasswordReset(email);
    res.json({ ok: true });
  } catch (err) {
    await sendAccountError(res, err, "POST /api/auth/forgot");
  }
});

// Sets a new password from an emailed link and signs the person in.
authRouter.post("/reset", express.json(), async (req, res) => {
  try {
    await rateLimit(`reset:${ipKey(req.ip)}`);
    const body = (req.body ?? {}) as { token?: unknown; password?: unknown };
    const acct = await resetPassword(body.token, body.password);
    const user = emailSessionUser(acct);
    startSession(res, user);
    rememberDevice(res, acct.email);
    res.json({ user });
  } catch (err) {
    await sendAccountError(res, err, "POST /api/auth/reset");
  }
});

// Exchanges a verified Clerk token for Equidy's normal session cookie.
authRouter.post("/clerk", express.json(), async (req, res) => {
  if (!clerkEnabled()) return void res.status(404).json({ error: "That sign-in method isn't available." });
  try {
    await rateLimit(`clerk:${ipKey(req.ip)}`, 30);
  } catch (err) {
    return void res.status(429).json({ error: (err as Error).message });
  }
  const token = parseBody(tokenBody, req.body)?.token;
  if (!token) return void res.status(400).json({ error: "Sign-in failed. Please try again." });
  try {
    const { user, isNew } = await verifyClerkUser(token);
    startSession(res, user);
    if (isNew && user.email) {
      // A failed welcome email must not turn a successful sign-in into a 401.
      await sendWelcomeEmail(user.email, user.name).catch((e) => {
        console.warn("[equidy] Clerk welcome email failed:", e);
        void reportError(e, "clerk welcome email");
      });
    }
    res.json({ user });
  } catch (err) {
    if (isClerkRejection(err)) {
      console.warn("[equidy] Clerk sign-in rejected:", (err as Error).message);
      return void res.status(401).json({ error: "We couldn't complete sign-in. Please try again." });
    }
    // Not a bad token: Clerk is down, misconfigured, or SESSION_SECRET is missing. Make it visible.
    console.error("[equidy] Clerk sign-in failed:", err);
    await reportError(err, "POST /api/auth/clerk");
    res.status(503).json({ error: "Sign-in is temporarily unavailable. Please try again shortly." });
  }
});

const DELETE_REQUESTS_PER_IP = 5;
const OAUTH_STARTS_PER_IP = 30;

// Account deletion (required by the App Store and Google Play for apps with sign-up).
authRouter.post("/delete", asyncHandler(async (req, res) => {
  try {
    await rateLimit(`delete:${ipKey(req.ip)}`, DELETE_REQUESTS_PER_IP);
  } catch (err) {
    return void res.status(429).json({ error: (err as Error).message });
  }
  // Strict: deletion is irreversible, so refuse if revocation can't be checked.
  let user: SessionUser | null;
  try {
    user = await liveSessionUser(req, true);
  } catch (err) {
    console.error("[equidy] delete: session check failed:", err);
    void reportError(err, "POST /api/auth/delete session check");
    return void res.status(503).json({ error: "Temporarily unavailable. Please try again shortly." });
  }
  if (!user) return void res.status(401).json({ error: "Please sign in to continue." });
  try {
    // Delete first, tombstone last: if a step fails the session stays valid so the user can retry
    // (the deletes are idempotent). Tombstoning first locked them out with their data half-deleted.
    await deleteUserData(user.id);
    if (user.provider === "email") await deleteAccount(user.id.replace(/^email:/, ""));
    if (user.provider === "clerk") await deleteClerkUser(user.id.replace(/^clerk:/, ""));
    // The account is gone at this point, so the cleanup below is best-effort: failing it must not report
    // the deletion as failed (a retry would 401 or re-run a finished deletion). Log and report instead.
    try {
      await markUserDeleted(user.id);
      // A save from another tab could have re-created data between the first delete and the tombstone.
      // Sessions are rejected from here on, so this second pass closes that window.
      await deleteUserData(user.id);
    } catch (cleanupErr) {
      console.error("[equidy] post-deletion cleanup failed:", cleanupErr);
      await reportError(cleanupErr, "POST /api/auth/delete post-deletion cleanup");
    }
    setCookie(res, SESSION_COOKIE, "", { maxAge: 0 });
    res.json({ ok: true });
  } catch (err) {
    console.error("[equidy] account deletion failed:", err);
    void reportError(err, "POST /api/auth/delete");
    const status = err instanceof AccountError ? err.status : 500;
    res.status(status).json({ error: err instanceof AccountError ? err.message : "We couldn't delete your account. Please try again." });
  }
}));

// ---------------- OAuth ----------------

authRouter.get("/:provider/start", asyncHandler(async (req, res) => {
  try {
    await rateLimit(`oauth-start:${ipKey(req.ip)}`, OAUTH_STARTS_PER_IP);
  } catch (err) {
    return fail(res, (err as Error).message);
  }
  const p = req.params.provider as ProviderId;
  const state = generateState();
  const verifier = generateCodeVerifier();
  let url: URL;
  if (p === "google" && google) url = google.createAuthorizationURL(state, verifier, ["openid", "profile", "email"]);
  else if (p === "microsoft" && microsoft) url = microsoft.createAuthorizationURL(state, verifier, ["openid", "profile", "email"]);
  else if (p === "apple" && apple) {
    url = apple.createAuthorizationURL(state, ["name", "email"]);
    url.searchParams.set("response_mode", "form_post"); // required by Apple when requesting name/email
  } else return fail(res, "That sign-in method isn't available.");

  // Apple returns via a cross-site POST, which only carries SameSite=None cookies.
  const sameSite = p === "apple" ? "None" : "Lax";
  setCookie(res, `oauth_${p}_state`, state, { maxAge: 600, sameSite });
  setCookie(res, `oauth_${p}_verifier`, verifier, { maxAge: 600, sameSite });
  res.redirect(url.toString());
}));

async function handleCallback(req: Request, res: Response) {
  const p = req.params.provider as ProviderId;
  // The provider name is interpolated into cookie names below, so reject anything unexpected first.
  if (!["google", "microsoft", "apple"].includes(p)) return fail(res, "Unknown sign-in provider.");
  const params = { ...req.query, ...(req.body ?? {}) } as Record<string, string | undefined>;
  const cookies = parseCookies(req);
  const expectedState = cookies[`oauth_${p}_state`];
  const verifier = cookies[`oauth_${p}_verifier`];
  for (const name of ["state", "verifier"]) setCookie(res, `oauth_${p}_${name}`, "", { maxAge: 0, sameSite: p === "apple" ? "None" : "Lax" });

  if (params.error) return fail(res, params.error === "access_denied" || params.error === "user_cancelled_authorize" ? "Sign-in was cancelled." : "The provider declined the sign-in.");
  if (!params.code || !params.state || params.state !== expectedState) return fail(res, "Your sign-in session expired. Please try again.");

  try {
    let tokens;
    if (p === "google" && google && verifier) tokens = await google.validateAuthorizationCode(params.code, verifier);
    else if (p === "microsoft" && microsoft && verifier) tokens = await microsoft.validateAuthorizationCode(params.code, verifier);
    else if (p === "apple" && apple) tokens = await apple.validateAuthorizationCode(params.code);
    else return fail(res, "That sign-in method isn't available.");

    // The ID token comes straight from the provider's token endpoint over TLS, so its claims can be trusted here.
    const claims = decodeIdToken(tokens.idToken()) as Claims;
    let appleName: string | undefined;
    if (p === "apple" && params.user) {
      try {
        const u = JSON.parse(params.user) as { name?: { firstName?: string; lastName?: string } };
        appleName = [u.name?.firstName, u.name?.lastName].filter(Boolean).join(" ") || undefined;
      } catch { /* Apple only sends the name on first sign-in */ }
    }
    // Google and Apple say whether they verified the address; only then is it matched to an existing email account.
    const verified = (p === "google" || p === "apple") && (claims.email_verified === true || claims.email_verified === "true");
    const provided = userFrom(p, claims, appleName);
    // Anyone can sign up with an address they don't own and fill that account. Until the owner has proven the
    // address, never move a provider identity that has its own saved data into it.
    const wouldHideData = async (account: { id: string }) => !(await isOwnerProven(account.id)) && (await hasUserData(provided.id));
    const user = accountsEnabled() ? await linkOAuthUser(provided, verified, findAccount, secureLinkedAccount, wouldHideData) : provided;
    startSession(res, user);
    res.redirect(`${APP_URL}/`);
  } catch (err) {
    console.error(`[equidy] ${p} sign-in failed:`, err instanceof OAuth2RequestError ? `${err.code} ${err.description ?? ""}` : err);
    void reportError(err, `GET /api/auth/${p}/callback`);
    fail(res, "We couldn't complete sign-in. Please try again.");
  }
}

const isOwnerProven = async (id: string) => (await isEmailProven(id)) || (await hasSessionReset(`email:${id}`));

/**
 * Called when a verified provider email is about to be linked to an existing email account. Sign-up never verified
 * that address, so a pre-planted password or session could belong to someone else: replace the password with a
 * random one (the real owner can set a new one via "Forgot password") and end all existing sessions.
 *
 * Only needed once. Repeating it on every sign-in would keep wiping the owner's own password and signing out their
 * other devices. A recorded session reset (an earlier link, or a password reset by email) also counts as proof.
 */
export async function secureLinkedAccount(account: { id: string }): Promise<void> {
  if (await isOwnerProven(account.id)) return;
  await setPassword(account.id, crypto.randomBytes(32).toString("hex"));
  await revokeSessionsBefore(`email:${account.id}`, Date.now() - 1);
  await markEmailProven(account.id);
}

authRouter.get("/:provider/callback", asyncHandler(handleCallback));
authRouter.post("/:provider/callback", asyncHandler(handleCallback));
