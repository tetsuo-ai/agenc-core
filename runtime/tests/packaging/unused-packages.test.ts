import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The runtime reads no HTML and matches no CSS selectors, so it installs no
// package for that.
const UNUSED = ["cheerio", "css-select", "css-what", "htmlparser2"] as const;

describe("packages the runtime does not load", () => {
  const { packages } = JSON.parse(
    readFileSync(resolve(process.cwd(), "../package-lock.json"), "utf8"),
  ) as { packages: Record<string, unknown> };

  it.each(UNUSED)("does not install %s", (name) => {
    expect(
      Object.keys(packages).filter((path) => `/${path}`.endsWith(`/node_modules/${name}`)),
    ).toEqual([]);
  });
});
