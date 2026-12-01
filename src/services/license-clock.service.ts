import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const CLOCK_ROLLBACK_TOLERANCE_MS = 2 * 60 * 1000;

interface ClockCheckpointFile {
  version: 1;
  installationId: string;
  observedAtMs: number;
  mac: string;
}

let checkpointWriteQueue: Promise<unknown> = Promise.resolve();

export function isClockRollbackDetected(nowMs: number, highWaterMarkMs: number): boolean {
  return Number.isFinite(nowMs) &&
    Number.isFinite(highWaterMarkMs) &&
    nowMs + CLOCK_ROLLBACK_TOLERANCE_MS < highWaterMarkMs;
}

export function nextClockHighWaterMark(nowMs: number, previousMs: number | null): number {
  return Math.max(nowMs, previousMs !== null && Number.isFinite(previousMs) ? previousMs : 0);
}

function checkpointPath(stateDirectory: string): string {
  if (!stateDirectory.trim()) throw new Error('CLOCK_STATE_DIRECTORY_NOT_CONFIGURED');
  return path.join(stateDirectory, 'clock-checkpoint.json');
}

function checkpointMac(installationId: string, observedAtMs: number, secret: string): string {
  return createHmac('sha256', secret)
    .update(`omnikes-clock-v1|${installationId}|${observedAtMs}`)
    .digest('hex');
}

export async function readClockCheckpoint(
  stateDirectory: string,
  installationId: string,
  secret: string,
): Promise<number | null> {
  if (!installationId || !secret) throw new Error('CLOCK_CHECKPOINT_IDENTITY_INVALID');
  let source: string;
  try {
    source = await readFile(checkpointPath(stateDirectory), 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw new Error('CLOCK_CHECKPOINT_UNAVAILABLE');
  }

  let record: ClockCheckpointFile;
  try {
    record = JSON.parse(source) as ClockCheckpointFile;
  } catch {
    throw new Error('CLOCK_CHECKPOINT_INVALID');
  }

  if (record.version !== 1 ||
      record.installationId !== installationId ||
      !Number.isSafeInteger(record.observedAtMs) ||
      record.observedAtMs <= 0 ||
      typeof record.mac !== 'string' ||
      !/^[a-f0-9]{64}$/.test(record.mac)) {
    throw new Error('CLOCK_CHECKPOINT_INVALID');
  }

  const expected = Buffer.from(checkpointMac(installationId, record.observedAtMs, secret), 'hex');
  const actual = Buffer.from(record.mac, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error('CLOCK_CHECKPOINT_INVALID');
  }

  return record.observedAtMs;
}

export async function writeClockCheckpoint(
  stateDirectory: string,
  installationId: string,
  secret: string,
  observedAtMs: number,
): Promise<number> {
  const operation = checkpointWriteQueue.then(async () => {
    const existing = await readClockCheckpoint(stateDirectory, installationId, secret);
    const highWaterMark = nextClockHighWaterMark(observedAtMs, existing);
    const record: ClockCheckpointFile = {
      version: 1,
      installationId,
      observedAtMs: highWaterMark,
      mac: checkpointMac(installationId, highWaterMark, secret),
    };
    const target = checkpointPath(stateDirectory);
    await mkdir(stateDirectory, { recursive: true });
    const temporary = `${target}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, target);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw new Error('CLOCK_CHECKPOINT_WRITE_FAILED');
    }
    return highWaterMark;
  });
  checkpointWriteQueue = operation.then(() => undefined, () => undefined);
  return operation;
}
