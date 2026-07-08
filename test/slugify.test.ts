import { describe, expect, it } from "vitest";
import { slugify } from "../src/index.js";

describe("slugify", () => {
  it("lowercases and dashes simple phrases", () => {
    expect(slugify("Hello World")).toBe("hello-world");
  });

  it("collapses runs of punctuation and whitespace into one dash", () => {
    expect(slugify("a  --  b!!c")).toBe("a-b-c");
  });

  it("strips leading and trailing separators", () => {
    expect(slugify("  ...Agentic Workflow!  ")).toBe("agentic-workflow");
  });

  it("returns an empty string when nothing survives", () => {
    expect(slugify("!!!")).toBe("");
  });
});
