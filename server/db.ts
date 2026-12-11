import { neon } from "@neondatabase/serverless";
import pg from "pg";
import { getEnv } from "./env.js";

// Postgres through one tagged-template interface.
// Supabase connection strings use a standard Postgres connection (use Supabase's transaction pooler URL).
// Anything else uses Neon's HTTP driver (e.g. a free Neon database added from Vercel → Storage).
// Enabled when DATABASE_URL (or POSTGRES_URL, set by Vercel's Postgres integrations) is present.
// Tables are created automatically on first use.

type Sql = ReturnType<typeof neon>;
let client: { url: string; sql: Sql } | null = null;

const dbUrl = () => getEnv("DATABASE_URL") ?? getEnv("POSTGRES_URL");
export const dbEnabled = () => !!dbUrl();

export const usesStandardPostgres = (url: string) => /\.supabase\.(co|com)\b/i.test(url);

/** Turns a tagged template's text parts into a parameterised statement ($1, $2, …). */
export function toStatement(strings: readonly string[]): string {
  return strings.reduce((text, part, i) => `${text}$${i}${part}`);
}

/** TLS options for standard Postgres: certificates are always verified; DATABASE_CA adds a custom CA (Supabase may need it). */
export function sslOptions(ca: string | undefined): { ca?: string; rejectUnauthorized: true } {
  return ca ? { ca: ca.replace(/\\n/g, "\n"), rejectUnauthorized: true } : { rejectUnauthorized: true };
}

function standardPostgres(url: string): Sql {
  const ca = getEnv("DATABASE_CA");
  // One connection per serverless instance: the provider's pooler handles sharing.
  const pool = new pg.Pool({
    connectionString: url,
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 8_000,
    statement_timeout: 8_000,
    query_timeout: 8_000,
    ssl: sslOptions(ca),
  });
  // Idle clients can be dropped by the pooler; without a listener Node treats the event as an uncaught exception.
  pool.on("error", (err) => console.error("[equidy] postgres pool error:", err.message));
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) => (await pool.query(toStatement(strings), values)).rows;
  return run as unknown as Sql;
}

/** The tagged-template SQL function. Values are always sent as parameters, never interpolated. */
export function db(): Sql {
  const url = dbUrl();
  if (!url) throw new Error("No database configured (set DATABASE_URL).");
  if (client?.url !== url) client = { url, sql: usesStandardPostgres(url) ? standardPostgres(url) : neon(url) };
  return client.sql;
}

let schema: Promise<void> | null = null;

/** Creates Equidy's data tables (users are created separately by accounts.ts). */
export function ensureSchema(): Promise<void> {
  schema ??= (async () => {
    const sql = db();
    await sql`
      CREATE TABLE IF NOT EXISTS equidy_user_data (
        user_id TEXT PRIMARY KEY,
        portfolio JSONB NOT NULL DEFAULT '{}'::jsonb,
        chats JSONB NOT NULL DEFAULT '[]'::jsonb,
        settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        client_updated_at BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
    await sql`
      CREATE TABLE IF NOT EXISTS equidy_market_cache (
        key TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
  })().catch((e) => {
    schema = null;
    throw e;
  });
  return schema;
}

let revisionColumns: Promise<void> | null = null;

/** Adds the save-revision columns to tables created before them. Only loading and saving need them. */
export function ensureRevisionColumns(): Promise<void> {
  revisionColumns ??= (async () => {
    await ensureSchema();
    const sql = db();
    await sql`ALTER TABLE equidy_user_data ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 0`;
    await sql`ALTER TABLE equidy_user_data ADD COLUMN IF NOT EXISTS last_writer TEXT`;
  })().catch((e) => {
    revisionColumns = null;
    throw e;
  });
  return revisionColumns;
}
