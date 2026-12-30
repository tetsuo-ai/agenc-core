import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gte } from "semver";
import { describe, expect, it } from "vitest";

// Lowest versions of packages whose version ranges, ours or those of other
// packages, would accept an older one. No copy in the lockfile, nested ones
// included, may be older than this.
const FLOORS = {
  "@vitest/mocker": "4.1.12",
  axios: "1.23.0",
  "cross-spawn": "7.1.1",
  hono: "4.13.16",
  nanoid: "3.3.18",
  "node-forge": "1.6.0",
  postcss: "8.5.23",
  "smol-toml": "1.9.0",
  "source-map-js": "1.2.2",
  tar: "8.2.3",
  vite: "8.1.7",
  vitest: "4.1.12",
  zod: "4.6.6",
} as const;

describe("lockfile version floors", () => {
  const { packages } = JSON.parse(
    readFileSync(resolve(process.cwd(), "../package-lock.json"), "utf8"),
  ) as { packages: Record<string, { version?: string }> };

  it.each(Object.entries(FLOORS))("installs %s at %s or newer", (name, floor) => {
    const versions = Object.entries(packages)
      .filter(([path]) => `/${path}`.endsWith(`/node_modules/${name}`))
      .map(([, entry]) => entry.version ?? "0.0.0");

    expect(versions).not.toEqual([]);
    expect(versions.filter((version) => !gte(version, floor))).toEqual([]);
  });
});
