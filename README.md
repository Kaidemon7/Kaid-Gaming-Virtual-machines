# Kaid Gaming — Virtual Machines (v86 web images)

Browser-runnable **v86 / WebAssembly** operating-system images for the Kaid
Gaming site's **VMs (v86)** tab.

Source of truth for the OS list: `Kaid Gaming-BlueVersion.html` (`baseCatalog`).
The images are published in this repository's GitHub Release and streamed to the
browser by the bundled Node relay.

## Run it

```bash
npm start
```

Then open <http://localhost:8080/>.

The page lists every OS in the catalog. Press **Boot** on a card to start a VM.
The first boot streams only the blocks that the guest reads; later boots are
served from the relay's local cache.

No dependencies and no build step are required — Node 22.15 or newer is enough.

## How it works

```
browser ── v86 ──► /images/<path> ──► server.js ──► GitHub Release
                       (Range)          (relay/cache)    (16 x 7z volumes)
```

- The release stores the whole `images/` tree in 16 non-solid 7z volumes.
  Because the archive is non-solid, every file occupies one contiguous byte
  range, and `data/index.json` maps 120,550 logical files to
  `{offset, size}`.
- `server.js` translates a request for `/images/<path>` into one or more
  `Range` requests against the release volumes. It never extracts the whole
  archive.
- `data/catalog.json` is built from the authoritative OS list plus copy.sh's
  v86 hardware profiles. It records exactly which disks, kernel, saved state,
  memory size, and boot order each entry needs.
- The UI is plain HTML/CSS/JS. v86 is loaded from `public/v86/` (the
  copy.sh-compatible build needed to restore the archived save states), with
  a CDN fallback.

### Caching

| Data | Strategy |
| --- | --- |
| Whole files ≤ 4 MiB | cached in memory |
| Whole files ≤ 64 MiB requested without a range | cached in memory |
| Larger range reads | 1 MiB aligned block cache |
| Single-file `.zst` images | decompressed once into `data/cache/zstd` |

Chunked images (for example `images/serenity-v3/0-1048576.img.zst`) are served
raw; v86 decompresses each chunk itself. The only single-file `.zst` image is
decompressed server-side so v86 can boot it as a normal disk.

The memory cache is limited to 256 MiB. The disk cache defaults to 4 GiB; set
`CACHE_DIR` to move it and `CACHE_MAX_GB` to change its size. `PORT` changes the
HTTP port (default `8080`), and `LOG_IMAGES=1` logs every image request.

## Release assets

- Release: <https://github.com/Kaidemon7/Kaid-Gaming-Virtual-machines/releases/tag/v86-web-images-v1>
- Parts: `v86-all-os-images.7z.001` … `.016`
  (15 × 1.758 GiB volumes plus a 1.551 GiB tail)
- Total: ~27.92 GiB, 120,550 files

To inspect the archive locally, put all parts in one folder and run
`7z x v86-all-os-images.7z.001 -o.`. The relay does **not** need this step.

## Contents

- 128 OS entries in the HTML catalog
- 127 complete and verified
- Arch Linux: boot state + 9p filesystem (70,661 objects, size-verified)
- Chokanji 4: incomplete — upstream only hosts 2,500 / 40,960 chunks, so it is
  disabled in the UI

## Rebuilding the data files

The checked-in JSON files can be regenerated when the release or catalog
changes:

```bash
npm run build:profiles   # copy.sh v86 hardware profiles  -> data/profiles.json
npm run build:catalog    # authoritative OS list + profiles -> data/catalog.json
npm run build:index      # 7z -slt listing                 -> data/index.json
```

`build:index` expects the 7z listing path with `--listing`; see the header of
`tools/build-index.js`.

## Notes

- The `.iso` files inside `images/` are **bootable v86 disk images**, not
  installer ISOs. Keep them.
- The repository is public; only the release assets hold the large binaries.
  Git history stays small.
- The page needs the Node relay. It is not a static-only deployment.
