import type { NextFunction, Request, Response } from "express";
import helmet from "helmet";
import { appUrl } from "./env.js";

// Security headers and cross-site request checks shared by the Vercel function and the standalone server.
// The same Content-Security-Policy is set on the static site in vercel.json (a test keeps the two in step).

export const CSP_DIRECTIVES: Record<string, string[]> = {
  "default-src": ["'self'"],
  "script-src": ["'self'", "https://va.vercel-scripts.com", "https://*.clerk.accounts.dev", "https://*.equidy.website", "https://challenges.cloudflare.com", "https://us-assets.i.posthog.com", "https://eu-assets.i.posthog.com"],
  "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
  "font-src": ["'self'", "data:", "https://fonts.gstatic.com"],
  "img-src": ["'self'", "data:", "blob:", "https:"],
  "connect-src": [
    "'self'",
    "https://va.vercel-scripts.com",
    "https://*.ingest.sentry.io",
    "https://*.ingest.us.sentry.io",
    "https://*.ingest.de.sentry.io",
    "https://us.i.posthog.com",
    "https://eu.i.posthog.com",
    "https://us-assets.i.posthog.com",
    "https://eu-assets.i.posthog.com",
    "https://*.clerk.accounts.dev",
    "https://*.equidy.website",
    "https://api.clerk.com",
  ],
  "worker-src": ["'self'", "blob:"],
  "frame-src": ["https://challenges.cloudflare.com", "https://*.clerk.accounts.dev"],
  "manifest-src": ["'self'"],
  "media-src": ["'self'", "blob:"],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
  "form-action": ["'self'", "https://accounts.google.com", "https://login.microsoftonline.com", "https://appleid.apple.com"],
  "frame-ancestors": ["'none'"],
  "upgrade-insecure-requests": [],
};

export const CSP = Object.entries(CSP_DIRECTIVES)
  .map(([k, v]) => [k, ...v].join(" "))
  .join("; ");

export const PERMISSIONS_POLICY = "camera=(), geolocation=(), payment=(), usb=(), microphone=(self)";
const HSTS_MAX_AGE_SECONDS = 63_072_000; // two years

export const securityHeaders = [
  helmet({
    contentSecurityPolicy: { useDefaults: false, directives: CSP_DIRECTIVES },
    strictTransportSecurity: { maxAge: HSTS_MAX_AGE_SECONDS, includeSubDomains: true },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    frameguard: { action: "deny" },
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    crossOriginEmbedderPolicy: false,
  }),
  (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Permissions-Policy", PERMISSIONS_POLICY);
    next();
  },
];

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// Apple returns from sign-in with a cross-site form POST; the OAuth state cookie check protects that route instead.
const CROSS_SITE_ALLOWED = [/^\/api\/auth\/apple\/callback$/];

function hostOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Hosts a same-site request may come from: the request's own host and the configured app URL (with and without www). */
function allowedHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  const add = (h: string | null | undefined) => {
    if (!h) return;
    const host = h.toLowerCase();
    hosts.add(host);
    hosts.add(host.startsWith("www.") ? host.slice(4) : `www.${host}`);
  };
  add(req.get("x-forwarded-host")?.split(",")[0]?.trim());
  add(req.get("host"));
  add(hostOf(appUrl()));
  return hosts;
}

/**
 * CSRF defence in depth on top of SameSite=Lax cookies: state-changing API requests must come from this site.
 * Browsers send Origin on cross-origin POSTs and Sec-Fetch-Site on all modern requests.
 */
export function rejectCrossSite(req: Request, res: Response, next: NextFunction) {
  if (!UNSAFE_METHODS.has(req.method) || CROSS_SITE_ALLOWED.some((r) => r.test(`${req.baseUrl}${req.path}`))) return next();
  const fetchSite = req.get("sec-fetch-site");
  const origin = req.get("origin");
  const originHost = origin && origin !== "null" ? hostOf(origin) : null;
  const crossSite = fetchSite === "cross-site" || origin === "null" || (origin !== undefined && (!originHost || !allowedHosts(req).has(originHost)));
  if (crossSite) return void res.status(403).json({ error: "This request must come from the Equidy site." });
  next();
}
