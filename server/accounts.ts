import crypto from "node:crypto";
import { promisify } from "node:util";
import { db, dbEnabled } from "./db.js";
import { redis, withRedisTimeout } from "./redis.js";
import { devAccountsEnabled, devDelete, devFindByEmail, devInsert, devIsEmailProven, devMarkEmailProven, devUpdatePassword } from "./devAccounts.js";

// Email + password accounts stored in Postgres (e.g. Neon, added from Vercel → Storage).
// Enabled when DATABASE_URL (or POSTGRES_URL, set by Vercel's Postgres integrations) is present.
// For local development only, EQUIDY_DEV_ACCOUNTS=1 stores accounts in .data/accounts.json instead (see devAccounts.ts).

export const accountsEnabled = () => dbEnabled() || devAccountsEnabled();

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export interface Account {
  id: string;
  email: string;
  name: string;
}

let ready: Promise<void> | null = null;
function ensureTable() {
  ready ??= db()`
    CREATE TABLE IF NOT EXISTS equidy_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`.then(() => undefined).catch((e) => { ready = null; throw e; });
  return ready;
}

async function hashPassword(password: string) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt:${salt.toString("base64")}:${key.toString("base64")}`;
}

async function verifyPassword(password: string, stored: string) {
  const [, saltB64, keyB64] = stored.split(":");
  if (!saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, "base64");
  const actual = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

export class AccountError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export const normalizeEmail = (e: string) => e.trim().toLowerCase();

export function validate(input: { name?: string; email?: string; password?: string }, signup: boolean) {
  const email = normalizeEmail(String(input.email ?? ""));
  const password = String(input.password ?? "");
  const name = String(input.name ?? "").trim().slice(0, 80);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new AccountError("Enter a valid email address.");
  if (signup && password.length < 8) throw new AccountError("Use a password of at least 8 characters.");
  if (password.length > 200) throw new AccountError("That password is too long.");
  if (signup && !name) throw new AccountError("Enter your name.");
  return { email, password, name };
}

export async function createAccount(input: { name?: string; email?: string; password?: string }): Promise<Account> {
  if (!accountsEnabled()) throw new AccountError("Accounts aren't set up on this server yet.", 503);
  const { email, password, name } = validate(input, true);
  const id = crypto.randomUUID();
  const hash = await hashPassword(password);
  if (!dbEnabled()) {
    const stored = await devInsert({ id, email, name, password_hash: hash });
    if (!stored) throw new AccountError("An account with this email already exists. Sign in instead.", 409);
    return { id, email, name };
  }
  await ensureTable();
  const sql = db();
  const rows = (await sql`
    INSERT INTO equidy_users (id, email, name, password_hash) VALUES (${id}, ${email}, ${name}, ${hash})
    ON CONFLICT (email) DO NOTHING
    RETURNING id, email, name`) as Account[];
  if (!rows.length) throw new AccountError("An account with this email already exists. Sign in instead.", 409);
  return rows[0];
}

// Used when the email is unknown, so the response takes as long as a real check.
const DUMMY_HASH = `scrypt:${Buffer.alloc(16).toString("base64")}:${Buffer.alloc(64).toString("base64")}`;

async function findByEmail(email: string): Promise<(Account & { password_hash: string })[]> {
  if (!dbEnabled()) {
    const found = await devFindByEmail(email);
    return found ? [found] : [];
  }
  await ensureTable();
  return (await db()`SELECT id, email, name, password_hash FROM equidy_users WHERE email = ${email}`) as (Account & { password_hash: string })[];
}

/** The account registered to this email, or null. */
export async function findAccount(email: string): Promise<Account | null> {
  if (!accountsEnabled()) return null;
  const rows = await findByEmail(normalizeEmail(email));
  return rows.length ? { id: rows[0].id, email: rows[0].email, name: rows[0].name } : null;
}

/** Checks a new password against the same rules as sign-up. */
export function validateNewPassword(password: unknown): string {
  const value = typeof password === "string" ? password : "";
  if (value.length < 8) throw new AccountError("Use a password of at least 8 characters.");
  if (value.length > 200) throw new AccountError("That password is too long.");
  return value;
}

/** Replaces the account's password. Returns null when the account no longer exists. */
export async function setPassword(id: string, password: string): Promise<Account | null> {
  const hash = await hashPassword(validateNewPassword(password));
  if (!dbEnabled()) {
    const updated = devAccountsEnabled() ? await devUpdatePassword(id, hash) : null;
    return updated ? { id: updated.id, email: updated.email, name: updated.name } : null;
  }
  await ensureTable();
  const rows = (await db()`
    UPDATE equidy_users SET password_hash = ${hash} WHERE id = ${id}
    RETURNING id, email, name`) as Account[];
  return rows[0] ?? null;
}

export async function verifyAccount(input: { email?: string; password?: string }): Promise<Account> {
  if (!accountsEnabled()) throw new AccountError("Accounts aren't set up on this server yet.", 503);
  const { email, password } = validate(input, false);
  const rows = await findByEmail(email);
  const ok = await verifyPassword(password, rows[0]?.password_hash ?? DUMMY_HASH);
  if (!rows.length || !ok) throw new AccountError("Incorrect email or password.", 401);
  return { id: rows[0].id, email: rows[0].email, name: rows[0].name };
}

const hashKey = (key: string) => crypto.createHash("sha256").update(key).digest("hex");

const TOO_MANY = "Too many attempts. Please wait a few minutes and try again.";

// Per-instance fallback, used when Redis isn't configured or doesn't answer.
const attempts = new Map<string, { n: number; reset: number }>();
const MAX_TRACKED_KEYS = 10_000;

function rateLimitInMemory(rawKey: string, max: number, windowMs: number) {
  const key = hashKey(rawKey); // fixed size, whatever the caller sent
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.reset < now) {
    if (attempts.size >= MAX_TRACKED_KEYS) attempts.delete(attempts.keys().next().value as string);
    attempts.set(key, { n: 1, reset: now + windowMs });
    return;
  }
  if (++a.n > max) throw new AccountError(TOO_MANY, 429);
}

/** Fixed-window limit shared across instances through Redis. Keys are hashed so no IP or user ID is stored. */
export async function rateLimit(key: string, max = 10, windowMs = 10 * 60_000): Promise<void> {
  const client = redis();
  if (client) {
    let count: number | null = null;
    try {
      const hashed = `rl:${hashKey(key)}`;
      const pipeline = client.pipeline();
      pipeline.incr(hashed);
      pipeline.pexpire(hashed, windowMs, "NX");
      const [n] = await withRedisTimeout(pipeline.exec<[number, number]>());
      count = n;
    } catch (err) {
      console.warn("[equidy] shared rate limit unavailable:", (err as Error).message);
    }
    if (count !== null) {
      if (count > max) throw new AccountError(TOO_MANY, 429);
      return;
    }
  }
  rateLimitInMemory(key, max, windowMs);
}

// Added after the table shipped. Kept out of ensureTable so ordinary sign-in never depends on this migration.
let verifiedColumn: Promise<void> | null = null;
function ensureVerifiedColumn() {
  verifiedColumn ??= ensureTable()
    .then(() => db()`ALTER TABLE equidy_users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ`)
    .then(() => undefined).catch((e) => { verifiedColumn = null; throw e; });
  return verifiedColumn;
}

/** True once the account's owner has proven they control its email address. */
export async function isEmailProven(id: string): Promise<boolean> {
  if (!dbEnabled()) return devAccountsEnabled() && (await devIsEmailProven(id));
  await ensureVerifiedColumn();
  const rows = (await db()`SELECT 1 FROM equidy_users WHERE id = ${id} AND email_verified_at IS NOT NULL`) as unknown[];
  return rows.length > 0;
}

export async function markEmailProven(id: string): Promise<void> {
  if (!dbEnabled()) return void (devAccountsEnabled() && (await devMarkEmailProven(id)));
  await ensureVerifiedColumn();
  await db()`UPDATE equidy_users SET email_verified_at = now() WHERE id = ${id}`;
}

/** Permanently removes an email account. */
export async function deleteAccount(id: string) {
  if (!dbEnabled()) return void (devAccountsEnabled() && (await devDelete(id)));
  await ensureTable();
  await db()`DELETE FROM equidy_users WHERE id = ${id}`;
}
