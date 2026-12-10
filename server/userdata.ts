import { db, dbEnabled, ensureSchema } from "./db.js";

// Per-user app data (portfolio, watchlist, conversations, settings) kept in Postgres so it follows
// the person across devices. Stored as JSON documents in the equidy_user_data table.

export const MAX_DATA_BYTES = 3_500_000; // below Vercel's 4.5 MB request limit
const MAX_CONVERSATIONS = 300;
const MAX_HOLDINGS = 500;
const MAX_WATCHLIST = 200;

export interface UserData {
  portfolio: { holdings: unknown[]; watchlist: string[] };
  chats: unknown[];
  settings: Record<string, unknown>;
  updatedAt: number;
}

export const syncEnabled = () => dbEnabled();

export class DataError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
// NUL and unpaired surrogates (e.g. an emoji cut in half) are both rejected by Postgres JSONB.
const cleanText = (s: string): string => s.replaceAll("\u0000", "").replace(/\p{Surrogate}/gu, "\uFFFD");

/**
 * The session cookie is shared by every tab, so a tab still showing another account must not save into this one.
 * Older cached clients send no owner and are accepted.
 */
export function assertSameOwner(input: unknown, userId: string): void {
  if (isObject(input) && typeof input.owner === "string" && input.owner !== userId) {
    throw new DataError("You're signed in to a different account in another tab. Reload this page.", 409);
  }
}

function assertWithinLimit(items: unknown[], max: number, label: string): void {
  if (items.length > max) throw new DataError(`You have more than ${max} ${label}. Delete some and try again.`, 413);
}

/** Validates and normalises a document sent by the browser. */
export function parseUserData(input: unknown): UserData {
  if (!isObject(input)) throw new DataError("Expected an object.");
  const portfolio = isObject(input.portfolio) ? input.portfolio : {};
  const holdings = Array.isArray(portfolio.holdings) ? portfolio.holdings.filter(isObject) : [];
  const watchlist = Array.isArray(portfolio.watchlist) ? portfolio.watchlist.filter((s): s is string => typeof s === "string" && s.length <= 15) : [];
  const chats = Array.isArray(input.chats) ? input.chats.filter(isObject) : [];
  const settings = isObject(input.settings) ? input.settings : {};
  const updatedAt = typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt) ? input.updatedAt : Date.now();
  // Refuse rather than trim: a trimmed save reports success, and the next load would delete the rest from the browser.
  assertWithinLimit(chats, MAX_CONVERSATIONS, "conversations");
  assertWithinLimit(holdings, MAX_HOLDINGS, "holdings");
  assertWithinLimit(watchlist, MAX_WATCHLIST, "watchlist symbols");
  const raw: UserData = { portfolio: { holdings, watchlist }, chats, settings, updatedAt };
  // Postgres JSONB rejects NUL characters, which would make every later sync of this document fail.
  // The reviver only sees values, so object keys are rebuilt here too (JSONB rejects NUL in keys as well).
  const doc = JSON.parse(JSON.stringify(raw), (_key, value: unknown) => {
    if (typeof value === "string") return cleanText(value);
    if (isObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [cleanText(k), v]));
    }
    return value;
  }) as UserData;
  if (Buffer.byteLength(JSON.stringify(doc)) > MAX_DATA_BYTES) throw new DataError("Your saved data is too large to sync. Delete some old conversations and try again.", 413);
  return doc;
}

interface Row {
  portfolio: UserData["portfolio"];
  chats: unknown[];
  settings: Record<string, unknown>;
  client_updated_at: number | string; // BIGINT arrives as a string
}

export async function loadUserData(userId: string): Promise<UserData | null> {
  await ensureSchema();
  const [row] = (await db()`SELECT portfolio, chats, settings, client_updated_at FROM equidy_user_data WHERE user_id = ${userId}`) as Row[];
  if (!row) return null;
  return { portfolio: row.portfolio, chats: row.chats, settings: row.settings, updatedAt: Number(row.client_updated_at) || 0 };
}

/**
 * True when this identity has holdings or conversations of its own. A bare record doesn't count: the first
 * sign-in syncs one even when empty. False without a database.
 */
export async function hasUserData(userId: string): Promise<boolean> {
  const data = syncEnabled() ? await loadUserData(userId) : null;
  return !!data && ((data.portfolio?.holdings?.length ?? 0) > 0 || (data.chats?.length ?? 0) > 0);
}

export async function saveUserData(userId: string, data: UserData): Promise<void> {
  await ensureSchema();
  await db()`
    INSERT INTO equidy_user_data (user_id, portfolio, chats, settings, client_updated_at, updated_at)
    VALUES (${userId}, ${JSON.stringify(data.portfolio)}::jsonb, ${JSON.stringify(data.chats)}::jsonb, ${JSON.stringify(data.settings)}::jsonb, ${Math.round(data.updatedAt)}, now())
    ON CONFLICT (user_id) DO UPDATE SET portfolio = EXCLUDED.portfolio, chats = EXCLUDED.chats, settings = EXCLUDED.settings,
      client_updated_at = EXCLUDED.client_updated_at, updated_at = now()`;
}

export async function deleteUserData(userId: string): Promise<void> {
  if (!syncEnabled()) return;
  await ensureSchema();
  await db()`DELETE FROM equidy_user_data WHERE user_id = ${userId}`;
}
