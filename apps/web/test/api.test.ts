import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { apiGet, apiPost, Id, NotConfigured } from "@/lib/api";

const reply = (status: number, body: unknown) => {
  const calls: RequestInit[] = [];
  const impl: typeof fetch = (_url, init) => {
    calls.push(init ?? {});
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return Object.assign(impl, { calls });
};
const Schema = z.object({ calls: z.array(z.object({ id: z.number() })) });

describe("API client", () => {
  beforeEach(() => {
    process.env.WEB_API_KEY = "apm_test";
  });
  afterEach(() => {
    delete process.env.API_URL;
    delete process.env.WEB_API_KEY;
  });

  it("sends the server-side key and validates the response", async () => {
    const f = reply(200, { calls: [] });
    expect(await apiGet("/v1/calls", Schema, f)).toEqual({ calls: [] });
    expect(f.calls[0]!.headers).toMatchObject({ authorization: "Bearer apm_test" });
    await expect(apiGet("/v1/calls", Schema, reply(200, { calls: [{ id: "x" }] }))).rejects.toThrow();
  });

  it("maps 404 to null, shows 4xx messages to forms and throws on 5xx", async () => {
    expect(await apiGet("/x", Schema, reply(404, {}))).toBeNull();
    await expect(apiGet("/x", Schema, reply(503, {}))).rejects.toThrow(/API 503/);
    expect(await apiPost("/v1/calls", {}, reply(400, { error: "from: Required" }))).toEqual({
      ok: false,
      error: "from: Required",
    });
    const invalid = { error: "Invalid request", issues: { formErrors: [], fieldErrors: { from: ["Invalid email"], text: ["Too long"] } } };
    expect(await apiPost("/v1/calls", {}, reply(400, invalid))).toEqual({ ok: false, error: "from: Invalid email; text: Too long" });
    expect(await apiPost("/v1/calls", {}, reply(201, { id: 1 }))).toEqual({ ok: true, data: { id: 1 } });
    await expect(apiPost("/v1/calls", {}, reply(500, {}))).rejects.toThrow(/API 500/);
  });

  it("refuses to run without a key or with a malformed API_URL", async () => {
    delete process.env.WEB_API_KEY;
    await expect(apiGet("/x", Schema, reply(200, {}))).rejects.toBeInstanceOf(NotConfigured);
    process.env.WEB_API_KEY = "apm_test";
    process.env.API_URL = "not a url";
    await expect(apiGet("/x", Schema, reply(200, {}))).rejects.toThrow();
  });

  it("accepts only positive integer ids", () => {
    expect(Id.safeParse("12").success).toBe(true);
    for (const bad of ["0", "-1", "1.5", "abc", "../x"]) expect(Id.safeParse(bad).success).toBe(false);
  });
});
