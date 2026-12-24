import { beforeEach, describe, expect, it, vi } from "vitest";

const deleteUser = vi.fn();
vi.mock("@clerk/backend", () => ({ createClerkClient: () => ({ users: { deleteUser } }) }));

describe("deleteClerkUser", () => {
  beforeEach(() => {
    deleteUser.mockReset();
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_x");
  });

  it("treats an already-deleted Clerk user as success so a retry can finish", async () => {
    deleteUser.mockRejectedValue({ status: 404, errors: [{ code: "resource_not_found" }] });
    const { deleteClerkUser } = await import("../server/clerk");
    await expect(deleteClerkUser("user_1")).resolves.toBeUndefined();
  });

  it("still throws on other Clerk failures", async () => {
    deleteUser.mockRejectedValue({ status: 500 });
    const { deleteClerkUser } = await import("../server/clerk");
    await expect(deleteClerkUser("user_1")).rejects.toBeTruthy();
  });
});
