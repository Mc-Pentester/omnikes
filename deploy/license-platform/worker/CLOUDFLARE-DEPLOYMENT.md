# Cloudflare deployment

The `omnikes-license-api` Worker is deployed from this directory.

- Production branch: `main`
- Worker entry point: `src/index.ts`
- Build command: `npm install`
- Deploy command: `npx wrangler deploy --config wrangler.temporary.toml`

This file documents the deployment configuration. It does not contain secrets or change runtime behavior.
