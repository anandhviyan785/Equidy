import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/api", () => ({ api: async () => Promise.reject(new Error("timeout")) }));
vi.mock("../src/lib/ai", () => ({ aiStatus: async () => ({ online: true, ai: true, services: { sync: true } }) }));
let cleanup: undefined | (() => void);
vi.mock("react", async (load) => ({ ...(await load<object>()), useEffect: (fn: () => () => void) => (cleanup = fn()) }));

import { syncError, useCloudSync } from "../src/lib/sync";

describe("sync errors", () => {
  it("warns that changes won't be saved when the cloud copy can't be loaded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    useCloudSync({ id: "email:1", provider: "email", name: "Ada", email: null, avatar: null });
    await vi.waitFor(() => expect(syncError()).toContain("won't reach your account"));
    cleanup?.();
    vi.restoreAllMocks();
  });
});
