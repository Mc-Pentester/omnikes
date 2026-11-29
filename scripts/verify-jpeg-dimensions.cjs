#!/usr/bin/env node
"use strict";

// This file is intentionally CommonJS (.cjs); Node.js requires require() here.
// Keep the lint exceptions local to these built-in module imports.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const assert = require("node:assert/strict");

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
]);
const STANDALONE_MARKERS = new Set([
  0x01, 0xd8, 0xd9,
  0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7,
]);

function parseJpegDimensions(input) {
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) {
    throw new Error("File is not a valid JPEG (missing SOI marker).");
  }

  let offset = 2;
  while (offset < data.length) {
    if (data[offset] !== 0xff) {
      throw new Error(`Invalid JPEG marker at byte offset ${offset}.`);
    }
    while (offset < data.length && data[offset] === 0xff) offset++;
    if (offset >= data.length) break;

    const marker = data[offset++];
    if (marker === 0x00) {
      throw new Error("Unexpected stuffed byte before JPEG scan data.");
    }
    if (STANDALONE_MARKERS.has(marker)) {
      if (marker === 0xd9) break;
      continue;
    }
    if (offset + 2 > data.length) {
      throw new Error("Truncated JPEG segment length.");
    }

    const segmentLength = data.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > data.length) {
      throw new Error("Invalid or truncated JPEG segment.");
    }

    if (SOF_MARKERS.has(marker)) {
      if (segmentLength < 8) {
        throw new Error("JPEG frame header is too short to contain dimensions.");
      }
      const height = data.readUInt16BE(offset + 3);
      const width = data.readUInt16BE(offset + 5);
      if (width === 0 || height === 0) {
        throw new Error("JPEG frame dimensions must be greater than zero.");
      }
      return { width, height };
    }

    offset += segmentLength;
  }

  throw new Error("JPEG frame header (SOF) was not found; dimensions cannot be verified.");
}

function runSelfTests() {
  const valid = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    0x01, 0x90, // 400 px high
    0x03, 0xe8, // 1000 px wide
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xd9,
  ]);
  assert.deepEqual(parseJpegDimensions(valid), { width: 1000, height: 400 });
  assert.throws(() => parseJpegDimensions(Buffer.from("not a jpeg")), /not a valid JPEG/i);
  assert.throws(() => parseJpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00])), /truncated/i);
  assert.throws(() => parseJpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), /SOF/i);
  console.log("JPEG dimension parser self-tests: PASS (valid, non-JPEG, truncated, missing SOF)");
}

if (require.main === module) {
  try {
    if (process.argv[2] === "--self-test") {
      runSelfTests();
    } else {
      const filePath = process.argv[2];
      if (!filePath) throw new Error("Usage: node verify-jpeg-dimensions.cjs <image.jpeg> | --self-test");
      const { width, height } = parseJpegDimensions(fs.readFileSync(filePath));
      if (width < 1000 || height < 400) {
        throw new Error(`OmniKes splash logo must be at least 1000x400 pixels; found ${width}x${height}.`);
      }
      console.log(`OmniKes splash logo verified: ${width}x${height}.`);
    }
  } catch (error) {
    console.error(error.message || error);
    process.exitCode = 1;
  }
}

module.exports = { parseJpegDimensions };
