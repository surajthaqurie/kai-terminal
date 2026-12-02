import { describe, expect, it } from "vitest";
import { preparePasteText, stripCopiedPromptChrome } from "../services/terminalModes";

describe("preparePasteText", () => {
  it("drops trailing newlines so a paste never auto-submits", () => {
    expect(preparePasteText("ls -la\n", false)).toBe("ls -la");
    expect(preparePasteText("ls -la\r\n\r\n", false)).toBe("ls -la");
  });

  it("keeps embedded newlines as Enter (\r) without bracketed paste", () => {
    expect(preparePasteText("a\nb\n", false)).toBe("a\rb");
  });

  it("wraps in bracketed-paste markers when the shell enabled it", () => {
    expect(preparePasteText("ls\n", true)).toBe("\x1b[200~ls\r\x1b[201~");
  });

  it("does not let clipboard text close the bracketed paste early", () => {
    expect(preparePasteText("a\x1b[201~rm -rf x", true)).toBe("\x1b[200~arm -rf x\x1b[201~");
  });
});

describe("stripCopiedPromptChrome", () => {
  it("drops the input box rules and prompt marker copied from an AI CLI", () => {
    const copied =
      "  ────────────────────────────────────────\n  ❯ this type pastes in the terminal\n  ────────────────────────────────────────\n";
    expect(stripCopiedPromptChrome(copied)).toBe("this type pastes in the terminal");
  });

  it("keeps continuation lines of a multi-line prompt aligned", () => {
    const copied = "────────\n❯ first line\n  second line   \n────────";
    expect(stripCopiedPromptChrome(copied)).toBe("first line\nsecond line");
  });

  it("handles a rule copied only above the prompt", () => {
    expect(stripCopiedPromptChrome("────────\n  ❯ git status")).toBe("git status");
  });

  it("strips the side borders of a boxed input", () => {
    expect(stripCopiedPromptChrome("╭──────╮\n│ > hi │\n╰──────╯")).toBe("> hi");
  });

  it("leaves ordinary pastes untouched", () => {
    for (const text of ["ls -la\n", "  indented code\n    more", "a\n────\nb", "> quoted"]) {
      expect(stripCopiedPromptChrome(text)).toBe(text);
    }
  });
});
