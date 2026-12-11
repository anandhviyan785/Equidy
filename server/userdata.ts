import { db, dbEnabled, ensureRevisionColumns, ensureSchema } from "./db.js";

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
  /** Server save counter, so a stale copy can't replace a newer one. */
  revision?: number;
  /** The tab that saved last. */
  writer?: string | null;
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

export interface SaveBase {
  /** The cloud revision the browser's copy was built on. */
  revision: number;
  /** Identifies the tab that is saving. */
  writer: string | null;
}

/** Older cached clients send no revision and are saved unconditionally. */
export function parseSaveBase(input: unknown): SaveBase | null {
  if (!isObject(input) || typeof input.baseRevision !== "number" || !Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0) return null;
  const writer = typeof input.writer === "string" && input.writer.length > 0 && input.writer.length <= 64 ? cleanText(input.writer) : null;
  return { revision: input.baseRevision, writer };
}

function assertWithinLimit(items: unknown[], max: number, label: string): void {
  if (items.length > max) throw new DataError(`You have more than ${max} ${label}. Delete some and try again.`, 413);
}

/** A save replaces the whole document, so a missing or non-JSON body must not read as an empty one. */
export function assertCompleteDocument(input: unknown): void {
  if (!isObject(input) || !isObject(input.portfolio) || !Array.isArray(input.chats)) throw new DataError("Incomplete save: nothing was changed.");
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
  revision: number | string;
  last_writer?: string | null;
}

export async function loadUserData(userId: string): Promise<UserData | null> {
  await ensureRevisionColumns();
  const [row] = (await db()`SELECT portfolio, chats, settings, client_updated_at, revision, last_writer FROM equidy_user_data WHERE user_id = ${userId}`) as Row[];
  if (!row) return null;
  return { portfolio: row.portfolio, chats: row.chats, settings: row.settings, updatedAt: Number(row.client_updated_at) || 0, revision: Number(row.revision) || 0, writer: row.last_writer ?? null };
}

// Matches the browser's starting watchlist (src/store), which the first sign-in uploads untouched.
const DEFAULT_WATCH = ["TSLA", "AMZN", "META", "V", "XOM", "BTC"];

/** True for holdings, conversations or a watchlist the person changed. */
export function isOwnWork(data: UserData): boolean {
  const watchlist = data.portfolio?.watchlist ?? [];
  const customised = watchlist.length > 0 && watchlist.join() !== DEFAULT_WATCH.join();
  return (data.portfolio?.holdings?.length ?? 0) > 0 || (data.chats?.length ?? 0) > 0 || customised;
}

/**
 * True when this identity has work of its own. A bare record doesn't count: the first sign-in syncs one even
 * when empty. False without a database.
 */
export async function hasUserData(userId: string): Promise<boolean> {
  const data = syncEnabled() ? await loadUserData(userId) : null;
  return !!data && isOwnWork(data);
}

/**
 * Saves the document and returns its new revision. With a base, the save is refused (412) when someone else saved
 * since that revision. The tab that saved last may always save again, so a lost response isn't a false conflict.
 */
export async function saveUserData(userId: string, data: UserData, base: SaveBase | null = null): Promise<number> {
  await ensureRevisionColumns();
  const expected = base?.revision ?? null;
  const writer = base?.writer ?? null;
  const rows = (await db()`
    INSERT INTO equidy_user_data (user_id, portfolio, chats, settings, client_updated_at, updated_at, revision, last_writer)
    VALUES (${userId}, ${JSON.stringify(data.portfolio)}::jsonb, ${JSON.stringify(data.chats)}::jsonb, ${JSON.stringify(data.settings)}::jsonb, ${Math.round(data.updatedAt)}, now(), 1, ${writer})
    ON CONFLICT (user_id) DO UPDATE SET portfolio = EXCLUDED.portfolio, chats = EXCLUDED.chats, settings = EXCLUDED.settings,
      client_updated_at = EXCLUDED.client_updated_at, updated_at = now(), revision = equidy_user_data.revision + 1, last_writer = EXCLUDED.last_writer
      WHERE ${expected}::bigint IS NULL OR equidy_user_data.revision = ${expected}::bigint OR equidy_user_data.last_writer = ${writer}::text
    RETURNING revision`) as { revision: number | string }[];
  if (!rows.length) throw new DataError("Your data was changed on another device or tab. Reload this page to get the latest. Changes made here since then aren't saved.", 412);
  return Number(rows[0].revision);
}

export async function deleteUserData(userId: string): Promise<void> {
  if (!syncEnabled()) return;
  await ensureSchema();
  await db()`DELETE FROM equidy_user_data WHERE user_id = ${userId}`;
}
