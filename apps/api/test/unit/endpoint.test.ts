import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertSafeUrl, isPrivateAddress, postTool } from "../../src/modules/tools/endpoint.js";

describe("tool URL safety", () => {
  it("flags private, loopback, link-local and mapped addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.0.1", "::1", "fe80::1", "::ffff:10.0.0.1", "nonsense"])
      expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ["8.8.8.8", "2606:4700::1111"]) expect(isPrivateAddress(ip)).toBe(false);
  });

  it("requires https, no credentials and a public address outside insecure mode", async () => {
    await expect(assertSafeUrl("http://example.com", false)).rejects.toThrow(/https/);
    await expect(assertSafeUrl("https://user:pw@example.com", false)).rejects.toThrow(/credentials/);
    await expect(assertSafeUrl("https://127.0.0.1/bot", false)).rejects.toThrow(/public/);
    await expect(assertSafeUrl("https://[::1]/bot", false)).rejects.toThrow(/public/);
    await expect(assertSafeUrl("not a url", false)).rejects.toThrow(/valid/);
    await expect(assertSafeUrl("http://localhost:4000", true)).resolves.toBeInstanceOf(URL);
  });
});

describe("postTool", () => {
  let server: Server;
  let base = "";
  const seen: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        seen.push({ headers: req.headers, body });
        if (req.url === "/slow") return void setTimeout(() => res.end("{}"), 500);
        if (req.url === "/down") return void res.writeHead(503).end();
        if (req.url === "/bad") return void res.writeHead(400).end();
        if (req.url === "/redirect") return void res.writeHead(302, { location: "http://169.254.169.254/" }).end();
        if (req.url === "/big") return void res.end(JSON.stringify({ text: "x".repeat(5_000) }));
        if (req.url === "/html") return void res.end("<html>");
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: "ok" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const opts = { allowInsecure: true, timeoutMs: 200 };

  it("sends the payload and headers, and returns the tool's JSON", async () => {
    const r = await postTool(`${base}/ok`, { args: { a: 1 } }, { ...opts, headers: { authorization: "Bearer t", "idempotency-key": "k" } });
    expect(r).toEqual({ status: 200, body: { text: "ok" } });
    expect(seen.at(-1)).toMatchObject({ headers: { authorization: "Bearer t", "idempotency-key": "k" }, body: '{"args":{"a":1}}' });
  });

  it("separates calls that did not run from calls that may have", async () => {
    const call = (path: string, o = {}) => postTool(`${base}${path}`, {}, { ...opts, ...o });
    await expect(call("/slow")).rejects.toMatchObject({ ran: "unknown", message: /timed out/ });
    await expect(call("/down")).rejects.toMatchObject({ ran: "unknown", status: 503 });
    await expect(call("/big", { maxBytes: 1_000 })).rejects.toMatchObject({ ran: "unknown" });
    await expect(call("/html")).rejects.toMatchObject({ ran: "unknown", message: /not JSON/ });
    await expect(call("/bad")).rejects.toMatchObject({ ran: "no", status: 400 });
    await expect(call("/redirect")).rejects.toMatchObject({ ran: "no", status: 302 });
    await expect(postTool("http://127.0.0.1:1/", {}, opts)).rejects.toMatchObject({ ran: "no", message: /could not reach/ });
  });

  it("refuses private addresses outside insecure mode, before connecting", async () => {
    const before = seen.length;
    await expect(postTool(base.replace("http:", "https:"), {}, { ...opts, allowInsecure: false })).rejects.toMatchObject({ ran: "no" });
    expect(seen.length).toBe(before);
  });
});
