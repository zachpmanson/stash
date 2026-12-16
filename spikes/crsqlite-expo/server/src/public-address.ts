import ipaddr from "ipaddr.js";

const GLOBAL_V6 = ipaddr.IPv6.parseCIDR("2000::/3");
const RESERVED_V6 = ["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"].map(cidr => ipaddr.IPv6.parseCIDR(cidr));
const RESERVED_V4 = ["192.0.0.0/24", "192.88.99.0/24"].map(cidr => ipaddr.IPv4.parseCIDR(cidr));

// Both pinned server fetches and literal IPs in reader links must exclude
// private, reserved, mapped/translated and tunnel addresses.
export function publicAddress(value: string): boolean {
  if (!ipaddr.isValid(value) || value.includes("%")) return false;
  const address = ipaddr.parse(value);
  if (address.range() !== "unicast") return false;
  if (address.kind() === "ipv6") {
    return address.match(GLOBAL_V6) && !RESERVED_V6.some(cidr => address.match(cidr));
  }
  return !RESERVED_V4.some(cidr => address.match(cidr));
}
