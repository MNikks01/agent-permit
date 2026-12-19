import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const base = { DATABASE_URL: "postgres://x/db", OPA_URL: "http://opa:8181", SECRET_KEY: Buffer.alloc(32, 1).toString("base64") };

describe("loadConfig", () => {
  it("applies safe defaults and treats empty strings as unset", () => {
    const c = loadConfig({ ...base, ANTHROPIC_API_KEY: "", CORS_ORIGINS: "" });
    expect(c).toMatchObject({ PORT: 3000, ALLOW_INSECURE_TOOL_URLS: false, APPROVAL_TTL_MINUTES: 60, CORS_ORIGINS: [] });
    expect(c.ANTHROPIC_API_KEY).toBeUndefined();
  });
  it("fails fast on missing or weak values", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL[\s\S]*OPA_URL|OPA_URL[\s\S]*DATABASE_URL/);
    expect(() => loadConfig({ ...base, SECRET_KEY: "c2hvcnQ=" })).toThrow(/32 bytes/);
    expect(() => loadConfig({ ...base, CORS_ORIGINS: "*" })).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({ ...base, ALLOW_INSECURE_TOOL_URLS: "maybe" })).toThrow(/ALLOW_INSECURE_TOOL_URLS/);
  });
});
