/**
 * How much of a pane's history travels with a tab moved to another window (REL-08).
 *
 * The whole configured scrollback goes along (the default is 10,000 rows; a fixed 4,000-row cap
 * used to drop the oldest 6,000 on every move). Only a pane whose snapshot is unusually large
 * gives up its oldest rows, so that a tab with the most panes it can hold stays under the
 * backend's 32 MB limit for one new window (`MAX_SEED_BYTES` in terminal_windows.rs), where the
 * move would be refused.
 */
import { MAX_PANES_PER_TAB } from "./paneLayout";

/** The backend's limit on one window's seed, as UTF-8 bytes of its JSON (`MAX_SEED_BYTES`). */
export const MAX_WINDOW_SEED_BYTES = 32 * 1024 * 1024;

/**
 * JSON bytes one pane's snapshot may take when its tab moves: an equal share of the seed limit
 * for a full tab, with a tenth of the limit kept for everything else in the seed (layout, ids,
 * titles). Measured as the backend measures it: a serialized screen is full of escape codes,
 * and each ESC becomes six bytes (`\u001b`) in JSON, so counting characters is not enough.
 */
export const MAX_HANDOFF_SNAPSHOT_JSON_BYTES = Math.floor(
  (MAX_WINDOW_SEED_BYTES * 0.9) / MAX_PANES_PER_TAB
);

const utf8 = new TextEncoder();

/** UTF-8 bytes of `text` written as a JSON string, as the backend counts the seed. */
export function jsonBytes(text: string): number {
  return utf8.encode(JSON.stringify(text)).length;
}

/**
 * `serialize(rows)` with all `scrollback` rows, halving the rows while the result is over
 * budget. The visible screen is always included (rows 0 still serializes it).
 *
 * Budget: with no `maxChars`, the tab-move budget ({@link MAX_HANDOFF_SNAPSHOT_JSON_BYTES},
 * in JSON bytes). With `maxChars` (the reload path, which shares a character budget across a
 * window's panes), at most that many characters.
 */
export function boundedSnapshot(
  serialize: (scrollbackRows: number) => string,
  scrollback: number,
  maxChars?: number
): string {
  const fits =
    maxChars === undefined
      ? (text: string) => jsonBytes(text) <= MAX_HANDOFF_SNAPSHOT_JSON_BYTES
      : (text: string) => text.length <= maxChars;
  let rows = Math.max(0, Math.floor(scrollback));
  let text = serialize(rows);
  while (!fits(text) && rows > 0) {
    rows = Math.floor(rows / 2);
    text = serialize(rows);
  }
  return text;
}
