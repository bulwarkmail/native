/**
 * Server rules: a region of the filters script that the mail host's own
 * tooling manages (an admin panel's block list, a forward set up outside
 * the app), typically an `include` of a script of its own.
 *
 *   # --- Server rules (managed outside Bulwark) ---
 *   include :personal :optional "host-rules";
 *   # --- End of server rules ---
 *
 * Bulwark keeps the region verbatim, first after `require`, never shows it as
 * an editable rule, and keeps the script active while the region is there.
 */
import { lineAt, pastLine, topLevelCommentLines } from './scan';

export const SERVER_RULES_BEGIN = '# --- Server rules (managed outside Bulwark) ---';
export const SERVER_RULES_END = '# --- End of server rules ---';

/**
 * Take the first server rules region out of `content`. `serverRules` is
 * what sits between the markers, trimmed ('' when there is none or the end
 * marker is missing, in which case `content` is returned as it is).
 */
export function extractServerRules(content: string): { cleaned: string; serverRules: string } {
  const begin = findMarkerLine(content, SERVER_RULES_BEGIN, 0);
  if (begin === -1) return { cleaned: content, serverRules: '' };
  const interiorStart = pastLine(content, begin);
  const end = findMarkerLine(content, SERVER_RULES_END, interiorStart);
  if (end === -1) return { cleaned: content, serverRules: '' };
  const after = pastLine(content, end);
  return {
    cleaned: content.slice(0, begin) + content.slice(after),
    serverRules: content.slice(interiorStart, end).trim(),
  };
}

/** The region as the generator writes it. */
export function renderServerRules(serverRules: string): string[] {
  return [SERVER_RULES_BEGIN, serverRules.trim(), SERVER_RULES_END];
}

function findMarkerLine(content: string, marker: string, from: number): number {
  return topLevelCommentLines(content).find((start) => start >= from && lineAt(content, start).trim() === marker) ?? -1;
}
