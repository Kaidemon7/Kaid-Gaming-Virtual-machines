# Kaid Gaming — Virtual Machines (v86 web images)

Browser-runnable **v86 / WebAssembly** OS images for the Kaid Gaming site's
**VMs (v86)** tab.

Source of truth for the OS list: `Kaid Gaming-BlueVersion.html` (`baseCatalog`).
Images come from the v86 image hosts (`i.copy.sh`, `cdn.jsdelivr.net/gh/copy/images`).

## Download

The collection is published as a GitHub Release, split into 1.8 GiB volumes:

- Release: https://github.com/Kaidemon7/Kaid-Gaming-Virtual-machines/releases/tag/v86-web-images-v1
- Parts: `v86-all-os-images.7z.001` … `.016` (16 volumes, 1.758 GiB each; last 1.551 GiB)
- Size: ~27.92 GiB total, 120,550 files

## Reassemble

Put all parts in one folder and extract with 7-Zip (it joins the volumes
automatically):

```bat
7z x v86-all-os-images.7z.001 -o.
```

The result is the `images/` tree. Point the v86 catalog at it, or serve it with
any static file server.

## Contents

- 128 OS entries in the HTML catalog
- 127 complete and verified
- Arch Linux: boot state + 9p filesystem (70,661 objects, size-verified)
- Chokanji 4: incomplete — upstream only hosts 2,500 / 40,960 chunks

## Notes

- The `.iso` files inside `images/` are **bootable v86 disk images**, not
  installer ISOs. Keep them.
- Large binaries are stored in the Release, not in git history.
