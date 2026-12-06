#!/usr/bin/env node
/*
 * Kaid Gaming v86 relay
 * ---------------------
 * Serves the web UI and streams individual files straight out of the 16
 * split-7z volumes attached to the public GitHub Release.
 *
 * Why this works without downloading all 28 GB:
 *   - The release archive was created non-solid with -mx0 (Method = Copy),
 *     so every file is stored verbatim at a known offset.
 *   - data/index.json maps every archive path to { offset, size } in the
 *     logical concatenated data stream.
 *   - The relay translates that offset into (volume, byte range) and proxies
 *     the range from GitHub, caching 1 MiB blocks on disk and in memory so
 *     the emulator's small sector reads do not hammer the release CDN.
 *
 * Node 22.15+ (uses built-in fetch and zlib zstd support).
 */
"use strict";

const http = require("http");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { once } = require("events");

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "data");

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "0.0.0.0";
const CACHE_DIR = process.env.CACHE_DIR || path.join(DATA_DIR, "cache");
const CACHE_MAX_BYTES = (Number(process.env.CACHE_MAX_GB) || 4) * 1024 ** 3;
const MEM_CACHE_BYTES = (Number(process.env.MEM_CACHE_MB) || 256) * 1024 ** 2;
const BLOCK_SIZE = (Number(process.env.BLOCK_MB) || 1) * 1024 ** 2;
const SMALL_LIMIT = 4 * 1024 * 1024; // always buffer whole
const WHOLE_LIMIT = 64 * 1024 * 1024; // buffer whole when request has no range
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS) || 180000;
const LOG_IMAGES = process.env.LOG_IMAGES === "1";

const release = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "release.json"), "utf8"));
const index = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "index.json"), "utf8"));
const catalog = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "catalog.json"), "utf8"));

const filesDir = path.join(CACHE_DIR, "files");
const zstdDir = path.join(CACHE_DIR, "zstd");
fs.mkdirSync(filesDir, { recursive: true });
fs.mkdirSync(zstdDir, { recursive: true });

const RELEASE_BASE =
  "https://github.com/" + release.repo + "/releases/download/" + release.tag + "/";

// Logical data stream: volume 0 starts after the 32-byte 7z start header,
// every following volume is a raw continuation.
const volumeCaps = release.volumes.map((v, i) => v.size - (i === 0 ? release.dataStart : 0));
const dataBytes = volumeCaps.reduce((a, b) => a + b, 0);

// Saved states are zstd streams that v86 decodes itself; split image chunks
// ending in .zst are likewise decoded by v86. Everything else ending in .zst
// is a single-file image that must be decompressed before v86 sees it.
const rawZstd = new Set();
for (const item of catalog.items) {
  if (item.image && item.image.boot && item.image.boot.initial_state) {
    rawZstd.add(item.image.boot.initial_state.url.replace(/^\/+/, ""));
  }
}
function isRawZstd(rel) {
  if (!rel.endsWith(".zst")) return false;
  if (/\/\d+-\d+\.[^/]+$/.test(rel)) return true; // split image part
  if (/(?:^|\/)[^/]*_state[^/]*\.bin(?:\.zst)?$/.test(rel)) return true;
  return rawZstd.has(rel);
}

/* ------------------------------------------------------------------ */
/* LRU caches                                                           */
/* ------------------------------------------------------------------ */

const mem = new Map();
let memBytes = 0;

function memGet(key) {
  if (!mem.has(key)) return undefined;
  const value = mem.get(key);
  mem.delete(key);
  mem.set(key, value);
  return value;
}

function memSet(key, value) {
  if (mem.has(key)) memBytes -= mem.get(key).length;
  mem.set(key, value);
  memBytes += value.length;
  while (memBytes > MEM_CACHE_BYTES && mem.size > 1) {
    const [oldKey, oldValue] = mem.entries().next().value;
    mem.delete(oldKey);
    memBytes -= oldValue.length;
  }
}

