/** Types for scripts/ipc-contract.mjs (used by src/__tests__/ipcContract.test.ts). */
export interface CommandParam {
  name: string;
  type: string;
  optional: boolean;
}
export interface RustCommand {
  name: string;
  file: string;
  snakeCase: boolean;
  params: CommandParam[];
}
export interface FrontendCall {
  command: string;
  /** Keys of a literal argument object; `[]` when none are sent; null when not knowable. */
  keys: string[] | null;
  file: string;
  line: number;
}
export interface DynamicCall {
  file: string;
  line: number;
}
export interface ContractInputs {
  registered: string[];
  commands: Map<string, RustCommand>;
  calls: FrontendCall[];
  dynamic: DynamicCall[];
}
export function registeredCommands(libRs: string): string[];
export function rustCommands(
  files: Array<{ file: string; text: string }>
): Map<string, RustCommand>;
export function camelCase(name: string): string;
export function frontendCalls(
  file: string,
  text: string
): { calls: FrontendCall[]; dynamic: DynamicCall[] };
export function checkContract(inputs: {
  registered: string[];
  commands: Map<string, RustCommand>;
  calls: FrontendCall[];
  dynamic: DynamicCall[];
  uninvokedByDesign?: Record<string, string>;
}): string[];
export function loadContractInputs(root?: string): ContractInputs;
export function loadUninvokedByDesign(root?: string): Record<string, string>;
