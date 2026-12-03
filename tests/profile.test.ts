import { describe, expect, it } from "vitest";
import { profileAfterSignIn } from "../src/lib/adopt";

const user = { name: "Provider Name", email: "p@example.com" };

describe("profileAfterSignIn", () => {
  it("keeps edits when the same account signs in again", () => {
    expect(profileAfterSignIn({ name: "Ada", email: "ada@work.example" }, user, true)).toEqual({ name: "Ada", email: "ada@work.example" });
  });
  it("fills blanks from the account", () => {
    expect(profileAfterSignIn({ name: "", email: "" }, user, true)).toEqual(user);
  });
  it("never carries another account's details over", () => {
    expect(profileAfterSignIn({ name: "Ada", email: "ada@work.example" }, { name: "Bob", email: null }, false)).toEqual({ name: "Bob", email: "" });
  });
});
