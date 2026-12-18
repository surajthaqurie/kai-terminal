/** Types for scripts/release/check-release-config.mjs (used by src/__tests__/releaseConfigCheck.test.ts). */
export const RELEASE_ENVIRONMENT: string;
export const TAG: RegExp;
export const BOT: { variable: string; secret: string };
export function tagAllowsUnsigned(workflowText: string): boolean;
export interface ReleaseFacts {
  tag: string;
  packageVersion: string;
  allowUnsigned: boolean;
  release: "none" | "draft" | "published";
  environment: null | { reviewers: number; deploymentPolicy: boolean };
  secrets: { environment: string[]; repository: string[]; organization: string[] };
  variables: Record<string, string>;
  commit?: {
    sha: string;
    defaultBranch: string;
    onDefaultBranch: boolean | null;
    ci: null | { status: string; conclusion?: string | null; url: string };
  };
}
export function evaluateRelease(facts: ReleaseFacts): {
  errors: string[];
  warnings: string[];
  ok: boolean;
  signing: {
    categories: Array<{
      id: string;
      label: string;
      mode: string | null;
      state: string;
      missing: string[];
    }>;
  };
};
export function findToken(
  env?: Record<string, string | undefined>
): { token: string; source: string } | null;
