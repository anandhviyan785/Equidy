import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

// In-memory stand-in for the Postgres HTTP driver, covering the three queries accounts.ts runs.
vi.mock("@neondatabase/serverless", () => {
  const users: Record<string, unknown>[] = [];
  return {
    neon: () => async (strings: TemplateStringsArray, ...v: unknown[]) => {
      const q = strings.join("?");
      if (q.includes("CREATE TABLE")) return [];
      if (q.includes("INSERT INTO")) {
        if (users.some((u) => u.email === v[1])) return [];
        const row = { id: v[0], email: v[1], name: v[2], password_hash: v[3] };
        users.push(row);
        return [{ id: row.id, email: row.email, name: row.name }];
      }
      if (q.includes("DELETE")) { const i = users.findIndex((u) => u.id === v[0]); if (i >= 0) users.splice(i, 1); return []; }
      if (q.includes("SELECT")) return users.filter((u) => u.email === v[0]);
      throw new Error("unexpected query " + q);
    },
  };
});

let server: Server;
let base = "";

beforeAll(async () => {
  process.env.DATABASE_URL = "postgres://test";
  process.env.SESSION_SECRET = "test-secret";
  const { app } = await import("../server/app.js");
  server = app.listen(0);
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const post = (path: string, body: object, cookie = "") =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });

describe("email accounts", () => {
  it("reports accounts as enabled", async () => {
    const j = await (await fetch(base + "/api/auth/session")).json();
    expect(j.accounts).toBe(true);
    expect(j.user).toBeNull();
  });

  it("validates input", async () => {
    expect((await post("/api/auth/signup", { name: "A", email: "bad", password: "longenough" })).status).toBe(400);
    expect((await post("/api/auth/signup", { name: "A", email: "a@b.co", password: "short" })).status).toBe(400);
  });

  it("signs up, rejects duplicates, signs in and keeps a session", async () => {
    const res = await post("/api/auth/signup", { name: "Ada", email: "Ada@Example.com", password: "correct horse" });
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    expect((await res.json()).user).toMatchObject({ name: "Ada", email: "ada@example.com", provider: "email" });

    expect((await post("/api/auth/signup", { name: "Ada", email: "ada@example.com", password: "another one" })).status).toBe(409);
    expect((await post("/api/auth/signin", { email: "ada@example.com", password: "wrong password" })).status).toBe(401);
    expect((await post("/api/auth/signin", { email: "nobody@example.com", password: "whatever1" })).status).toBe(401);

    const ok = await post("/api/auth/signin", { email: "ADA@example.com ", password: "correct horse" });
    expect(ok.status).toBe(200);

    const session = await (await fetch(base + "/api/auth/session", { headers: { cookie } })).json();
    expect(session.user.email).toBe("ada@example.com");
  });

  it("requires sign-in for chat once accounts are enabled", async () => {
    expect((await post("/api/chat", { messages: [{ role: "user", content: "hi" }] })).status).toBe(401);
  });

  it("stores only a salted hash", async () => {
    const { neon } = await import("@neondatabase/serverless");
    const sql = neon("x") as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<{ password_hash: string }[]>;
    const rows = await sql(Object.assign(["SELECT ", ""], { raw: [] }) as unknown as TemplateStringsArray, "ada@example.com");
    expect(rows[0].password_hash).toMatch(/^scrypt:/);
    expect(rows[0].password_hash).not.toContain("correct horse");
  });
});

describe("account deletion", () => {
  it("deletes the signed-in account so it can no longer sign in", async () => {
    const res = await post("/api/auth/signup", { name: "Del", email: "del@example.com", password: "password123" });
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    expect((await post("/api/auth/delete", {})).status).toBe(401);
    expect((await post("/api/auth/delete", {}, cookie)).status).toBe(200);
    expect((await post("/api/auth/signin", { email: "del@example.com", password: "password123" })).status).toBe(401);
  });
});

describe("per-account sign-in limit", () => {
  const signin = (password: string, ip: string, cookie = "") =>
    fetch(base + "/api/auth/signin", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": ip, cookie }, body: JSON.stringify({ email: "owner@example.com", password }) });

  it("blocks strangers guessing from many addresses without locking out the owner's own browser", async () => {
    const res = await post("/api/auth/signup", { name: "Owner", email: "owner@example.com", password: "password123" });
    const device = res.headers.getSetCookie().find((c) => c.startsWith("equidy_device="))!.split(";")[0];
    expect(device).toBeTruthy();
    for (let i = 0; i < 20; i++) await signin("wrong password", `10.0.0.${i}`);
    expect((await signin("password123", "10.0.1.1")).status).toBe(429);
    expect((await signin("password123", "10.0.1.2", "equidy_device=forged")).status).toBe(429);
    expect((await signin("password123", "10.0.1.3", device)).status).toBe(200);
  });
});
