/** Caller-only hint, never the phone itself or another player's identity. */
export function gameAreaCode(verifiedPhone: string | null): string | undefined {
  return /^\+1([2-9]\d{2})[2-9]\d{6}$/.exec(verifiedPhone ?? "")?.[1];
}
