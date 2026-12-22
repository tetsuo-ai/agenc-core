import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gte } from "semver";
import { describe, expect, it } from "vitest";

// Packages that only other packages ask for, so no version range of ours holds
// them. No copy in the lockfile, nested ones included, may be older than this.
const FLOORS = {
  "cross-spawn": "7.1.1",
  hono: "4.13.16",
  "node-forge": "1.4.4",
  "source-map-js": "1.2.2",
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
