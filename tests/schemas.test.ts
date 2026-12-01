import { describe, expect, it } from "vitest";
import { chatBody } from "../server/schemas";

describe("chatBody", () => {
  it("ignores an oversized message older than the kept window", () => {
    const old = { role: "user", content: "x".repeat(100_001) };
    const recent = Array.from({ length: 500 }, () => ({ role: "user", content: "hi" }));
    expect(chatBody.safeParse({ messages: [old, ...recent] }).success).toBe(true);
  });
  it("rejects an empty history", () => {
    expect(chatBody.safeParse({ messages: [] }).success).toBe(false);
  });
});
