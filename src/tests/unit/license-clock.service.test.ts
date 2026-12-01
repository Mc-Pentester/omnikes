import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLOCK_ROLLBACK_TOLERANCE_MS,
  isClockRollbackDetected,
  nextClockHighWaterMark,
  readClockCheckpoint,
  writeClockCheckpoint,
} from '@omnikes/services/license-clock.service';

describe('central license clock checkpoint', () => {
  let stateDirectory: string;
  const installationId = 'install-identity-0000000000000001';
  const secret = 'A'.repeat(43);

  beforeEach(async () => {
    stateDirectory = await mkdtemp(path.join(tmpdir(), 'omnikes-clock-'));
  });

  afterEach(async () => {
    await rm(stateDirectory, { recursive: true, force: true });
  });

  it('does not flag normal clock drift within the tolerance', () => {
    const checkpoint = 1_800_000_000_000;
    expect(isClockRollbackDetected(checkpoint - CLOCK_ROLLBACK_TOLERANCE_MS, checkpoint)).toBe(false);
    expect(isClockRollbackDetected(checkpoint - CLOCK_ROLLBACK_TOLERANCE_MS + 1, checkpoint)).toBe(false);
  });

  it('detects a wall-clock rollback beyond the tolerance', () => {
    const checkpoint = 1_800_000_000_000;
    expect(isClockRollbackDetected(checkpoint - CLOCK_ROLLBACK_TOLERANCE_MS - 1, checkpoint)).toBe(true);
  });

  it('never lowers the in-memory high-water mark', () => {
    const checkpoint = 1_800_000_000_000;
    expect(nextClockHighWaterMark(checkpoint - 60_000, checkpoint)).toBe(checkpoint);
    expect(nextClockHighWaterMark(checkpoint + 60_000, checkpoint)).toBe(checkpoint + 60_000);
    expect(nextClockHighWaterMark(checkpoint, null)).toBe(checkpoint);
  });

  it('persists and authenticates the checkpoint for this installation', async () => {
    const checkpoint = 1_800_000_000_000;
    await expect(readClockCheckpoint(stateDirectory, installationId, secret)).resolves.toBeNull();
    await expect(writeClockCheckpoint(stateDirectory, installationId, secret, checkpoint)).resolves.toBe(checkpoint);
    await expect(readClockCheckpoint(stateDirectory, installationId, secret)).resolves.toBe(checkpoint);
    await expect(readClockCheckpoint(stateDirectory, 'another-installation-00000001', secret))
      .rejects.toThrow('CLOCK_CHECKPOINT_INVALID');
    await expect(readClockCheckpoint(stateDirectory, installationId, 'B'.repeat(43)))
      .rejects.toThrow('CLOCK_CHECKPOINT_INVALID');
  });

  it('does not lower an existing protected checkpoint', async () => {
    const checkpoint = 1_800_000_000_000;
    await writeClockCheckpoint(stateDirectory, installationId, secret, checkpoint);
    await expect(writeClockCheckpoint(stateDirectory, installationId, secret, checkpoint - 3_600_000))
      .resolves.toBe(checkpoint);
    await expect(readClockCheckpoint(stateDirectory, installationId, secret)).resolves.toBe(checkpoint);
  });

  it('fails closed when the checkpoint payload has been modified', async () => {
    const checkpoint = 1_800_000_000_000;
    await writeClockCheckpoint(stateDirectory, installationId, secret, checkpoint);
    const file = path.join(stateDirectory, 'clock-checkpoint.json');
    const record = JSON.parse(await readFile(file, 'utf8')) as { observedAtMs: number };
    record.observedAtMs += 60_000;
    await writeFile(file, JSON.stringify(record), 'utf8');
    await expect(readClockCheckpoint(stateDirectory, installationId, secret))
      .rejects.toThrow('CLOCK_CHECKPOINT_INVALID');
  });
});
