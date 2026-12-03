import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

const streamChat = vi.fn(async () => "completed" as const);
let release: () => void = () => {};
const lookup = vi.fn(() => new Promise<string>((r) => (release = () => r(""))));
vi.mock("../server/ai.js", async (load) => ({ ...(await load<object>()), streamChat, PROVIDER: "claude" }));
vi.mock("../server/newsSearch.js", () => ({ latestNewsContext: lookup }));

let server: http.Server;
beforeAll(async () => {
  const { app } = await import("../server/app.js");
  server = app.listen(0);
});
afterAll(() => server.close());

describe("POST /api/chat", () => {
  it("does not call the AI when the user leaves while context is still loading", async () => {
    const req = http.request({ port: (server.address() as AddressInfo).port, method: "POST", path: "/api/chat", headers: { "Content-Type": "application/json" } });
    req.on("error", () => {});
    req.end(JSON.stringify({ messages: [{ role: "user", content: "hi" }] }));
    await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
    req.destroy();
    await new Promise((r) => setTimeout(r, 100));
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(streamChat).not.toHaveBeenCalled();
  });
});
