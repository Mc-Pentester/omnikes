import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// Load local environment files for PostgreSQL integration tests.
// Existing process environment variables always take precedence.
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile('.env.local');
  } catch {
    // .env.local is optional.
  }

  try {
    process.loadEnvFile('.env');
  } catch {
    // .env is optional; database access is configured below.
  }
}

function validateTestDatabaseUrl(
  rawUrl: string | undefined,
  expectedDatabase: string,
): URL {
  if (!rawUrl) {
    throw new Error(
      `Missing database URL. Expected the isolated test database "${expectedDatabase}".`,
    );
  }

  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Invalid PostgreSQL database URL for the test environment.');
  }

  const databaseName = decodeURIComponent(url.pathname.replace(/^\\/+/, ''));

  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    url.port !== '5432' ||
    databaseName !== expectedDatabase
  ) {
    throw new Error(
      `Unsafe test database target. Expected 127.0.0.1:5432/${expectedDatabase}.`,
    );
  }

  return url;
}

if (process.env.CI === 'true') {
  // The main GitHub Actions test job uses this dedicated PostgreSQL service DB.
  validateTestDatabaseUrl(process.env.DATABASE_URL, 'omnikes_ci');
} else {
  // Never fall back to .env DATABASE_URL locally: it may point to development data.
  const testDatabaseUrl = process.env.TEST_DATABASE_URL;
  validateTestDatabaseUrl(testDatabaseUrl, 'omnikes_test');

  // Prisma reads DATABASE_URL when its module is initialized.
  process.env.DATABASE_URL = testDatabaseUrl;
}

// Set required environment variables for tests.
// This is a test-only secret, not for production.
process.env.SESSION_SECRET = 'test-secret-for-vitest-environment-only-32chars';

// Cleanup after each test.
afterEach(() => {
  cleanup();
});
