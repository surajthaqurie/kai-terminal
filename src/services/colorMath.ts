/** Hue 0..360, saturation 0..1, value 0..1. */
export type Hsv = [number, number, number];

/** `#rrggbb` (lower case) from what a user typed (`abc`, `#AABBCC`, ...), or null when it is not a colour. */
export function normalizeHex(input: string): string | null {
  let v = input.trim().toLowerCase();
  if (v.startsWith("#")) v = v.slice(1);
  if (/^[0-9a-f]{3}$/.test(v)) v = v.replace(/[0-9a-f]/g, (c) => c + c);
  return /^[0-9a-f]{6}$/.test(v) ? `#${v}` : null;
}

export function hsvToHex([h, s, v]: Hsv): string {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return (
    "#" +
    [5, 3, 1]
      .map((n) =>
        Math.round(f(n) * 255)
          .toString(16)
          .padStart(2, "0")
      )
      .join("")
  );
}

/** HSV of a `#rrggbb` colour (anything else reads as black). */
export function hexToHsv(hex: string): Hsv {
  const norm = normalizeHex(hex) ?? "#000000";
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(norm.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return [(h * 60 + 360) % 360, max ? d / max : 0, max];
}
