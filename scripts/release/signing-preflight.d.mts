/** Types for scripts/release/signing-preflight.mjs (used by src/__tests__/releaseConfigCheck.test.ts). */
export interface SigningMode {
  id: string;
  secrets: string[];
  vars?: string[];
}
export interface SigningCategory {
  id: string;
  label: string;
  modeVar?: string;
  modes: SigningMode[];
}
export const CATEGORIES: SigningCategory[];
