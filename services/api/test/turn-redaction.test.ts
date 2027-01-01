import { describe, expect, it } from "vitest";
import { redactEvent, redactString } from "../src/turns/redaction.js";

describe("structured agent event redaction", () => {
  it("redacts short and quoted values without corrupting JSON primitives or nested events", () => {
    const input = {
      exitCode: 0,
      ok: true,
      nested: [null, 10, false, { output: '0 true a"b' }],
      'a"b': "quoted",
    };
    expect(redactEvent(input, ["0", "true", 'a"b'])).toEqual({
      exitCode: 0,
      ok: true,
      nested: [null, 10, false, { output: "[REDACTED] [REDACTED] [REDACTED]" }],
      "[REDACTED]": "quoted",
    });
    expect(input.nested[3]).toEqual({ output: '0 true a"b' });
  });

  it("hides the whole longer secret when a shorter secret is listed first", () => {
    const password = "fake-pass-123";
    const url = `postgres://app_user:${password}@db.internal:5432/app`;
    for (const secrets of [
      [password, url],
      [url, password],
    ]) {
      expect(redactString(`connecting to ${url}`, secrets)).toBe("connecting to [REDACTED]");
      expect(redactEvent({ [url]: `retry ${url}` }, secrets)).toEqual({
        "[REDACTED]": "retry [REDACTED]",
      });
    }
  });

  it("hides every character of partly overlapping and repeated matches", () => {
    expect(redactString("key=abc123xyz end", ["abc123", "123xyz"])).toBe("key=[REDACTED] end");
    expect(redactString("key=abc123xyz end", ["123xyz", "abc123"])).toBe("key=[REDACTED] end");
    expect(redactString("aaa", ["aa"])).toBe("[REDACTED]");
  });

  it("keeps separate and adjacent secrets as separate markers and leaves other text alone", () => {
    expect(redactString("abc123xyz", ["abc", "123"])).toBe("[REDACTED][REDACTED]xyz");
    expect(redactString("one fake-a two fake-a", ["fake-a", ""])).toBe(
      "one [REDACTED] two [REDACTED]",
    );
    expect(redactString("nothing secret here", ["fake-a", ""])).toBe("nothing secret here");
    expect(redactString("", ["fake-a"])).toBe("");
  });
});
