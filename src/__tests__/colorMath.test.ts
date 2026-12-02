import { describe, expect, it } from "vitest";
import { hexToHsv, hsvToHex, normalizeHex } from "../services/colorMath";

describe("colorMath", () => {
  it("normalizes what a user types into #rrggbb", () => {
    expect(normalizeHex("#AABBCC")).toBe("#aabbcc");
    expect(normalizeHex("aabbcc")).toBe("#aabbcc");
    expect(normalizeHex(" #abc ")).toBe("#aabbcc");
    expect(normalizeHex("#12345")).toBeNull();
    expect(normalizeHex("zzzzzz")).toBeNull();
  });

  it("round-trips hex through HSV", () => {
    for (const hex of ["#000000", "#ffffff", "#89b4fa", "#f38ba8", "#123abc", "#bfcde3"]) {
      expect(hsvToHex(hexToHsv(hex))).toBe(hex);
    }
  });

  it("maps the picker's corners to the expected colours", () => {
    expect(hsvToHex([0, 1, 1])).toBe("#ff0000");
    expect(hsvToHex([120, 1, 1])).toBe("#00ff00");
    expect(hsvToHex([0, 0, 1])).toBe("#ffffff");
    expect(hsvToHex([200, 0.5, 0])).toBe("#000000");
  });
});
