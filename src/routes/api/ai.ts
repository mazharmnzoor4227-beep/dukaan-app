import { lookup } from "node:dns/promises";
import { createFileRoute } from "@tanstack/react-router";

const MAX_BODY = 300_000;
const MAX_RESPONSE = 1_000_000;
const ALLOWED_HEADERS = new Set([
  "content-type",
  "authorization",
  "x-goog-api-key",
  "http-referer",
  "x-title",
]);

function isPrivateIp(ip: string): boolean {
  const n = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (n.includes(":")) {
    if (n === "::1" || n === "::") return true;
    if (n.startsWith("fe80:")) return true;
    if (n.startsWith("fc") || n.startsWith("fd")) return true;
    if (n.startsWith("::ffff:")) return isPrivateIp(n.slice(7));
    return false;
  }
  const parts = n.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid provider URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Unsupported URL");
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    throw new Error("That address cannot be called from the server");
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
    if (isPrivateIp(host)) throw new Error("That address cannot be called from the server");
    if (url.protocol !== "https:") throw new Error("Only https:// endpoints can be proxied");
    return url;
  }
  if (url.protocol !== "https:") throw new Error("Only https:// endpoints can be proxied");
  const addrs = await lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    throw new Error("That address cannot be called from the server");
  }
  return url;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export const Route = createFileRoute("/api/ai")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let payload: { url?: string; headers?: Record<string, string>; body?: unknown };
        try {
          const text = await request.text();
          if (text.length > MAX_BODY) return json({ error: { message: "Request is too large" } }, 413);
          payload = JSON.parse(text);
        } catch {
          return json({ error: { message: "Invalid request" } }, 400);
        }
        if (!payload || typeof payload.url !== "string" || !payload.body || typeof payload.body !== "object") {
          return json({ error: { message: "Invalid request" } }, 400);
        }
        let target: URL;
        try {
          target = await assertPublicUrl(payload.url);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Blocked URL";
          return json({ error: { message }, direct: true }, 400);
        }
        const headers = new Headers();
        const incoming = payload.headers || {};
        for (const [key, value] of Object.entries(incoming)) {
          if (typeof value !== "string") continue;
          if (!ALLOWED_HEADERS.has(key.toLowerCase())) continue;
          if (value.length > 8000) continue;
          headers.set(key, value);
        }
        if (!headers.has("content-type")) headers.set("content-type", "application/json");
        try {
          const upstream = await fetch(target, {
            method: "POST",
            headers,
            body: JSON.stringify(payload.body),
            redirect: "error",
            signal: AbortSignal.timeout(45000),
          });
          const buf = await upstream.arrayBuffer();
          if (buf.byteLength > MAX_RESPONSE) {
            return json({ error: { message: "The provider response was too large" } }, 502);
          }
          const type = upstream.headers.get("content-type") || "application/json";
          return new Response(buf, {
            status: upstream.status,
            headers: { "content-type": type, "cache-control": "no-store" },
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Provider request failed";
          return json({ error: { message } }, 502);
        }
      },
    },
  },
});
