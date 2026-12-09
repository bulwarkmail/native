/**
 * The script the server builds for VacationResponse (RFC 9661 §4). It can
 * only be changed through VacationResponse/set, never SieveScript/set.
 * Stalwart before 1.2 names it `vacation`; 1.2.0 renamed it `managed`
 * (reserved), without migrating: an upgraded server can hold both.
 */
export const LEGACY_VACATION_SCRIPT_NAME = 'vacation';
export const MANAGED_SCRIPT_NAME = 'managed';

const lower = (name: string) => name.toLowerCase();

/** Name match is case-insensitive, as Stalwart's is. */
export function isServerScript(name: string): boolean {
  const n = lower(name);
  return n === MANAGED_SCRIPT_NAME || n === LEGACY_VACATION_SCRIPT_NAME;
}

export function splitServerScripts<T extends { name: string }>(scripts: T[]): {
  /** The server's vacation script: `managed` when present (1.2+), else `vacation`. */
  vacationScript: T | undefined;
  /** The name an `include` must use: `managed` when present, else `vacation`. */
  vacationScriptName: string;
  /** Every other script; never `managed` or `vacation`. */
  filters: T[];
} {
  const managed = scripts.find((s) => lower(s.name) === MANAGED_SCRIPT_NAME);
  const vacationScript = managed ?? scripts.find((s) => lower(s.name) === LEGACY_VACATION_SCRIPT_NAME);
  return {
    vacationScript,
    vacationScriptName: managed ? MANAGED_SCRIPT_NAME : LEGACY_VACATION_SCRIPT_NAME,
    filters: scripts.filter((s) => !isServerScript(s.name)),
  };
}
