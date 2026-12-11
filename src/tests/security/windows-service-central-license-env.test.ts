import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('Windows service central-license environment forwarding', () => {
  const source = readFileSync('installer/OmniKesService.cs', 'utf8');

  it('loads only the public central-license settings from the protected app environment file', () => {
    expect(source).toContain('ApplyCentralLicenseConfiguration(env, Path.Combine(app, ".env"))');
    expect(source).toContain('key != "OMNIKES_LICENSE_API_URL"');
    expect(source).toContain('key != "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI"');
    expect(source).toContain('environment["OMNIKES_LICENSE_API_URL"] = parsedUrl.AbsoluteUri.TrimEnd(\'/\')');
    expect(source).toContain('environment["OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI"] = publicKeySpki');
  });

  it('rejects partial or malformed central-license configuration without importing other secrets', () => {
    expect(source).toContain('Central license configuration is incomplete');
    expect(source).toContain('String.Equals(parsedUrl.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)');
    expect(source).toContain('keyBytes.Length != 44');
    expect(source).not.toContain('OMNIKES_LICENSE_ED25519_PRIVATE_KEY');
    expect(source).not.toContain('env.Add(');
  });

  it('keeps central licensing optional when both public settings are absent', () => {
    expect(source).toContain('if (!hasApiUrl && !hasPublicKey) return;');
  });
});
