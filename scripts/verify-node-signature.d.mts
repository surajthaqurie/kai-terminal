/** Types for scripts/verify-node-signature.mjs (used by src/__tests__/nodeSignature.test.ts). */
import type { spawnSync } from "node:child_process";
export const KEYS_DIR: string;
export function parseTrustedFingerprints(
  text: string
): Array<{ fingerprint: string; name: string }>;
export function parseVerifyStatus(status: string): {
  ok: boolean;
  signer: string | null;
  problems: string[];
};
export function findGpg(options?: {
  env?: Record<string, string | undefined>;
  platform?: string;
  run?: typeof spawnSync;
}): string;
export function gpgPathStyle(
  gpg: string,
  options?: { platform?: string; run?: typeof spawnSync }
): (path: string) => string;
export function verifyDetachedSignature(options: {
  data: Uint8Array;
  signature: Uint8Array;
  keysDir?: string;
  gpg?: string;
}): { signer: string; name: string };
