// The visitor's own address behind Cloudflare (release plan S1.4, 2026-12-06).
//
// Production is reached through Cloudflare and then Railway's proxy, so the address Express sees
// with `trust proxy 1` is a Cloudflare edge, shared by many visitors and changing between requests:
// the per-person limits (PIN tries, sign-ins, PDFs, writes) became a few limits shared by everyone,
// and the activity log stored Cloudflare's addresses. Cloudflare puts the visitor's address in
// CF-Connecting-IP on every request it forwards, overwriting any value the visitor sent; the header
// is believed only when the request reached Railway from one of Cloudflare's published ranges, so a
// visitor who calls the app directly (the dev site, or production's railway.app address) cannot
// choose their own address with it.
const net = require("net");

// https://www.cloudflare.com/ips-v4 and /ips-v6, read 2026-12-06. They change rarely; a range missing
// here only means a visitor arriving through it is counted by Cloudflare's address, as before.
const CLOUDFLARE_V4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22"
];
const CLOUDFLARE_V6 = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32"
];

const cloudflare = new net.BlockList();
for (const range of CLOUDFLARE_V4) {
  const [address, prefix] = range.split("/");
  cloudflare.addSubnet(address, Number(prefix), "ipv4");
}
for (const range of CLOUDFLARE_V6) {
  const [address, prefix] = range.split("/");
  cloudflare.addSubnet(address, Number(prefix), "ipv6");
}

function plainAddress(ip) {
  const text = String(ip || "").trim();
  // An IPv4 address carried in IPv6 form (::ffff:162.158.1.1).
  return text.startsWith("::ffff:") && net.isIPv4(text.slice(7)) ? text.slice(7) : text;
}

function isCloudflare(ip) {
  const address = plainAddress(ip);
  const family = net.isIP(address);
  if (!family) return false;
  return cloudflare.check(address, family === 6 ? "ipv6" : "ipv4");
}

/** The visitor's address: CF-Connecting-IP when Cloudflare forwarded the request, else Express's req.ip. */
function clientAddress(req) {
  const peer = req.ip;
  if (!isCloudflare(peer)) return peer;
  const forwarded = String((req.headers && req.headers["cf-connecting-ip"]) || "").trim();
  return net.isIP(forwarded) ? forwarded : peer;
}

/** Puts the visitor's address in req.ip for everything after it (limits, logs, audit). */
function useClientAddress(req, res, next) {
  const address = clientAddress(req);
  if (address && address !== req.ip) {
    Object.defineProperty(req, "ip", { value: address, configurable: true, enumerable: true, writable: true });
  }
  next();
}

module.exports = { useClientAddress, clientAddress, isCloudflare, CLOUDFLARE_V4, CLOUDFLARE_V6 };
