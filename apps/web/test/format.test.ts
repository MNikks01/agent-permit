import { describe, expect, it } from "vitest";
import { statusTone } from "@/app/ui";
import { CallStatus } from "@/lib/api";
import { details, label, left, when } from "@/lib/format";

describe("format helpers", () => {
  it("shows Indian time, labels and time left", () => {
    expect(when("2026-12-19T05:30:05.000Z")).toMatch(/^19 Dec, 11:00:05\s?am$/i);
    expect(label("pending_approval")).toBe("pending approval");
    const now = Date.parse("2026-12-19T00:00:00Z");
    expect(left("2026-12-19T00:41:30Z", now)).toBe("42 min");
    expect(left("2026-12-19T02:05:00Z", now)).toBe("2 h 5 min");
    expect(left("2026-12-18T23:59:00Z", now)).toBe("expired");
  });
  it("puts audit data on one line, with a short hash and no empty values", () => {
    expect(details({ call: 7, rule: null, reason: "", roles: ["a"], argsHash: "0123456789abcdef" })).toBe(
      'call: 7, roles: ["a"], argsHash: 0123456789ab…',
    );
  });
  it("has a colour for every status", () => {
    for (const s of CallStatus.options) expect(statusTone(s)).toBeTruthy();
  });
});
