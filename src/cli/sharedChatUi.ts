/**
 * Terminal look of `kai claude` / `kai opencode` on a shared PC: the answer's
 * Markdown styled as it streams in, a "Thinking…" spinner while nothing is
 * arriving, and the boxed header. Used only when the output is a color
 * terminal; piped output stays plain Markdown.
 */
import type { Writable } from "stream";

const CSI = "\u001b[";
const RESET = `${CSI}0m`;
const BOLD = `${CSI}1m`;
const BOLD_OFF = `${CSI}22m`;
const CODE = `${CSI}36m`;
const CODE_OFF = `${CSI}39m`;
const DIM = `${CSI}2m`;
const ITALIC = `${CSI}3m`;
const dim = (s: string) => `${DIM}${s}${RESET}`;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** Width on screen (escape codes don't count; every other character counts 1). */
export const visibleLength = (s: string): number => Array.from(s.replace(ANSI, "")).length;

// ------------------------------------------------------------------ markdown

type LineStart =
  | { kind: "fenceOpen"; lang: string }
  | { kind: "fenceClose" }
  | { kind: "code"; text: string }
  | { kind: "hr" }
  | { kind: "heading"; text: string }
  | { kind: "bullet"; indent: string; text: string }
  | { kind: "number"; indent: string; num: string; text: string }
  | { kind: "quote"; text: string }
  | { kind: "plain"; text: string };

/**
 * What a line is, from its first characters. `final`: the whole line is known.
 * Null while the start is still ambiguous (`-` could be a bullet or a rule).
 */
export function classifyLine(p: string, inFence: boolean, final: boolean): LineStart | null {
  const rest = p.trimStart();
  if (inFence) {
    if (/^`{0,3}$/.test(rest) && !final) return null;
    if (rest.startsWith("```")) return final ? { kind: "fenceClose" } : null;
    return { kind: "code", text: p };
  }
  if (!final) {
    if (rest === "" || rest === ">" || /^`{1,2}$/.test(rest) || rest.startsWith("```")) return null;
    if (/^[-*_+](?:\s*[-*_])*\s*$/.test(rest)) return null;
    if (/^#{1,6}$/.test(rest) || /^\d{1,3}\.?$/.test(rest)) return null;
  }
  let m: RegExpMatchArray | null;
  if ((m = /^```\s*(\S*)/.exec(rest))) return { kind: "fenceOpen", lang: m[1] };
  if (final && /^([-*_])(?:\s*\1){2,}\s*$/.test(rest)) return { kind: "hr" };
  if ((m = /^\s*#{1,6}\s+([\s\S]*)$/.exec(p))) return { kind: "heading", text: m[1] };
  if ((m = /^(\s*)[-*+]\s+([\s\S]*)$/.exec(p))) return { kind: "bullet", indent: m[1], text: m[2] };
  if ((m = /^(\s*)(\d{1,3})\.\s+([\s\S]*)$/.exec(p)))
    return { kind: "number", indent: m[1], num: m[2], text: m[3] };
  if ((m = /^\s*>\s?([\s\S]*)$/.exec(p))) return { kind: "quote", text: m[1] };
  return { kind: "plain", text: p };
}

/**
 * Writes streamed Markdown with terminal styles, a character at a time, so the
 * answer still appears as it arrives. Only the first few characters of a line
 * wait (to tell a bullet from a rule, a fence from inline code).
 */
export class MarkdownStream {
  private pend = "";
  private atStart = true;
  private inFence = false;
  private raw = false; // the rest of this line is code: no inline styles
  private bold = false;
  private code = false;
  private star = false;
  private styled = false; // a line-wide style (heading, quote) needs a reset

  constructor(
    private readonly write: (s: string) => void,
    private readonly width: () => number = () => 80
  ) {}

  /** Nothing of the current line has been written or held back. */
  get atLineStart(): boolean {
    return this.atStart && this.pend === "";
  }

  push(text: string): void {
    for (const c of text.replace(/\r\n?/g, "\n")) {
      if (this.atStart) {
        if (c === "\n") {
          this.begin(classifyLine(this.pend, this.inFence, true)!);
          this.endLine();
          continue;
        }
        this.pend += c;
        const d = classifyLine(this.pend, this.inFence, false);
        if (d) this.begin(d);
        continue;
      }
      if (c === "\n") this.endLine();
      else this.inline(c);
    }
  }

  /** Ends the open line, if any (before a tool note, or at the end). */
  breakLine(): void {
    if (this.atStart && this.pend) this.begin(classifyLine(this.pend, this.inFence, true)!);
    if (!this.atStart) this.endLine();
  }

  private begin(d: LineStart): void {
    this.pend = "";
    this.atStart = false;
    this.raw = false;
    switch (d.kind) {
      case "fenceOpen":
        this.inFence = true;
        this.raw = true;
        this.write(dim(`┌─${d.lang ? ` ${d.lang}` : ""}`));
        return;
      case "fenceClose":
        this.inFence = false;
        this.raw = true;
        this.write(dim("└─"));
        return;
      case "code":
        this.raw = true;
        this.write(`${dim("│")} ${d.text}`);
        return;
      case "hr":
        this.raw = true;
        this.write(dim("─".repeat(Math.max(10, Math.min(this.width() - 2, 60)))));
        return;
      case "heading":
        this.write(BOLD);
        this.styled = true;
        return this.inlineText(d.text);
      case "bullet":
        this.write(`${d.indent}${CODE}•${CODE_OFF} `);
        return this.inlineText(d.text);
      case "number":
        this.write(`${d.indent}${CODE}${d.num}.${CODE_OFF} `);
        return this.inlineText(d.text);
      case "quote":
        this.write(`${dim("│")} ${DIM}${ITALIC}`);
        this.styled = true;
        return this.inlineText(d.text);
      case "plain":
        return this.inlineText(d.text);
    }
  }

  private inlineText(s: string): void {
    for (const c of s) this.inline(c);
  }

  private inline(c: string): void {
    if (this.raw) return this.write(c);
    if (this.star) {
      this.star = false;
      if (c === "*" && !this.code) {
        this.bold = !this.bold;
        this.write(this.bold ? BOLD : BOLD_OFF);
        return;
      }
      this.write("*");
    }
    if (c === "`") {
      this.code = !this.code;
      this.write(this.code ? CODE : CODE_OFF);
      return;
    }
    if (c === "*" && !this.code) {
      this.star = true;
      return;
    }
    this.write(c);
  }

  private endLine(): void {
    if (this.star) this.write("*");
    if (this.bold || this.code || this.styled) this.write(RESET);
    this.star = this.bold = this.code = this.styled = this.raw = false;
    this.write("\n");
    this.atStart = true;
  }
}

// ------------------------------------------------------------------ spinner

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * "⠹ Thinking… 4s · esc to stop" on its own line while nothing has arrived for
 * a moment. Hidden before anything else is written, and never drawn over a
 * half-written line.
 */
export class Spinner {
  label = "Thinking";
  private timer: NodeJS.Timeout | null = null;
  private shown = false;
  private frame = 0;
  private lastWrite = 0;
  private readonly started = Date.now();

  constructor(
    private readonly out: Writable,
    private readonly canDraw: () => boolean,
    private readonly hint: string
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 90);
    this.timer.unref?.();
  }

  /** Call before writing anything else. */
  hide(): void {
    this.lastWrite = Date.now();
    if (!this.shown) return;
    this.out.write(`\r${CSI}2K`);
    this.shown = false;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.hide();
  }

  private tick(): void {
    if (!this.canDraw() || (!this.shown && Date.now() - this.lastWrite < 350)) return;
    const secs = Math.floor((Date.now() - this.started) / 1000);
    this.frame = (this.frame + 1) % FRAMES.length;
    this.out.write(
      `\r${CSI}2K${CODE}${FRAMES[this.frame]}${CODE_OFF} ${this.label}… ${dim(`${secs}s · ${this.hint}`)}`
    );
    this.shown = true;
  }
}

// ------------------------------------------------------------------ header box

/** Splits plain text into lines of at most `width` characters, at spaces. */
export function wrapText(text: string, width: number): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && cur.length + 1 + word.length > width) {
      lines.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  if (cur) lines.push(cur);
  return lines;
}

/**
 * A rounded box around the given rows. A row is either already styled (kept
 * on one line) or `{ dim: text }`, wrapped to fit.
 */
export function box(rows: Array<string | { dim: string }>, columns: number): string {
  const inner = Math.max(30, Math.min(columns - 4, 74));
  const lines: string[] = [];
  for (const r of rows) {
    if (typeof r === "string") lines.push(r);
    else if (!r.dim) lines.push("");
    else for (const l of wrapText(r.dim, inner)) lines.push(dim(l));
  }
  const pad = (s: string) => s + " ".repeat(Math.max(0, inner - visibleLength(s)));
  return [
    dim(`╭${"─".repeat(inner + 2)}╮`),
    ...lines.map((l) => `${dim("│")} ${pad(l)} ${dim("│")}`),
    dim(`╰${"─".repeat(inner + 2)}╯`),
  ].join("\n");
}
