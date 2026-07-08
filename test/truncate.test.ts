import { describe, expect, it } from "vitest";
import { truncate } from "../src/index.js";

describe("truncate", () => {
  it("returns text unchanged when shorter than maxLength", () => {
    expect(truncate("hi", 5)).toBe("hi");
  });

  it("returns text unchanged when exactly maxLength", () => {
    expect(truncate("hello", 5)).toBe("hello");
  });

  it("clips longer text with a trailing ellipsis at exactly maxLength", () => {
    expect(truncate("hello world", 8)).toBe("hello w…");
    expect(truncate("hello world", 8).length).toBe(8);
  });

  it("returns an empty string for non-positive maxLength", () => {
    expect(truncate("hello", 0)).toBe("");
    expect(truncate("hello", -1)).toBe("");
  });

  it("returns an empty string for empty input", () => {
    expect(truncate("", 5)).toBe("");
  });
});
