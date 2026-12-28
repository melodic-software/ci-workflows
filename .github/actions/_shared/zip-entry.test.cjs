"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { zipOf } = require("#scripts/zip-fixtures.cjs");
const { extractFileFromZipBuffer } = require("./zip-entry.mjs");

const target = "report.json";
const limits = { maxZipBytes: 1024, maxEntryBytes: 64 };
const read = (zip, options = limits) => extractFileFromZipBuffer(zip, target, options);
const directory = (zip) => zip.indexOf(Buffer.from("PK\x01\x02"));

test("stored and deflated entries accept exact byte limits, including a nested basename", () => {
  const text = "é".repeat(32);
  for (const method of [0, 8]) {
    const zip = zipOf(`sub/${target}`, text, method);
    assert.equal(read(zip, { ...limits, maxZipBytes: zip.length }), text);
    assert.equal(read(zip, { ...limits, maxZipBytes: zip.length - 1 }), null);
    assert.equal(read(zip, { ...limits, maxEntryBytes: 63 }), null);
    assert.equal(read(zipOf(target, "a".repeat(65), method)), null);
  }
});

test("lying sizes cannot bypass decompression bounds or truncate a stored payload", () => {
  for (const method of [0, 8]) {
    for (const length of [10, 8192]) {
      const zip = zipOf(target, "x".repeat(length), method);
      zip.writeUInt32LE(1, directory(zip) + 24);
      zip.writeUInt32LE(1, 22);
      assert.equal(read(zip), null);
    }
    const inconsistent = zipOf(target, "test", method);
    inconsistent.writeUInt32LE(1, 22);
    assert.equal(read(inconsistent), null);
  }
});

test("only safe relative paths qualify, and the local and central names must agree", () => {
  for (const prefix of ["/", "../", "nested/../", "dir\\", "C:/", "nested/\0/"]) {
    assert.equal(read(zipOf(prefix + target, "text")), null);
  }
  const mismatch = zipOf(`dir/${target}`, "text");
  mismatch.write("../x", 30);
  assert.equal(read(mismatch), null);
});

test("every truncated prefix, truncated deflate stream and overlapping payload fails closed", () => {
  const zip = zipOf(target, "some data", 8);
  for (let length = 0; length < zip.length; length++) {
    assert.equal(read(zip.subarray(0, length)), null);
  }
  for (const size of [1, zip.length]) {
    const damaged = Buffer.from(zip);
    damaged.writeUInt32LE(size, 18);
    damaged.writeUInt32LE(size, directory(zip) + 20);
    assert.equal(read(damaged), null);
  }
});

test("stored payloads with corrupted bytes or encrypted flags are rejected", () => {
  const corrupt = zipOf(target, "data");
  corrupt.write("fake", directory(corrupt) - 4);
  assert.equal(read(corrupt), null);
  const encrypted = zipOf(target, "data");
  encrypted.writeUInt16LE(1, 6);
  encrypted.writeUInt16LE(1, directory(encrypted) + 8);
  assert.equal(read(encrypted), null);
});

test("streaming ZIPs can supply lengths and CRC in a data descriptor", () => {
  const zip = zipOf(target, "streamed", 8);
  const start = directory(zip);
  const descriptor = zip.subarray(14, 26);
  const local = Buffer.from(zip.subarray(0, start));
  local.writeUInt16LE(8, 6);
  local.fill(0, 14, 26);
  const central = Buffer.from(zip.subarray(start));
  central.writeUInt16LE(8, 8);
  central.writeUInt32LE(start + descriptor.length, central.length - 6);
  assert.equal(read(Buffer.concat([local, descriptor, central])), "streamed");
});
