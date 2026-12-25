import { describe, it, expect } from "vitest";
import { LCM_SYSTEM_PREAMBLE, LCM_TOOL_GUIDELINES } from "../src/context.js";

describe("Prompt cache safety", () => {
  it("system preamble and tool guidelines are static constants with zero dynamic values", () => {
    expect(typeof LCM_SYSTEM_PREAMBLE).toBe("string");
    expect(LCM_SYSTEM_PREAMBLE).not.toMatch(/\$\{/);
    expect(LCM_SYSTEM_PREAMBLE).not.toMatch(/Date\./);
    expect(LCM_SYSTEM_PREAMBLE).not.toMatch(/\d+ messages/);
    expect(LCM_SYSTEM_PREAMBLE).not.toMatch(/\d+ summaries/);

    expect(LCM_TOOL_GUIDELINES.length).toBeGreaterThan(0);
    for (const g of LCM_TOOL_GUIDELINES) {
      expect(g).not.toMatch(/\d+ messages/);
      expect(g).not.toMatch(/\d+ summaries/);
    }
  });

  it("mentions all three tools and instructs against assuming info is lost", () => {
    expect(LCM_SYSTEM_PREAMBLE).toContain("lcm_grep");
    expect(LCM_SYSTEM_PREAMBLE).toContain("lcm_describe");
    expect(LCM_SYSTEM_PREAMBLE).toContain("lcm_expand");
    expect(LCM_SYSTEM_PREAMBLE).toContain("Do NOT assume information is lost");
  });
});
