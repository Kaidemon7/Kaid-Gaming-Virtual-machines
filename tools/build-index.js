#!/usr/bin/env node
/*
 * Builds data/index.json from a `7z l -slt` listing of the split archive.
 *
 * The release archive is non-solid and stored with Method = Copy, so the
 * listing order is the packed-stream order and every file begins at the
 * running sum of the previous files' Packed Size values.
 *
 * Usage:
 *   ﻿7z l -slt v86-all-os-images.7z.001 > v86-list.txt
 *   node tools/build-index.js --list v86-list.txt
 *
 * The generated offsets are relative to the start of the 7z data stream
 * (i.e. 32 bytes into volume .001).
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

function arg(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const LIST_PATH = arg("list", path.join(ROOT, "v86-list.txt"));
const OUT_PATH = arg("out", path.join(ROOT, "data", "index.json"));

function readListing(file) {
  const raw = fs.readFileSync(file);
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    return raw.subarray(2).toString("utf16le");
  }
  const text = raw.toString("utf8");
  return text.includes("\u0000") ? raw.toString("utf16le") : text;
}

function main() {
  const text = readListing(LIST_PATH);
  const lines = text.split(/\r?\n/);

  // Data entries start after the first separator line.
  let started = false;
  let current = null;
  const entries = [];

  function flush() {
    if (current && current.Path) entries.push(current);
    current = null;
  }

  for (const line of lines) {
    if (!started) {
      if (/^-{5,}$/.test(line.trim())) started = true;
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    const eq = line.indexOf(" = ");
    const key = eq >= 0 ? line.slice(0, eq) : line;
    const value = eq >= 0 ? line.slice(eq + 3) : "";
    if (key === "Path") {
      flush();
      current = { Path: value };
    } else if (current) {
      current[key] = value;
    }
  }
  flush();

  const index = {};
  let offset = 0;
  let count = 0;
  let packedTotal = 0;

  for (const entry of entries) {
    const attrs = entry.Attributes || "";
    if (/(^|[^A-Za-z])D([^A-Za-z]|$)/.test(attrs)) continue;

    let rel = entry.Path.replace(/\\/g, "/");
    while (rel.startsWith("./")) rel = rel.slice(2);
    if (!rel || rel.includes("..")) continue;

    const size = Number(entry.Size) || 0;
    const packed = Number(entry["Packed Size"]) || 0;
    if (size === 0 && packed === 0) continue;

    index[rel] = { size, offset };
    offset += packed;
    packedTotal += packed;
    count++;
  }

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(index));

  console.log("files:", count);
  console.log("packed data bytes:", packedTotal);
  console.log("last byte:", offset - 1);
  console.log("wrote", OUT_PATH);
}

main();
