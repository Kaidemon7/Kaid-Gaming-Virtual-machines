#!/usr/bin/env node
/*
 * Extracts the boot configurations that copy.sh/v86 publishes for its
 * "profile" links (the same configs behind ?profile=<id>) into
 * data/profiles.json.
 *
 * The source is the public copy.sh bundle. Profiles only describe boot
 * hardware (disks, states, kernel, memory); names/descriptions come from the
 * Kaid catalog.
 *
 * Usage:
 *   node tools/build-profiles.js
 *   node tools/build-profiles.js --source "C:\path\v86_all.js"
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SOURCE_URL = "https://copy.sh/v86/build/v86_all.js";

function arg(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function extractArray(src) {
  const start = src.indexOf('[{id:"archlinux"');
  if (start < 0) throw new Error("profile array not found");
  let depth = 0;
  let inStr = false;
  let esc = false;
  let quote = "";
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      inStr = true;
      quote = c;
      continue;
    }
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error("profile array has no end");
}

function image(disk) {
  if (!disk || !disk.url) return null;
  const out = { path: disk.url.replace(/^\.?\//, ""), size: Number(disk.size) || 0 };
  if (disk.pa) {
    out.use_parts = true;
    out.fixed_chunk_size = Number(disk.$) || 0;
  }
  if (disk.async === false) out.async = false;
  return out;
}

async function main() {
  const sourcePath = arg("source", "");
  let src;
  if (sourcePath) {
    src = fs.readFileSync(sourcePath, "utf8");
  } else {
    const res = await fetch(SOURCE_URL, { headers: { "user-agent": "kaid-v86-relay" } });
    if (!res.ok) throw new Error("download failed: " + res.status);
    src = await res.text();
  }

  const literal = extractArray(src);
  let raw;
  try {
    raw = new Function("d", "yh", "return " + literal)("images/", true);
  } catch (err) {
    throw new Error("could not evaluate profile array: " + err.message);
  }

  const profiles = {};
  for (const p of raw) {
    if (!p || !p.id) continue;
    const rec = { id: p.id };
    if (p.name) rec.name = p.name;
    if (p.K) rec.memory = Math.round(p.K / 1048576);
    if (p.La) rec.vga_memory = Math.round(p.La / 1048576);
    if (p.ic) rec.cmdline = p.ic;
    if (p.Ua) rec.acpi = true;
    if (p.fc) rec.boot_order = p.fc;
    if (p.bc) rec.network = p.bc;

    const disks = {
      hda: p.Y,
      hdb: p.Cc,
      cdrom: p.ca,
      fda: p.ea,
      fdb: p.lc,
      multiboot: p.Jc,
      bzimage: p.hc,
      initrd: p.Ec,
    };
    for (const [key, disk] of Object.entries(disks)) {
      const img = image(disk);
      if (img) rec[key] = img;
    }
    if (p.state && p.state.url) rec.initial_state = p.state.url.replace(/^\.?\//, "");
    if (p.filesystem && p.filesystem.Fg) {
      rec.filesystem = { baseurl: p.filesystem.Fg.replace(/^\.?\//, "") };
      if (p.filesystem.bk && p.filesystem.bk.url) {
        rec.filesystem.basefs = p.filesystem.bk.url.replace(/^\.?\//, "");
      }
    }
    if (p.J) rec.homepage = p.J;

    profiles[p.id] = rec;
  }

  const out = {
    generated: new Date().toISOString(),
    source: sourcePath || SOURCE_URL,
    count: Object.keys(profiles).length,
    profiles,
  };
  const outPath = arg("out", path.join(ROOT, "data", "profiles.json"));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log("profiles:", out.count, "->", outPath);
}

main().catch((err) => {
  console.error(err.stack || err);
  process.exit(1);
});
