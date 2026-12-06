#!/usr/bin/env node
/*
 * Builds data/catalog.json from:
 *   1. The authoritative OS list in "Kaid Gaming-BlueVersion.html"
 *      (var baseCatalog = [...]).
 *   2. data/profiles.json (boot hardware from copy.sh/v86 profiles).
 *   3. data/index.json (every file stored in the GitHub Release volumes).
 *
 * A catalog entry is bootable when all of its files can be resolved to the
 * release index. Each entry gets a "boot" object describing exactly which
 * v86 devices to attach and where the bytes live.
 *
 * Usage:
 *   node tools/build-catalog.js
 *   node tools/build-catalog.js --html "C:\path\Kaid Gaming-BlueVersion.html"
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

function arg(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const HTML_PATH = arg(
  "html",
  "C:\\Users\\dulak\\OneDrive\\Documents\\Kaid Gaming-BlueVersion.html"
);
const INDEX_PATH = arg("index", path.join(ROOT, "data", "index.json"));
const PROFILES_PATH = arg("profiles", path.join(ROOT, "data", "profiles.json"));
const OUT_PATH = arg("out", path.join(ROOT, "data", "catalog.json"));

function loadBaseCatalog(htmlPath) {
  const src = fs.readFileSync(htmlPath, "utf8");
  const start = src.indexOf("var baseCatalog = [");
  if (start < 0) throw new Error("baseCatalog not found in " + htmlPath);
  const open = src.indexOf("[", start);
  const close = src.indexOf("\n  ];", open);
  if (close < 0) throw new Error("end of baseCatalog not found");
  return new Function("return " + src.slice(open, close + 5))();
}

const index = JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));
const profileData = JSON.parse(fs.readFileSync(PROFILES_PATH, "utf8"));
const profiles = profileData.profiles || {};
const allPaths = Object.keys(index);

function encodeSegments(p) {
  return String(p).split("/").map(encodeURIComponent).join("/");
}

function urlFor(p) {
  return "/" + encodeSegments(p);
}

/** Returns chunk metadata for a split image path such as "images/x/.img". */
function partsInfo(dirPath, extension, declaredSize) {
  const prefix = dirPath + "/";
  const chunkFiles = allPaths.filter(
    (p) => p.startsWith(prefix) && p.endsWith(extension) && /(^|\/)\d+-\d+/.test(p)
  );
  if (!chunkFiles.length) return null;

  const chunks = chunkFiles
    .map((p) => {
      const m = p.slice(prefix.length).match(/^(\d+)-(\d+)/);
      return { path: p, start: Number(m[1]), end: Number(m[2]) };
    })
    .sort((a, b) => a.start - b.start);

  const chunkSize = chunks[0].end - chunks[0].start;
  let expectedStart = 0;
  let contiguous = true;
  for (const c of chunks) {
    if (c.start !== expectedStart || c.end - c.start !== chunkSize) {
      contiguous = false;
      break;
    }
    expectedStart = c.end;
  }

  const needed = Number(declaredSize) || 0;
  const complete = contiguous && (!needed || expectedStart >= needed);
  return {
    count: chunks.length,
    chunkSize,
    covered: expectedStart,
    complete,
    first: chunks[0].path,
  };
}

/** Resolve a profile/disk path to a browser-loadable image descriptor. */
function resolveImage(raw, declaredSize) {
  if (!raw || !raw.path) return null;
  const p = raw.path;
  const size = Number(declaredSize || raw.size) || 0;

  // Split/chunked directory: "images/foo/.img", "images/bar/.img.zst", ...
  const marker = p.match(/^(.*)\/(\.[^/]+)$/);
  if (marker) {
    const info = partsInfo(marker[1], marker[2], size);
    if (!info) return null;
    const out = {
      url: urlFor(p),
      size,
      use_parts: true,
      fixed_chunk_size: info.chunkSize,
      chunks: info.count,
    };
    if (!info.complete) out.partial = true;
    return out;
  }

  if (!index[p]) return null;
  const out = { url: urlFor(p), size: size || index[p].size };
  if (p.endsWith(".zst")) out.decompress = "zstd";
  return out;
}

function bootOrderFor(disks) {
  if (disks.fda) return 0x321;
  if (disks.hda) return 0x312;
  return 0x123;
}

function buildBootFromProfile(profile, base) {
  const boot = { disks: {} };
  let any = false;
  let partial = false;

  for (const key of ["hda", "hdb", "cdrom", "fda", "fdb", "multiboot", "bzimage", "initrd"]) {
    const img = resolveImage(profile[key], profile[key] && profile[key].size);
    if (img) {
      boot.disks[key] = img;
      any = true;
      if (img.partial) partial = true;
    } else if (profile[key]) {
      boot.missing = boot.missing || [];
      boot.missing.push(key + ": " + profile[key].path);
    }
  }

  if (profile.initial_state && index[profile.initial_state]) {
    boot.initial_state = {
      url: urlFor(profile.initial_state),
      size: index[profile.initial_state].size,
    };
    any = true;
  } else if (profile.initial_state) {
    boot.missing = boot.missing || [];
    boot.missing.push("initial_state: " + profile.initial_state);
  }

  if (profile.filesystem && profile.filesystem.baseurl) {
    const baseurl = profile.filesystem.baseurl;
    const hasFiles = allPaths.some((p) => p.startsWith(baseurl));
    if (hasFiles) {
      boot.filesystem = { baseurl: "/" + encodeSegments(baseurl) };
      if (profile.filesystem.basefs && index[profile.filesystem.basefs]) {
        boot.filesystem.basefs = urlFor(profile.filesystem.basefs);
      }
      any = true;
    }
  }

  if (!any) return null;
  boot.memory = Number(profile.memory) || Number(base.memory) || 64;
  if (profile.vga_memory) boot.vga_memory = Number(profile.vga_memory);
  if (profile.cmdline) boot.cmdline = profile.cmdline;
  else if (base.cmdline) boot.cmdline = base.cmdline;
  if (profile.acpi) boot.acpi = true;
  boot.boot_order = profile.boot_order || bootOrderFor(boot.disks);
  if (profile.network) boot.network = profile.network;
  if (partial) boot.partial = true;
  return boot;
}

