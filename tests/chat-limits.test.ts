import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const streamChat = vi.fn(async (_request: { input: { role: string; content: string }[] }) => "completed" as const);
vi.mock("../server/ai.js", async (load) => ({ ...(await load<object>()), streamChat, PROVIDER: "claude" }));
vi.mock("../server/newsSearch.js", () => ({ latestNewsContext: async () => "" }));

let server: Server;
beforeAll(async () => {
  vi.stubEnv("CHAT_DAILY_LIMIT_GLOBAL", "2");
  const { app } = await import("../server/app.js");
  server = app.listen(0);
});
afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
});

const chat = async (messages: { role: string; content: string }[]) => {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages }),
  });
  await res.text();
  return res.status;
};

describe("limits on what /api/chat can spend", () => {
  it("drops the oldest messages once the history gets too long", async () => {
    const history = Array.from({ length: 29 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x".repeat(20_000) }));
    history[28] = { role: "user", content: "newest question" };

    expect(await chat(history)).toBe(200);

    const sent = streamChat.mock.calls[0][0].input;
    expect(sent.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(120_000);
    expect(sent.at(-1)?.content).toBe("newest question");
    expect(sent[0].role).toBe("user");
  });

  it("has a daily ceiling across all visitors", async () => {
    expect(await chat([{ role: "user", content: "hi" }])).toBe(200);
    expect(await chat([{ role: "user", content: "hi" }])).toBe(429);
  });
});
