import { lookup as dnsLookup, promises as dns, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 96],
] as const)
  blocked.addSubnet(net, prefix, "ipv6");

/** True for loopback, private, link-local (cloud metadata), CGNAT, multicast and reserved addresses, including IPv4-mapped IPv6. */
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return blocked.check(mapped[1]!, "ipv4");
  const family = isIP(ip);
  if (family === 0) return true;
  return blocked.check(ip, family === 4 ? "ipv4" : "ipv6");
}

export class UnsafeUrlError extends Error {}

/** Rejects tool URLs the proxy must never call. allowInsecure (dev/CI only) permits http and private hosts such as the bundled mock tools. */
export async function assertSafeUrl(raw: string, allowInsecure: boolean): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("url is not a valid URL");
  }
  if (url.username || url.password) throw new UnsafeUrlError("url must not contain credentials");
  if (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:")) throw new UnsafeUrlError("url must use https");
  if (allowInsecure) return url;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (addresses.length === 0) throw new UnsafeUrlError("url host does not resolve");
  if (addresses.some(isPrivateAddress)) throw new UnsafeUrlError("url must resolve to a public address");
  return url;
}

/**
 * A tool call that did not succeed. `ran` says what we know about the tool: "no" when it answered with an error or was
 * never reached, "unknown" when the request was sent and no usable answer came back, so it may have taken effect.
 */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly ran: "no" | "unknown",
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface CallOptions {
  allowInsecure: boolean;
  timeoutMs: number;
  headers?: Record<string, string>;
  /** Replies above this are cut off. */
  maxBytes?: number;
}

/**
 * POSTs JSON to a tool once and returns its JSON reply. Never retried: a tool call may not be idempotent. The
 * private-address check runs again inside DNS lookup at connect time, so a host that re-resolves to a private address
 * (DNS rebinding) is still refused. Redirects are not followed, so a credential never leaves for another host.
 */
export async function postTool(rawUrl: string, payload: unknown, o: CallOptions): Promise<{ status: number; body: unknown }> {
  let url: URL;
  try {
    url = await assertSafeUrl(rawUrl, o.allowInsecure);
  } catch (err) {
    throw new ToolError(err instanceof UnsafeUrlError ? err.message : "tool host could not be resolved", "no");
  }
  const body = JSON.stringify(payload);
  const maxBytes = o.maxBytes ?? 1024 * 1024;
  const lookup = ((
    hostname: string,
    options: object,
    cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void,
  ) =>
    dnsLookup(hostname, { ...options, all: true }, (err, list) => {
      if (err) return cb(err, []);
      if (!o.allowInsecure && list.some((a) => isPrivateAddress(a.address)))
        return cb(new UnsafeUrlError("resolved to a private address"), []);
      if ((options as { all?: boolean }).all) return cb(null, list);
      cb(null, list[0]!.address, list[0]!.family);
    })) as typeof dnsLookup;

  const client = url.protocol === "https:" ? https : http;
  const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    let settled = false;
    let connected = false;
    const fail = (err: ToolError) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      req.destroy();
      reject(err);
    };
    const req = client.request(
      url,
      {
        method: "POST",
        lookup,
        timeout: o.timeoutMs,
        headers: {
          ...o.headers,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "user-agent": "agent-permit/0.1",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) return fail(new ToolError(`tool returned ${status}`, status >= 500 ? "unknown" : "no", status));
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) fail(new ToolError(`tool reply is over ${maxBytes} bytes`, "unknown", status));
          else chunks.push(chunk);
        });
        res.on("error", () => fail(new ToolError("tool connection dropped", "unknown", status)));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          resolve({ status, text: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    // A hard deadline for the whole exchange, not just socket idle time.
    const deadline = setTimeout(
      () => fail(new ToolError(`tool timed out after ${o.timeoutMs} ms`, connected ? "unknown" : "no")),
      o.timeoutMs,
    );
    req.on("socket", (socket) => {
      // A reused keep-alive socket is connected already and never emits "connect".
      if (socket.connecting) socket.once("connect", () => (connected = true));
      else connected = true;
    });
    req.on("error", (err) =>
      fail(
        err instanceof UnsafeUrlError
          ? new ToolError(err.message, "no")
          : connected
            ? new ToolError("tool connection dropped", "unknown")
            : new ToolError("could not reach the tool", "no"),
      ),
    );
    req.end(body);
  });
  try {
    return { status, body: text === "" ? null : (JSON.parse(text) as unknown) };
  } catch {
    throw new ToolError("tool reply is not JSON", "unknown", status);
  }
}
