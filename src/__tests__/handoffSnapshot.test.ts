import { describe, expect, it } from "vitest";
import {
  MAX_HANDOFF_SNAPSHOT_JSON_BYTES,
  MAX_WINDOW_SEED_BYTES,
  boundedSnapshot,
  jsonBytes,
} from "../services/handoffSnapshot";
import { MAX_PANES_PER_TAB } from "../services/paneLayout";

/** A serializer whose output is `charsPerRow` per scrollback row plus a 100-char screen. */
const fake = (charsPerRow: number) => {
  const asked: number[] = [];
  const serialize = (rows: number) => {
    asked.push(rows);
    return "x".repeat(100 + rows * charsPerRow);
  };
  return { serialize, asked };
};

describe("boundedSnapshot (REL-08)", () => {
  it("carries every scrollback row when the snapshot fits", () => {
    const { serialize, asked } = fake(80);
    expect(boundedSnapshot(serialize, 10_000)).toHaveLength(100 + 10_000 * 80);
    expect(asked).toEqual([10_000]);
  });

  it("halves the rows only while the snapshot is too large", () => {
    const { serialize, asked } = fake(100);
    const text = boundedSnapshot(serialize, 100_000, 2_000_000);
    expect(asked).toEqual([100_000, 50_000, 25_000, 12_500]);
    expect(text.length).toBeLessThanOrEqual(2_000_000);
  });

  it("keeps the visible screen even when no history fits", () => {
    const { serialize, asked } = fake(1_000);
    expect(boundedSnapshot(serialize, 3, 50)).toHaveLength(100);
    expect(asked[asked.length - 1]).toBe(0);
  });

  it("keeps a full tab of colourful panes under the 32 MB window limit", () => {
    // A row of coloured cells: every cell carries an SGR escape, so its JSON is far larger than
    // its character count (each ESC becomes \u001b). The old character cap let 8 such panes
    // past the backend's seed limit, and the move was refused.
    const row = "\u001b[1mx\u001b[0m".repeat(80) + "\r\n";
    const serialize = (rows: number) => "screen".repeat(20) + row.repeat(rows);
    const snapshot = boundedSnapshot(serialize, 4_000);
    expect(jsonBytes(snapshot)).toBeLessThanOrEqual(MAX_HANDOFF_SNAPSHOT_JSON_BYTES);
    expect(jsonBytes(snapshot) * MAX_PANES_PER_TAB).toBeLessThan(MAX_WINDOW_SEED_BYTES);
    // The old rule (at most 3 M characters per pane) kept all 4,000 of these rows (2.9 M
    // characters): about 6 MB of JSON per pane, 49 MB for eight, over the limit.
    let oldRows = 4_000;
    while (serialize(oldRows).length > 3 * 1024 * 1024) oldRows = Math.floor(oldRows / 2);
    expect(jsonBytes(serialize(oldRows)) * MAX_PANES_PER_TAB).toBeGreaterThan(
      MAX_WINDOW_SEED_BYTES
    );
  });

  it("measures non-ASCII text in UTF-8 bytes, as the backend does", () => {
    expect(jsonBytes("é")).toBe(4); // two quotes + two bytes
    expect(jsonBytes("\u001b")).toBe(8); // two quotes + \u001b
  });

  it("uses the caller's character budget on the reload path", () => {
    const { serialize, asked } = fake(10);
    expect(boundedSnapshot(serialize, 1_000, 5_000).length).toBeLessThanOrEqual(5_000);
    expect(asked).toEqual([1_000, 500, 250]);
  });
});
