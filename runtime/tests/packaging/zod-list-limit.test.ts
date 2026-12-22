import { describe, expect, it, vi } from "vitest";
import { z as root } from "zod";
import { z as v4 } from "zod/v4";

// Core reads what plugins, MCP servers and files send through both entries.
describe.each([["zod", root], ["zod/v4", v4]] as const)("a list with an upper limit from %s", (_entry, z) => {
  it("is refused by its length before any entry is read", () => {
    const read = vi.fn(() => true);
    const list = z.array(z.unknown().refine(read)).max(2);

    expect(list.safeParse(["a", "b"]).success).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);

    const refused = list.safeParse(["a", "b", "c"]);
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map(({ code }) => code)).toEqual(["too_big"]);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
