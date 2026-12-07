#!/usr/bin/env node
"use strict";

const fs = require("node:fs");

function validate(apiUrl, publicKey, source) {
  if (!apiUrl || !apiUrl.trim()) {
    throw new Error(`${source}: OMNIKES_LICENSE_API_URL is missing. Configure the GitHub Actions repository variable.`);
  }
  if (!/^https:\/\//i.test(apiUrl.trim())) {
    throw new Error(`${source}: OMNIKES_LICENSE_API_URL must be an HTTPS URL.`);
  }
  let parsed;
  try { parsed = new URL(apiUrl.trim()); }
  catch { throw new Error(`${source}: OMNIKES_LICENSE_API_URL is not a valid URL.`); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${source}: license API URL must not contain credentials, query parameters, or fragments.`);
  }
  if (!publicKey || !publicKey.trim()) {
    throw new Error(`${source}: OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI is missing. Configure the matching public key as a GitHub Actions repository variable.`);
  }
  let bytes;
  try { bytes = Buffer.from(publicKey.trim(), "base64"); }
  catch { throw new Error(`${source}: public key is not valid base64.`); }
  if (bytes.length !== 44 || bytes.toString("base64") !== publicKey.trim()) {
    throw new Error(`${source}: Ed25519 SPKI public key must be canonical base64 encoding of exactly 44 bytes.`);
  }
  return { apiUrl: apiUrl.trim().replace(/\/$/, ""), publicKeySpki: publicKey.trim() };
}

try {
  const mode = process.argv[2];
  if (mode === "--environment") {
    validate(process.env.OMNIKES_LICENSE_API_URL, process.env.OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI, "Build environment");
    console.log("Central license platform build configuration: PASS");
  } else if (mode === "--file") {
    const file = process.argv[3];
    if (!file || !fs.existsSync(file)) throw new Error("Generated license-platform-config.json is missing.");
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    const expected = validate(process.env.OMNIKES_LICENSE_API_URL, process.env.OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI, "Build environment");
    if (config.apiUrl !== expected.apiUrl) throw new Error("Packaged license API URL does not match the validated build configuration.");
    if (config.publicKeySpki !== expected.publicKeySpki) throw new Error("Packaged license public key does not match the validated build configuration.");
    console.log("Generated central license platform config verified: PASS");
  } else {
    throw new Error("Usage: verify-license-platform-config.cjs --environment | --file <path>");
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
