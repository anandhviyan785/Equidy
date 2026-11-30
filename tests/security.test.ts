import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { checkEnv } from "../server/config";
import { CSP, PERMISSIONS_POLICY } from "../server/security";
import { accountBody, chatBody, parseBody } from "../server/schemas";
import { Markdown } from "../src/components/Markdown";

const STRONG_SECRET = "a".repeat(64);
const env = (vars: Record<string, string>) => (name: string) => vars[name];

describe("environment schema", () => {
  it("accepts an empty development environment", () => {
    expect(checkEnv(env({}), false).ok).toBe(true);
  });

  it("requires a SESSION_SECRET in production", () => {
    const r = checkEnv(env({}), true);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/SESSION_SECRET is required/);
  });

  it("rejects a short SESSION_SECRET in production", () => {
    expect(checkEnv(env({ SESSION_SECRET: "short" }), true).ok).toBe(false);
    expect(checkEnv(env({ SESSION_SECRET: STRONG_SECRET }), true).ok).toBe(true);
  });

  it("rejects malformed URLs without echoing their values", () => {
    const r = checkEnv(env({ SESSION_SECRET: STRONG_SECRET, APP_URL: "equidy-secret-value", DATABASE_URL: "mysql://x" }), true);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.startsWith("APP_URL"))).toBe(true);
    expect(r.errors.some((e) => e.startsWith("DATABASE_URL"))).toBe(true);
    expect(r.errors.join()).not.toContain("equidy-secret-value");
  });

  it("warns when only half of a credential pair is set", () => {
    const r = checkEnv(env({ GOOGLE_CLIENT_ID: "id" }), false);
    expect(r.ok).toBe(true);
    expect(r.warnings.join()).toMatch(/GOOGLE_CLIENT_SECRET/);
  });
});

describe("request schemas", () => {
  it("accepts a normal chat body and rejects bad roles and oversized input", () => {
    expect(parseBody(chatBody, { messages: [{ role: "user", content: "hi" }], context: "x", symbols: ["AAPL"] })).not.toBeNull();
    expect(parseBody(chatBody, { messages: [{ role: "system", content: "hi" }] })).toBeNull();
    expect(parseBody(chatBody, { messages: [] })).toBeNull();
    const long = Array.from({ length: 600 }, (_, i) => ({ role: "user" as const, content: String(i) }));
    expect(parseBody(chatBody, { messages: long })?.messages).toHaveLength(500);
    expect(parseBody(chatBody, { messages: long })?.messages.at(-1)?.content).toBe("599");
    expect(parseBody(chatBody, { messages: [{ role: "user", content: "x".repeat(100_001) }] })).toBeNull();
    expect(parseBody(chatBody, "nope")).toBeNull();
  });

  it("rejects non-string account fields", () => {
    expect(parseBody(accountBody, { email: "a@b.co", password: "12345678" })).not.toBeNull();
    expect(parseBody(accountBody, { email: { $ne: 1 }, password: "x" })).toBeNull();
  });
});

describe("Markdown rendering", () => {
  it("never renders raw HTML or javascript: links from model output", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: '<img src=x onerror="alert(1)"><script>alert(1)</script> [click](javascript:alert(1))' }));
    expect(html).not.toMatch(/<script|<img|onerror=|href="javascript:/i);
  });
});

describe("vercel.json headers", () => {
  const config = JSON.parse(fs.readFileSync("vercel.json", "utf8")) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
  const all = config.headers.find((h) => h.source === "/(.*)")?.headers ?? [];
  const get = (key: string) => all.find((h) => h.key === key)?.value;

  it("matches the CSP the Express server sends", () => {
    expect(get("Content-Security-Policy")).toBe(CSP);
    expect(get("Permissions-Policy")).toBe(PERMISSIONS_POLICY);
  });

  it("sets the standard hardening headers", () => {
    expect(get("Strict-Transport-Security")).toMatch(/max-age=\d+/);
    expect(get("X-Content-Type-Options")).toBe("nosniff");
    expect(get("X-Frame-Options")).toBe("DENY");
    expect(get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(CSP).toMatch(/frame-ancestors 'none'/);
    expect(CSP).toMatch(/object-src 'none'/);
  });
});

describe("API security middleware", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    vi.resetModules();
    process.env.SESSION_SECRET = STRONG_SECRET;
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    const { app } = await import("../server/app");
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const post = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}", redirect: "manual", signal: AbortSignal.timeout(5000) });

  it("sends security headers on API responses", async () => {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) });
    const compact = (v: string | null) => (v ?? "").replace(/;\s*/g, ";");
    expect(compact(res.headers.get("content-security-policy"))).toBe(compact(CSP));
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("permissions-policy")).toBe(PERMISSIONS_POLICY);
    expect(res.headers.get("x-powered-by")).toBeNull();
  });

  it("blocks state-changing requests from another site", async () => {
    expect((await post("/api/auth/logout", { Origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/api/auth/logout", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post("/api/auth/logout", { Origin: "null" })).status).toBe(403);
  });

  it("allows same-site requests and non-browser clients", async () => {
    const host = new URL(base).host;
    expect((await post("/api/auth/logout", { Origin: `http://${host}`, "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await post("/api/auth/logout")).status).toBe(200);
  });

  it("still lets Apple's cross-site sign-in callback through", async () => {
    const res = await post("/api/auth/apple/callback", { Origin: "https://appleid.apple.com", "Sec-Fetch-Site": "cross-site" });
    expect(res.status).not.toBe(403);
  });
});
