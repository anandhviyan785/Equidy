import { describe, expect, it } from "vitest";
import { ipKey } from "../server/ipKey";

describe("ipKey", () => {
  it("keeps IPv4 addresses whole", () => {
    expect(ipKey("203.0.113.9")).toBe("203.0.113.9");
  });

  it("treats IPv4-mapped IPv6 as the IPv4 address", () => {
    expect(ipKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
  });

  it("unwraps the hex form of IPv4-mapped IPv6 to the same key as the dotted form", () => {
    expect(ipKey("::ffff:cb00:7109")).toBe("203.0.113.9");
    expect(ipKey("::ffff:102:304")).toBe("1.2.3.4");
  });

  it("groups addresses in the same IPv6 /64 together", () => {
    expect(ipKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(ipKey("2001:0db8:0001:0002::1"));
    expect(ipKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
  });

  it("separates different /64 prefixes and handles compressed forms", () => {
    expect(ipKey("2001:db8:1:3::1")).not.toBe(ipKey("2001:db8:1:2::1"));
    expect(ipKey("::1")).toBe("0:0:0:0::/64");
    expect(ipKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
  });

  it("falls back for a missing address", () => {
    expect(ipKey(undefined)).toBe("unknown");
  });
});
