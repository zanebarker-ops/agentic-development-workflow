import { describe, expect, it } from "vitest";
import { capitalize } from "../src/index.js";

describe("capitalize", () => {
  it("uppercases the first character and lowercases the rest", () => {
    expect(capitalize("hELLO")).toBe("Hello");
  });

  it("returns an empty string for empty input", () => {
    expect(capitalize("")).toBe("");
  });

  it("uppercases a single character", () => {
    expect(capitalize("a")).toBe("A");
  });

  it("is idempotent on an already-capitalized string", () => {
    expect(capitalize("Hello")).toBe("Hello");
  });

  it("lowercases the remainder of an all-caps string", () => {
    expect(capitalize("HELLO")).toBe("Hello");
  });

  it("leaves a non-letter first character unchanged", () => {
    expect(capitalize("1abc")).toBe("1abc");
  });
});
