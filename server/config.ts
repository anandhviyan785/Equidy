import { z } from "zod";
import { getEnv } from "./env.js";

// Schema for server environment variables, checked once at startup.
// Every service is optional, but a value that is set must be well formed, and production needs a strong SESSION_SECRET.
// Errors name the variable only, never its value.

export const MIN_SESSION_SECRET_LENGTH = 32;

const url = z.string().url("must be a full URL, e.g. https://example.com");
const optionalUrl = url.optional();
const postgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\//, "must be a postgres:// connection string")
  .optional();

const envSchema = z.object({
  APP_URL: optionalUrl,
  DATABASE_URL: postgresUrl,
  POSTGRES_URL: postgresUrl,
  UPSTASH_REDIS_REST_URL: optionalUrl,
  KV_REST_API_URL: optionalUrl,
  VITE_POSTHOG_HOST: optionalUrl,
  SENTRY_DSN: optionalUrl,
  PORT: z.string().regex(/^\d{1,5}$/, "must be a port number").optional(),
  EMAIL_FROM: z.string().max(200).optional(),
});

/** Variables that only work as a pair; one without the other leaves that feature off. */
const PAIRS: [string, string][] = [
  ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
  ["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET"],
  ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"],
  ["CLERK_SECRET_KEY", "VITE_CLERK_PUBLISHABLE_KEY"],
];

export interface EnvCheck {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

type Lookup = (name: string) => string | undefined;

export function checkEnv(lookup: Lookup = getEnv, production = isProduction()): EnvCheck {
  const values = Object.fromEntries(Object.keys(envSchema.shape).map((k) => [k, lookup(k)]));
  const parsed = envSchema.safeParse(values);
  const errors = parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`);
  const secret = lookup("SESSION_SECRET");
  if (production && !secret) errors.push("SESSION_SECRET is required in production");
  else if (production && secret && secret.length < MIN_SESSION_SECRET_LENGTH) {
    errors.push(`SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters in production (use \`openssl rand -hex 32\`)`);
  }
  const warnings = PAIRS.filter(([a, b]) => !!lookup(a) !== !!lookup(b)).map(([a, b]) => `${a} and ${b} must both be set; that feature stays off`);
  return { ok: errors.length === 0, errors, warnings };
}

export function isProduction(): boolean {
  return process.env.NODE_ENV === "production" || !!process.env.VERCEL;
}

let cached: EnvCheck | null = null;

/** The startup check, computed once per process and logged clearly. */
export function envStatus(): EnvCheck {
  if (cached) return cached;
  cached = checkEnv();
  for (const w of cached.warnings) console.warn(`[equidy] config warning: ${w}`);
  for (const e of cached.errors) console.error(`[equidy] config error: ${e}`);
  return cached;
}
