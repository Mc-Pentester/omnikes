export const CLOCK_ROLLBACK_TOLERANCE_MS = 2 * 60 * 1000;

export function isClockRollbackDetected(nowMs: number, highWaterMarkMs: number): boolean {
  return Number.isFinite(nowMs) &&
    Number.isFinite(highWaterMarkMs) &&
    nowMs + CLOCK_ROLLBACK_TOLERANCE_MS < highWaterMarkMs;
}

export function nextClockHighWaterMark(nowMs: number, previousMs: number | null): number {
  return Math.max(nowMs, previousMs !== null && Number.isFinite(previousMs) ? previousMs : 0);
}
