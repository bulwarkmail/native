/**
 * Bumped whenever account-scoped stores are cleared or switched (account switch,
 * sign-out). Editors and async mail actions capture the epoch + active login id
 * when they open or start, and abort without writing if either changed.
 */
let epoch = 0;

export function currentStoreEpoch(): number {
  return epoch;
}

export function bumpStoreEpoch(): void {
  epoch++;
}

/** Whether the originating login and store epoch still match the active session. */
export function isSameLoginEpoch(
  capturedLogin: string | null | undefined,
  capturedEpoch: number,
  currentLogin: string | null | undefined,
): boolean {
  return epoch === capturedEpoch && (capturedLogin ?? null) === (currentLogin ?? null);
}