function buildBootFromCatalog(base) {
  if (!base.file) return null;
  const file = String(base.file).replace(/\\/g, "/");
  const medium = base.medium || "hda";
  const key =
    medium === "cdrom" ? "cdrom" : medium === "bzimage" ? "bzimage" : medium === "hda" ? "hda" : "fda";
  const img = resolveImage({ path: "images/" + file, size: Number(base.size) || 0 }, base.size);
  if (!img) return null;
  const boot = {
    disks: { [key]: img },
    memory: Number(base.memory) || 64,
    boot_order: bootOrderFor({ [key]: img }),
  };
  if (base.cmdline) boot.cmdline = base.cmdline;
  if (img.partial) boot.partial = true;
  return boot;
}

function kindOf(boot) {
  if (!boot) return "none";
  if (boot.filesystem && !Object.keys(boot.disks).length) return "filesystem";
  if (boot.disks.multiboot) return "multiboot";
  if (boot.disks.bzimage) return "kernel";
  if (boot.disks.cdrom) return "cdrom";
  if (boot.disks.hda || boot.disks.hdb) return "disk";
  if (boot.disks.fda || boot.disks.fdb) return "floppy";
  return "other";
}

const baseCatalog = loadBaseCatalog(HTML_PATH);
const items = [];
const report = {
  total: 0,
  byKind: {},
  partial: [],
  missing: [],
  external: [],
  duplicateIds: [],
  withState: 0,
  withFilesystem: 0,
  profileHits: 0,
};

const seen = new Set();
for (const base of baseCatalog) {
  if (!base || !base.id) continue;
  if (seen.has(base.id)) report.duplicateIds.push(base.id);
  seen.add(base.id);

  const profileId = base.profile || base.id;
  const profile = profiles[profileId] || null;
  let boot = profile ? buildBootFromProfile(profile, base) : null;
  let source = boot ? "profile" : "catalog";

  // A profile may reference images that are not in this release. Fall back to
  // the catalog's own file when that happens.
  if (!boot || (boot.missing && !Object.keys(boot.disks).length && !boot.filesystem)) {
    const fallback = buildBootFromCatalog(base);
    if (fallback) {
      boot = fallback;
      source = "catalog";
    }
  }

  if (boot) {
    if (source === "profile") report.profileHits++;
    if (boot.initial_state) report.withState++;
    if (boot.filesystem) report.withFilesystem++;
    if (boot.partial) report.partial.push(base.id);
    if (boot.missing) report.missing.push({ id: base.id, missing: boot.missing });
  }

  let image;
  if (boot) {
    image = { kind: kindOf(boot), source, boot };
  } else if (base.url) {
    image = {
      kind: "link",
      source: "catalog-url",
      url: base.url,
      size: Number(base.size) || 0,
    };
    report.external.push({ id: base.id, url: base.url });
  } else {
    image = {
      kind: "external",
      source: "copy.sh",
      url: "https://copy.sh/v86/?profile=" + encodeURIComponent(profileId),
    };
    report.external.push({ id: base.id, url: image.url });
  }

  const item = {
    id: base.id,
    name: base.name,
    family: base.family || "Other",
    desc: base.desc || "",
    color: base.color || "#00897b",
    medium: base.medium || "hda",
    memory: (boot && boot.memory) || Number(base.memory) || 64,
    profile: profileId,
    image,
  };
  if (base.homepage) item.homepage = base.homepage;
  if (boot && boot.filesystem) item.family = item.family || "Other";
  if (boot) {
    const sizes = Object.values(boot.disks).map((d) => d.size).filter(Boolean);
    item.size = sizes.length ? Math.max(...sizes) : boot.initial_state ? boot.initial_state.size : 0;
  } else {
    item.size = Number(base.size) || 0;
  }
  if (image.kind === "link" || image.kind === "external") item.size = Number(base.size) || 0;

  items.push(item);
  report.total++;
  const k = image.kind;
  report.byKind[k] = (report.byKind[k] || 0) + 1;
}

const catalog = {
  generated: new Date().toISOString(),
  source: {
    list: "Kaid Gaming-BlueVersion.html :: baseCatalog",
    profiles: profileData.source,
    release: "Kaidemon7/Kaid-Gaming-Virtual-machines @ v86-web-images-v1",
  },
  count: items.length,
  stats: {
    total: report.total,
    byKind: report.byKind,
    partial: report.partial.length,
    withState: report.withState,
    withFilesystem: report.withFilesystem,
    profileHits: report.profileHits,
  },
  items,
};

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(catalog, null, 2));

console.log("entries:", catalog.count, JSON.stringify(catalog.stats));
if (report.partial.length) console.log("PARTIAL:", report.partial);
if (report.missing.length) console.log("MISSING:", JSON.stringify(report.missing, null, 2));
if (report.external.length) console.log("EXTERNAL:", JSON.stringify(report.external, null, 2));
if (report.duplicateIds.length) console.log("DUPLICATE IDS:", report.duplicateIds);
console.log("wrote", OUT_PATH);
