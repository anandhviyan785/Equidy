import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const generateText = vi.fn(async () => ({ text: "Market Outlook", finish: "end" }));
vi.mock("../server/ai.js", async (load) => ({ ...(await load<object>()), generateText, PROVIDER: "claude" }));

let server: Server;
beforeAll(async () => {
  vi.stubEnv("TITLE_DAILY_LIMIT", "1");
  const { app } = await import("../server/app.js");
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
});
afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
});

describe("POST /api/title", () => {
  it("stops calling the AI once the daily title limit is reached", async () => {
    // Arrange
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/title`;
    const post = () =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "How are markets doing?" }] }),
      });

    // Act
    const first = await post();
    const second = await post();

    // Assert
    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(generateText).toHaveBeenCalledTimes(1);
  });
});
