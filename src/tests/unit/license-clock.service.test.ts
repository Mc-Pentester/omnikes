import { describe, expect, it } from 'vitest';
import {
  CLOCK_ROLLBACK_TOLERANCE_MS,
  isClockRollbackDetected,
  nextClockHighWaterMark,
} from '@omnikes/services/license-clock.service';

describe('central license clock checkpoint', () => {
  it('does not flag normal clock drift within the tolerance', () => {
    const checkpoint = 1_800_000_000_000;
    expect(isClockRollbackDetected(checkpoint - CLOCK_ROLLBACK_TOLERANCE_MS, checkpoint)).toBe(false);
    expect(isClockRollbackDetected(checkpoint - CLOCK_ROLLBACK_TOLERANCE_MS + 1, checkpoint)).toBe(false);
  });

  it('detects a wall-clock rollback beyond the tolerance', () => {
    const checkpoint = 1_800_000_000_000;
    expect(isClockRollbackDetected(checkpoint - CLOCK_ROLLBACK_TOLERANCE_MS - 1, checkpoint)).toBe(true);
  });

  it('never lowers the persisted high-water mark', () => {
    const checkpoint = 1_800_000_000_000;
    expect(nextClockHighWaterMark(checkpoint - 60_000, checkpoint)).toBe(checkpoint);
    expect(nextClockHighWaterMark(checkpoint + 60_000, checkpoint)).toBe(checkpoint + 60_000);
    expect(nextClockHighWaterMark(checkpoint, null)).toBe(checkpoint);
  });
});