let diskBytes = 0;
let diskReady = false;
let pruning = false;

async function initDiskCache() {
  try {
    const entries = await fsp.readdir(filesDir);
    for (const name of entries) {
      try {
        const st = await fsp.stat(path.join(filesDir, name));
        diskBytes += st.size;
      } catch (err) {
        /* ignore */
      }
    }
  } catch (err) {
    /* ignore */
  }
  diskReady = true;
  await pruneDiskCache();
}

async function pruneDiskCache() {
  if (pruning || diskBytes <= CACHE_MAX_BYTES) return;
  pruning = true;
  try {
    const entries = await fsp.readdir(filesDir);
    const stats = [];
    for (const name of entries) {
      try {
        const st = await fsp.stat(path.join(filesDir, name));
        stats.push({ name, size: st.size, mtime: st.mtimeMs });
      } catch (err) {
        /* ignore */
      }
    }
    stats.sort((a, b) => a.mtime - b.mtime);
    const target = CACHE_MAX_BYTES * 0.85;
    for (const entry of stats) {
      if (diskBytes <= target) break;
      try {
        await fsp.unlink(path.join(filesDir, entry.name));
        diskBytes -= entry.size;
      } catch (err) {
        /* ignore */
      }
    }
  } finally {
    pruning = false;
  }
}

function hashKey(key) {
  return crypto.createHash("sha1").update(key).digest("hex");
}

function cachePath(key) {
  return path.join(filesDir, hashKey(key) + ".bin");
}

async function diskGet(key) {
  if (!diskReady) return null;
  const file = cachePath(key);
  try {
    const st = await fsp.stat(file);
    const buf = await fsp.readFile(file);
    if (buf.length !== st.size) return null;
    fsp.utimes(file, new Date(), new Date()).catch(() => {});
    return buf;
  } catch (err) {
    return null;
  }
}

async function diskPut(key, buffer) {
  if (!diskReady) return;
  const file = cachePath(key);
  try {
    const existed = await fsp
      .stat(file)
      .then((st) => st.size)
      .catch(() => -1);
    await fsp.writeFile(file + ".tmp", buffer);
    await fsp.rename(file + ".tmp", file);
    diskBytes += buffer.length - Math.max(0, existed);
    if (diskBytes > CACHE_MAX_BYTES) pruneDiskCache().catch(() => {});
  } catch (err) {
    /* cache is best-effort */
  }
}

/* ------------------------------------------------------------------ */
/* GitHub release range access                                          */
/* ------------------------------------------------------------------ */

const resolvedAssets = new Map(); // volume index -> { url, expires }
const resolving = new Map();

async function resolveAsset(volume, force) {
  const cached = resolvedAssets.get(volume);
  if (!force && cached && cached.expires > Date.now()) return cached.url;

  if (!force && resolving.has(volume)) return resolving.get(volume);
  const task = (async () => {
    const assetUrl = RELEASE_BASE + release.volumes[volume].name;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(assetUrl, {
        method: "GET",
        headers: { Range: "bytes=0-0", "User-Agent": "kaid-v86-relay" },
        redirect: "manual",
        signal: controller.signal,
      });
      if (res.body) res.body.cancel().catch(() => {});
      let signed = null;
      if (res.status >= 300 && res.status < 400) {
        signed = res.headers.get("location");
      } else if (res.status === 206 || res.status === 200) {
        signed = assetUrl;
      }
      if (!signed) throw new Error("release asset returned HTTP " + res.status);
      resolvedAssets.set(volume, { url: signed, expires: Date.now() + 20 * 60 * 1000 });
      return signed;
    } finally {
      clearTimeout(timer);
    }
  })();
  resolving.set(volume, task);
  try {
    return await task;
  } finally {
    resolving.delete(volume);
  }
}

