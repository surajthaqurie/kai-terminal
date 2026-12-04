import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCREEN_CAPTIONS } from '../data/screens';

/* Build-time only (the site is statically exported): reads public/screens/ so every
   screenshot in the folder is shown, newest first, with its real pixel size. */
export type Screen = {
  src: string;
  title: string;
  body: string;
  alt: string;
  version?: string;
  taken?: string;
  width: number;
  height: number;
};

const DIR = join(process.cwd(), 'public', 'screens');
const IMAGE = /\.(png|jpe?g|webp)$/i;
const FALLBACK = { width: 1280, height: 800 };

/* PNG keeps width and height at bytes 16–23 of its header. Other formats fall back to
   16:10, which the CSS crops to nothing visible. */
function sizeOf(path: string): { width: number; height: number } {
  try {
    const head = readFileSync(path).subarray(0, 24);
    if (head.length === 24 && head.readUInt32BE(0) === 0x89504e47) {
      return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
    }
  } catch { /* use the fallback */ }
  return FALLBACK;
}

function titleFrom(file: string): string {
  const words = file.replace(IMAGE, '').replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function getScreens(): Screen[] {
  let files: string[] = [];
  try {
    files = readdirSync(DIR).filter((f) => IMAGE.test(f));
  } catch {
    return [];
  }
  const byFile = new Map(SCREEN_CAPTIONS.map((c, i) => [c.file, { ...c, order: i }]));

  const screens = files.map((file) => {
    const c = byFile.get(file);
    const size = sizeOf(join(DIR, file));
    return {
      src: `/screens/${file}`,
      title: c?.title ?? titleFrom(file),
      body: c?.body ?? '',
      alt: c?.alt ?? `Kai Terminal screenshot: ${titleFrom(file)}`,
      version: c?.version,
      taken: c?.taken,
      order: c ? c.order : -1,
      ...size,
    };
  });

  // Newest first; uncaptioned (just added) files lead; same date keeps the caption order.
  screens.sort((a, b) => {
    if (!a.taken || !b.taken) return a.taken ? 1 : b.taken ? -1 : a.src.localeCompare(b.src);
    return b.taken.localeCompare(a.taken) || a.order - b.order;
  });
  return screens.map(({ order: _order, ...s }) => s);
}
