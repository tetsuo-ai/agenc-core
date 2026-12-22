import { describe, expect, it } from "vitest";
import { isUrlAllowedBy, isUrlDeniedBy } from "../../src/utils/urlText.js";

describe("URL patterns of a policy", () => {
  it.each([
    ["https://example.com/api/*", "https://example.com/api/x", true],
    ["https://Example.com/api/*", "https://Example.com/api/x", true],
    ["https://*.example.com/*", "https://api.example.com/path", true],
    ["https://example.com:*/*", "https://example.com:8443/x", true],
    ["https://example.com:*/*", "https://example.com:443/x", true],
    ["https://例え.jp:*/ü*", "https://例え.jp:8443/ü", true],
    ["https://example.com", "https://example.com", true],
    ["https://*", "https://example.com/x?y=1#z", true],
    ["*", "https://example.com/x", true],
    ["https://${HOST}/*", "https://${HOST}/x", true],
    ["https://example.com/api/*", "https://example.com/other", false],
    ["https://example.com/api/*", "https://example.com/api/../other", false],
    ["https://example.com/api/*", "https://example.com/api/%2E%2e/other", false],
    ["https://example.com/api/*", "https://example.com/api/..\\other", false],
    ["https://example.com/*", "https://example.com.example.org/", false],
    ["https://example.com/*", "HTTPS://Example.com/x", false],
    ["https://example.com:*/*", "https://example.com/x", false],
  ])("allowlist %s and %s: %s", (pattern, url, expected) => {
    expect(isUrlAllowedBy(url, pattern)).toBe(expected);
  });

  it.each([
    ["https://example.com/*", "https://example.com/x", true],
    ["https://example.com/*", "HTTPS://Example.com:443/x", true],
    ["https://example.com/api/*", "https://example.com/other/../api/x", true],
    ["https://example.com:*/*", "https://example.com/x", true],
    ["https://例え.jp/*", "https://xn--r8jz45g.jp/x", true],
    ["https://example.com/api/*", "https://example.com/api/../other", true],
    ["https://example.com/*", "https://example.org/x", false],
    ["https://example.com/api/*", "https://example.com/other", false],
  ])("denylist %s and %s: %s", (pattern, url, expected) => {
    expect(isUrlDeniedBy(url, pattern)).toBe(expected);
  });
});