async function fetchVolumeRange(volume, start, end, signal, retried) {
  const signed = await resolveAsset(volume, false);
  const res = await fetch(signed, {
    headers: { Range: `bytes=${start}-${end}`, "User-Agent": "kaid-v86-relay" },
    signal,
  });
  if ((res.status === 401 || res.status === 403) && !retried) {
    if (res.body) res.body.cancel().catch(() => {});
    resolvedAssets.delete(volume);
    return fetchVolumeRange(volume, start, end, signal, true);
  }
  if (res.status !== 206) {
    if (res.body) res.body.cancel().catch(() => {});
    throw new Error(
      "range request failed: HTTP " + res.status + " (" + release.volumes[volume].name + ")"
    );
  }
  return res;
}

/** Split a logical file interval into physical volume ranges. */
function locate(offset, size) {
  const parts = [];
  let remaining = size;
  let pos = offset;
  let volume = 0;
  while (volume < volumeCaps.length && pos >= volumeCaps[volume]) {
    pos -= volumeCaps[volume];
    volume++;
  }
  while (remaining > 0) {
    if (volume >= volumeCaps.length) throw new Error("file runs past the archive");
    const take = Math.min(remaining, volumeCaps[volume] - pos);
    parts.push({
      volume,
      start: pos + (volume === 0 ? release.dataStart : 0),
      end: pos + take - 1 + (volume === 0 ? release.dataStart : 0),
      length: take,
    });
    remaining -= take;
    volume++;
    pos = 0;
  }
  return parts;
}

async function fetchFileBuffer(rel, signal) {
  const entry = index[rel];
  const parts = locate(entry.offset, entry.size);
  const chunks = [];
  for (const part of parts) {
    const res = await fetchVolumeRange(part.volume, part.start, part.end, signal, false);
    chunks.push(Buffer.from(await res.arrayBuffer()));
  }
  const buf = Buffer.concat(chunks);
  if (buf.length !== entry.size) {
    throw new Error(`short read for ${rel}: ${buf.length} != ${entry.size}`);
  }
  return buf;
}

/** Fetch an arbitrary sub-range of one indexed file. */
async function fetchFileRange(rel, start, length, signal) {
  const entry = index[rel];
  const parts = locate(entry.offset + start, length);
  const chunks = [];
  for (const part of parts) {
    const res = await fetchVolumeRange(part.volume, part.start, part.end, signal, false);
    chunks.push(Buffer.from(await res.arrayBuffer()));
  }
  const buf = Buffer.concat(chunks);
  if (buf.length !== length) {
    throw new Error(`short range for ${rel}: ${buf.length} != ${length}`);
  }
  return buf;
}

const wholeLoading = new Map();
const blockLoading = new Map();

async function getWhole(rel, signal) {
  const key = "w:" + rel;
  const cached = memGet(key);
  if (cached) return cached;

  if (wholeLoading.has(key)) return wholeLoading.get(key);

  const task = (async () => {
    const fromDisk = await diskGet(key);
    if (fromDisk) {
      memSet(key, fromDisk);
      return fromDisk;
    }
    const buf = await fetchFileBuffer(rel, signal);
    memSet(key, buf);
    diskPut(key, buf).catch(() => {});
    return buf;
  })();

  wholeLoading.set(key, task);
  try {
    return await task;
  } finally {
    wholeLoading.delete(key);
  }
}

async function getBlock(rel, blockIndex, signal) {
  const key = `b:${rel}:${blockIndex}`;
  const cached = memGet(key);
  if (cached) return cached;

  if (blockLoading.has(key)) return blockLoading.get(key);

  const task = (async () => {
    const fromDisk = await diskGet(key);
    if (fromDisk) {
      memSet(key, fromDisk);
      return fromDisk;
    }
    const entry = index[rel];
    const start = blockIndex * BLOCK_SIZE;
    const length = Math.min(BLOCK_SIZE, entry.size - start);
    const buf = await fetchFileRange(rel, start, length, signal);
    memSet(key, buf);
    diskPut(key, buf).catch(() => {});
    return buf;
  })();

  blockLoading.set(key, task);
  try {
    return await task;
  } finally {
    blockLoading.delete(key);
  }
}

