import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sourcePath } from "../helpers/source-path.ts";

describe("agenc top-level help surface", () => {
  it("advertises the real routed command surface", () => {
    const source = readFileSync(sourcePath("bin/agenc-main.ts"), "utf8");

    expect(source).toContain(
      '"       agenc daemon <stop|status|reload|restart>",',
    );
    expect(source).toContain(
      '"       agenc providers [--json] [--no-local-check]",',
    );
    expect(source).toContain(
      '"       agenc run <start|status|result|replay|evidence|cancel> [<run-id>] [options]",',
    );
    expect(source).toContain(
      '"       agenc doctor [--json | --apparmor-profile]",',
    );
    expect(source).not.toContain('"       agenc remote <on|status|off>",');
    expect(source).toContain(
      'formatCliHelpRow("run", "Start, inspect, replay, export, or cancel a durable run"),',
    );
    expect(source).toContain(
      'formatCliHelpRow("doctor", "Diagnose installation and runtime readiness"),',
    );
    expect(source).not.toContain("Manage phone remote-control pairing");
    expect(source).toContain('"       agenc plugin <command> [options]",');
    expect(source).toContain('"       agenc skills <command>",');
    expect(source).toContain('"       agenc permissions <command>",');
    expect(source).toContain(
      'formatCliHelpRow("-p, --print", "Run in headless one-shot print mode"),',
    );
    expect(source).toContain(
      'formatCliHelpRow("--autonomous", "Enable autonomous tick mode"),',
    );
  });
});
