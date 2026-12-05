import dns from "dns";
import net from "net";
import { initialConfig } from "@/config/server";

function isDisallowedIp(ip: string, allowLoopback: boolean): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map((n) => parseInt(n, 10));
    if (parts.length !== 4 || parts.some(Number.isNaN)) return true;
    const [a, b] = parts;
    // 0.0.0.0/8 ("this" network)
    if (a === 0) return true;
    // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 169 && b === 254) return true;
    // 127.0.0.0/8 (loopback)
    if (!allowLoopback && a === 127) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    // Link-local fe80::/10, AWS/GCP metadata fd00:ec2::254, unspecified ::
    if (lower === "::" || lower.startsWith("fe80:") || lower === "fd00:ec2::254") {
      return true;
    }
    if (!allowLoopback && (lower === "::1" || lower === "::ffff:127.0.0.1")) {
      return true;
    }
    return false;
  }

  return false;
}

export async function assertSafeHttpUrl(raw: string): Promise<URL> {
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("Only http/https URLs are allowed");
  }

  const hostLower = u.hostname.toLowerCase();
  if (hostLower === "metadata.google.internal" || hostLower.endsWith(".internal")) {
    throw new Error("Disallowed internal metadata hostname");
  }

  const allowLoopback = hostLower === (initialConfig.hostname || "").toLowerCase();

  if (net.isIP(u.hostname)) {
    if (isDisallowedIp(u.hostname, allowLoopback)) {
      throw new Error("Disallowed IP address");
    }
    return u;
  }

  if (!allowLoopback && (hostLower === "localhost" || hostLower.endsWith(".localhost"))) {
    throw new Error("Disallowed localhost target");
  }

  try {
    const records = await dns.promises.lookup(u.hostname, { all: true });
    for (const rec of records) {
      if (isDisallowedIp(rec.address, allowLoopback)) {
        throw new Error("Disallowed resolved IP address");
      }
    }
  } catch (err: any) {
    if (err?.message?.startsWith("Disallowed")) {
      throw err;
    }
    // If DNS lookup fails transiently, let the downstream HTTP client/FFmpeg handle it
  }

  return u;
}