/* ------------------------------------------------------------------ */
/* zstd single-file images                                              */
/* ------------------------------------------------------------------ */

const decompressing = new Map();

async function ensureDecompressed(rel) {
  const out = path.join(zstdDir, hashKey(rel) + ".bin");
  try {
    const st = await fsp.stat(out);
    return { file: out, size: st.size };
  } catch (err) {
    /* not cached yet */
  }
  if (decompressing.has(rel)) return decompressing.get(rel);
  const task = (async () => {
    const compressed = await fetchFileBuffer(rel, AbortSignal.timeout(120000));
    let data;
    try {
      data = zlib.zstdDecompressSync(compressed);
    } catch (err) {
      throw new Error("could not decompress " + rel + ": " + err.message);
    }
    await fsp.writeFile(out + ".tmp", data);
    await fsp.rename(out + ".tmp", out);
    return { file: out, size: data.length };
  })();
  decompressing.set(rel, task);
  try {
    return await task;
  } finally {
    decompressing.delete(rel);
  }
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                         */
/* ------------------------------------------------------------------ */

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type, If-None-Match");
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, Accept-Ranges, ETag"
  );
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return { invalid: true };
  let start = match[1] === "" ? null : Number(match[1]);
  let end = match[2] === "" ? null : Number(match[2]);
  if (start === null) {
    start = size - (end || 0);
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start > end ||
    start >= size
  ) {
    return { invalid: true };
  }
  return { start, end };
}

function imageHeaders(size, offset) {
  return {
    "Content-Type": "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable",
    ETag: `"${size.toString(16)}-${offset.toString(16)}"`,
  };
}

function startResponse(res, req, size, range, offset) {
  const headers = imageHeaders(size, offset);
  if (range) {
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
      "Content-Length": range.end - range.start + 1,
    });
  } else {
    res.writeHead(200, { ...headers, "Content-Length": size });
  }
  if (req.method === "HEAD") {
    res.end();
    return false;
  }
  return true;
}

async function serveLocalFile(req, res, filePath, size, range, offset) {
  if (!startResponse(res, req, size, range, offset)) return;
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const stream = fs.createReadStream(filePath, { start, end });
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

async function serveBuffer(req, res, buf, size, range, offset) {
  if (!startResponse(res, req, size, range, offset)) return;
  res.end(range ? buf.subarray(range.start, range.end + 1) : buf);
}

async function serveBlocks(req, res, rel, size, range, offset, signal) {
  if (!startResponse(res, req, size, range, offset)) return;
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const firstBlock = Math.floor(start / BLOCK_SIZE);
  const lastBlock = Math.floor(end / BLOCK_SIZE);

  for (let b = firstBlock; b <= lastBlock; b++) {
    const block = await getBlock(rel, b, signal);
    const blockStart = b * BLOCK_SIZE;
    const from = Math.max(start, blockStart) - blockStart;
    const to = Math.min(end, blockStart + block.length - 1) - blockStart;
    const piece = block.subarray(from, to + 1);
    if (!res.write(piece)) await once(res, "drain", { signal });
  }
  res.end();
}

/* ------------------------------------------------------------------ */
/* static UI                                                            */
/* ------------------------------------------------------------------ */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

async function serveStatic(req, res, pathname) {
  let rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (rel === "favicon.ico") rel = "favicon.svg";
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) {
    return sendJson(res, 403, { error: "forbidden" });
  }
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) throw new Error("not a file");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Content-Length": st.size,
      "Cache-Control": rel === "index.html" ? "no-cache" : "public, max-age=300",
    });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  } catch (err) {
    sendJson(res, 404, { error: "not found" });
  }
}

