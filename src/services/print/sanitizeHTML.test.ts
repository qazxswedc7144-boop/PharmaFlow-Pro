import { describe, expect, it } from "vitest";
import { sanitizeHTML } from "./sanitizeHTML";

describe("sanitizeHTML printable text escaping", () => {
  it.each([
    ["<img src=x onerror=alert(1)>", "&lt;img src=x onerror=alert(1)&gt;"],
    ["<svg/onload=alert(1)>", "&lt;svg/onload=alert(1)&gt;"],
    ["<a href=javascript:alert(1)>x</a>", "&lt;a href=javascript:alert(1)&gt;x&lt;/a&gt;"],
  ])("escapes XSS payload %s", (payload, expected) => {
    expect(sanitizeHTML(payload)).toBe(expected);
    expect(sanitizeHTML(payload)).not.toContain("<");
  });
});
