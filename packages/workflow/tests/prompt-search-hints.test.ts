import { describe, expect, it } from "vitest";
import { buildTaskAgentContext } from "../src/index.js";

describe("user message searchHints injection", () => {
  it("injects the per-run recipe into the tv/anime prompt when provided", () => {
    const p = buildTaskAgentContext("tv", { searchHints: "RECIPE-TV-XYZ" });
    expect(p).toContain("RECIPE-TV-XYZ");
    expect(p).toContain("SEARCH STRATEGY"); // labelled block
  });

  it("injects the recipe into the movie prompt when provided", () => {
    expect(buildTaskAgentContext("movie", { searchHints: "RECIPE-MOV-XYZ" })).toContain("RECIPE-MOV-XYZ");
  });

  it("omits the block entirely when no hints (no empty label)", () => {
    expect(buildTaskAgentContext("tv", {})).not.toContain("SEARCH STRATEGY");
    expect(buildTaskAgentContext("movie", {})).not.toContain("SEARCH STRATEGY");
  });
});
