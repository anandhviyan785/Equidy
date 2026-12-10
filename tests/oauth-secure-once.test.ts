import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const originalCwd = process.cwd();
let dir = "";

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "equidy-secure-once-"));
  process.chdir(dir);
  for (const k of ["DATABASE_URL", "POSTGRES_URL", "VERCEL"]) delete process.env[k];
  process.env.EQUIDY_DEV_ACCOUNTS = "1";
  process.env.NODE_ENV = "test";
  process.env.SESSION_SECRET = "test-secret";
});
afterAll(() => {
  process.chdir(originalCwd);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("secureLinkedAccount", () => {
  it("replaces a pre-planted password on the first link only", async () => {
    const { createAccount, setPassword, verifyAccount } = await import("../server/accounts");
    const { secureLinkedAccount } = await import("../server/auth");
    const account = await createAccount({ name: "Ada", email: "ada@example.com", password: "planted password" });

    await secureLinkedAccount(account);
    await expect(verifyAccount({ email: "ada@example.com", password: "planted password" })).rejects.toThrow("Incorrect");

    await setPassword(account.id, "owners own password");
    await secureLinkedAccount(account);
    await expect(verifyAccount({ email: "ada@example.com", password: "owners own password" })).resolves.toMatchObject({ id: account.id });
  });
});
