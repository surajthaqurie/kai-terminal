import { describe, expect, it } from "vitest";
import { MarkdownStream, box, classifyLine, visibleLength } from "../cli/sharedChatUi";

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");

function render(chunks: string[]): string {
  let out = "";
  const md = new MarkdownStream((s) => (out += s));
  for (const c of chunks) md.push(c);
  md.breakLine();
  return out;
}

const answer =
  "# Plan\n\nUse **bold** and `code` here.\n- first\n- second\n1. one\n> quoted\n---\n```ts\nconst a = 1;\n```\ndone";

describe("shared agent terminal Markdown", () => {
  it("styles the same whether it arrives whole or a character at a time", () => {
    const whole = render([answer]);
    expect(render(Array.from(answer))).toBe(whole);
    expect(render(answer.match(/.{1,3}/gs)!)).toBe(whole);
  });

  it("drops the Markdown markers and keeps the words", () => {
    const text = strip(render([answer]));
    expect(text).toContain("Plan\n");
    expect(text).toContain("Use bold and code here.");
    expect(text).toContain("• first\n• second");
    expect(text).toContain("1. one");
    expect(text).toContain("│ quoted");
    expect(text).toContain("┌─ ts\n│ const a = 1;\n└─\ndone\n");
    expect(text).not.toContain("**");
    expect(text).not.toContain("```");
  });

  it("leaves code blocks and odd asterisks alone", () => {
    expect(strip(render(["```\n**not bold**\n```\n"]))).toContain("│ **not bold**");
    expect(strip(render(["2 * 3 = 6\n"]))).toBe("2 * 3 = 6\n");
    expect(strip(render(["`a*b`\n"]))).toBe("a*b\n");
  });

  it("waits only while a line's start is ambiguous", () => {
    expect(classifyLine("-", false, false)).toBeNull();
    expect(classifyLine("- x", false, false)).toMatchObject({ kind: "bullet", text: "x" });
    expect(classifyLine("H", false, false)).toMatchObject({ kind: "plain" });
    expect(classifyLine("---", false, true)).toMatchObject({ kind: "hr" });
  });

  it("draws a box that fits the terminal", () => {
    const lines = box(["title", { dim: "a ".repeat(60) }], 50).split("\n");
    const widths = new Set(lines.map(visibleLength));
    expect(widths.size).toBe(1);
    expect([...widths][0]).toBeLessThanOrEqual(50);
  });
});