/* ------------------------------------------------------------------ */
/* request handler                                                      */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { error: "method not allowed" });
  }

  let url;
  try {
    url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
  } catch (err) {
    return sendJson(res, 400, { error: "bad url" });
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (err) {
    return sendJson(res, 400, { error: "bad path encoding" });
  }

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  ]);

  try {
    if (pathname === "/api/status") {
      return sendJson(res, 200, {
        ok: true,
        release: {
          repo: release.repo,
          tag: release.tag,
          url: "https://github.com/" + release.repo + "/releases/tag/" + release.tag,
          volumes: release.volumes.length,
          bytes: release.totalBytes,
        },
        index: { files: Object.keys(index).length, bytes: dataBytes },
        catalog: catalog.stats,
        cache: {
          memoryBytes: memBytes,
          memoryLimit: MEM_CACHE_BYTES,
          diskBytes,
          diskLimit: CACHE_MAX_BYTES,
        },
        uptime: Math.round(process.uptime()),
      });
    }

    if (pathname === "/api/catalog") {
      return sendJson(res, 200, catalog);
    }

    if (pathname.startsWith("/images/")) {
      const rel = pathname.replace(/^\/+/, "").replace(/\\/g, "/");
      if (rel.split("/").some((part) => part === ".." || part === ".")) {
        return sendJson(res, 403, { error: "forbidden" });
      }
      const entry = index[rel];
      if (!entry) {
        return sendJson(res, 404, {
          error: "not_in_release",
          path: rel,
          hint: "This path is not present in data/index.json.",
        });
      }

      if (LOG_IMAGES) console.log("[image]", req.method, rel, req.headers.range || "");

      const etag = `"${entry.size.toString(16)}-${entry.offset.toString(16)}"`;
      if (req.headers["if-none-match"] === etag && !req.headers.range) {
        res.writeHead(304, { ETag: etag });
        return res.end();
      }

      const decode = rel.endsWith(".zst") && !isRawZstd(rel);
      let size = entry.size;
      let diskPath = null;
      if (decode) {
        const decoded = await ensureDecompressed(rel);
        size = decoded.size;
        diskPath = decoded.file;
      }

      const range = parseRange(req.headers.range, size);
      if (range && range.invalid) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` });
        return res.end();
      }

      if (diskPath) {
        return serveLocalFile(req, res, diskPath, size, range, entry.offset);
      }

      if (size <= SMALL_LIMIT) {
        const buf = await getWhole(rel, signal);
        return serveBuffer(req, res, buf, size, range, entry.offset);
      }

      if (!range && size <= WHOLE_LIMIT) {
        const buf = await getWhole(rel, signal);
        return serveBuffer(req, res, buf, size, range, entry.offset);
      }

      return serveBlocks(req, res, rel, size, range, entry.offset, signal);
    }

    return serveStatic(req, res, pathname);
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
    } else if (controller.signal.aborted) {
      /* client went away */
    } else {
      console.error("[relay]", req.method, pathname, "-", err.message);
      sendJson(res, 502, { error: "relay_error", message: err.message });
    }
  }
});

initDiskCache().catch(() => {});

server.listen(PORT, HOST, () => {
  const shown = HOST === "0.0.0.0" ? "localhost" : HOST;
  console.log("");
  console.log("  Kaid Gaming v86 relay");
  console.log("  UI:      http://" + shown + ":" + PORT + "/");
  console.log(
    "  Release: https://github.com/" + release.repo + "/releases/tag/" + release.tag
  );
  console.log(
    "  Files:   " +
      Object.keys(index).length.toLocaleString() +
      " indexed · " +
      (release.totalBytes / 1024 ** 3).toFixed(2) +
      " GiB across " +
      release.volumes.length +
      " volumes"
  );
  console.log(
    "  Cache:   " +
      CACHE_DIR +
      " (max " +
      (CACHE_MAX_BYTES / 1024 ** 3).toFixed(1) +
      " GiB, " +
      BLOCK_SIZE / 1024 / 1024 +
      " MiB blocks)"
  );
  console.log("");
});

server.on("error", (err) => {
  console.error("server error:", err.message);
  process.exit(1);
});
