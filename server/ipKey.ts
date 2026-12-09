import { isIPv6 } from "node:net";

/**
 * Rate-limit key for a client address. IPv4 stays whole; IPv6 is reduced to its /64 prefix,
 * because one host or household usually owns a whole /64 and could otherwise rotate addresses freely.
 */
export function ipKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  // Hex form of an IPv4-mapped address (::ffff:0102:0304) must unwrap too, or all such clients share the ::/64 bucket.
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  if (!isIPv6(ip)) return ip;
  const zone = ip.indexOf("%");
  const addr = zone === -1 ? ip : ip.slice(0, zone);
  const [head, tail = ""] = addr.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = addr.includes("::") && tail ? tail.split(":") : [];
  const groups = addr.includes("::")
    ? [...headParts, ...Array<string>(Math.max(0, 8 - headParts.length - tailParts.length)).fill("0"), ...tailParts]
    : headParts;
  const prefix = groups.slice(0, 4).map((g) => parseInt(g || "0", 16).toString(16));
  return `${prefix.join(":")}::/64`;
}
