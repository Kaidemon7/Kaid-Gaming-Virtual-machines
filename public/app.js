/* global V86 */
(function () {
  "use strict";

  var V86_VERSION = "0.5.494";
  var ENGINE_SOURCES = [
    {
      // Library half of copy.sh's live bundle. This is the build that the
      // saved states in the archive were created with, so restore them
      // without the demo UI bootstrapping itself.
      js: "/v86/libv86-master.js",
      wasm: "/v86/v86.wasm",
      kind: "copy",
    },
    {
      // Self-hosted copy.sh release build (older API and state format).
      js: "/v86/libv86.js",
      wasm: "/v86/v86.wasm",
      kind: "legacy",
    },
    {
      js: "https://cdn.jsdelivr.net/npm/v86@" + V86_VERSION + "/build/libv86.js",
      wasm: "https://cdn.jsdelivr.net/npm/v86@" + V86_VERSION + "/build/v86.wasm",
      kind: "legacy",
    },
    {
      js: "https://unpkg.com/v86@" + V86_VERSION + "/build/libv86.js",
      wasm: "https://unpkg.com/v86@" + V86_VERSION + "/build/v86.wasm",
      kind: "legacy",
    },
  ];
  var BIOS = {
    url: "/v86/seabios.bin",
  };
  var VGA_BIOS = {
    url: "/v86/vgabios.bin",
  };

  var catalog = [];
  var itemsById = {};
  var activeFilter = "All";
  var activeItem = null;
  var emulator = null;
  var enginePromise = null;
  var engineInfo = null;
  var activeEngine = null;
  var paused = false;
  var closing = false;
  var toastTimer = null;

  var els = {
    catalog: document.getElementById("catalog"),
    empty: document.getElementById("empty"),
    count: document.getElementById("result-count"),
    search: document.getElementById("search"),
    filters: document.getElementById("family-filters"),
    relay: document.getElementById("relay-status"),
    footerStats: document.getElementById("footer-stats"),
    modal: document.getElementById("vm-modal"),
    title: document.getElementById("vm-title"),
    subtitle: document.getElementById("vm-subtitle"),
    avatar: document.getElementById("vm-avatar"),
    badge: document.getElementById("vm-badge"),
    screen: document.getElementById("screen_container"),
    overlay: document.getElementById("screen-overlay"),
    overlayText: document.getElementById("overlay-text"),
    status: document.getElementById("vm-status"),
    progress: document.getElementById("vm-progress"),
    progressBar: document.querySelector("#vm-progress > span"),
    hint: document.getElementById("vm-hint"),
    close: document.getElementById("vm-close"),
    pause: document.getElementById("btn-pause"),
    reset: document.getElementById("btn-reset"),
    cad: document.getElementById("btn-cad"),
    fullscreen: document.getElementById("btn-fullscreen"),
    stop: document.getElementById("btn-stop"),
    toast: document.getElementById("toast"),
  };

  /* ------------------------------------------------------------ helpers */

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (!n) return "unknown size";
    if (n < 1024) return n + " B";
    if (n < 1048576) return Math.round(n / 1024) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + " MB";
    return (n / 1073741824).toFixed(1) + " GB";
  }

  function initials(name) {
    var words = String(name || "VM").replace(/[^\w\s.+-]/g, " ").split(/\s+/).filter(Boolean);
    if (words.length > 1) return (words[0].charAt(0) + words[1].charAt(0)).toUpperCase();
    return String(name || "VM").slice(0, 2).toUpperCase();
  }

  function toast(message) {
    els.toast.textContent = message;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.hidden = true;
    }, 5200);
  }

  function mediumFor(item) {
    var boot = item.image && item.image.boot;
    if (!boot) return item.medium || "disk";
    var disks = boot.disks || {};
    if (disks.cdrom) return "cdrom";
    if (disks.fda || disks.fdb) return "floppy";
    if (disks.hda || disks.hdb) return "hda";
    if (disks.bzimage) return "bzimage";
    if (disks.multiboot) return "multiboot";
    if (boot.filesystem) return "filesystem";
    return item.medium || "disk";
  }

  function mediumLabel(medium) {
    switch (medium) {
      case "cdrom":
        return "CD-ROM";
      case "floppy":
        return "Floppy";
      case "hda":
        return "Hard disk";
      case "bzimage":
        return "Kernel";
      case "multiboot":
        return "Multiboot";
      case "filesystem":
        return "9p filesystem";
      default:
        return "Disk";
    }
  }

  function isPartial(item) {
    return Boolean(
      item.image && item.image.boot && (item.image.boot.partial || item.image.partial)
    );
  }

  function isBootable(item) {
    return Boolean(item.image && item.image.boot && !isPartial(item));
  }

  /* ------------------------------------------------------------ catalog */

  function renderFilters() {
    var counts = {};
    catalog.forEach(function (item) {
      counts[item.family] = (counts[item.family] || 0) + 1;
    });
    var families = Object.keys(counts).sort(function (a, b) {
      return counts[b] - counts[a] || a.localeCompare(b);
    });
    var html = '<button class="filter is-active" data-family="All">All · ' + catalog.length + "</button>";
    families.forEach(function (family) {
      html +=
        '<button class="filter" data-family="' +
        esc(family) +
        '">' +
        esc(family) +
        " · " +
        counts[family] +
        "</button>";
    });
    els.filters.innerHTML = html;
    els.filters.querySelectorAll(".filter").forEach(function (button) {
      button.addEventListener("click", function () {
        activeFilter = button.dataset.family;
        els.filters.querySelectorAll(".filter").forEach(function (other) {
          other.classList.toggle("is-active", other === button);
        });
        renderCatalog();
      });
    });
  }

  function matches(item, query) {
    if (!query) return true;
    var haystack = (
      item.name +
      " " +
      item.id +
      " " +
      item.family +
      " " +
      item.desc +
      " " +
      mediumLabel(mediumFor(item))
    ).toLowerCase();
    return query
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .every(function (part) {
        return haystack.indexOf(part) >= 0;
      });
  }

  function renderCatalog() {
    var query = els.search.value.trim();
    var visible = catalog.filter(function (item) {
      if (activeFilter !== "All" && item.family !== activeFilter) return false;
      return matches(item, query);
    });

    els.count.textContent =
      visible.length === catalog.length
        ? catalog.length + " systems ready to boot"
        : visible.length + " of " + catalog.length + " systems";

    var fragment = document.createDocumentFragment();
    visible.forEach(function (item) {
      fragment.appendChild(buildCard(item));
    });
    els.catalog.replaceChildren(fragment);
    els.empty.hidden = visible.length > 0;
  }

  function buildCard(item) {
    var medium = mediumFor(item);
    var partial = isPartial(item);
    var bootable = isBootable(item);

    var card = document.createElement("article");
    card.className = "card";
    card.style.setProperty("--accent", item.color || "#14b8a6");
    card.dataset.id = item.id;

    var top = document.createElement("div");
    top.className = "card-top";
    var avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = initials(item.name);
    avatar.setAttribute("aria-hidden", "true");
    var titles = document.createElement("div");
    titles.className = "card-titles";
    var h3 = document.createElement("h3");
    h3.textContent = item.name;
    h3.title = item.name;
    var family = document.createElement("p");
    family.textContent = item.family || "Other";
    titles.appendChild(h3);
    titles.appendChild(family);
    top.appendChild(avatar);
    top.appendChild(titles);

    var desc = document.createElement("p");
    desc.className = "card-desc";
    desc.textContent = item.desc || "Run " + item.name + " in the browser.";
    desc.title = item.desc || "";

    var meta = document.createElement("div");
    meta.className = "card-meta";
    var mediumPill = document.createElement("span");
    mediumPill.className = "pill medium";
    mediumPill.textContent = mediumLabel(medium);
    meta.appendChild(mediumPill);
    var sizePill = document.createElement("span");
    sizePill.className = "pill";
    sizePill.textContent = formatBytes(item.size);
    meta.appendChild(sizePill);
    if (partial) {
      var partialPill = document.createElement("span");
      partialPill.className = "pill partial";
      partialPill.textContent = "Incomplete image";
      partialPill.title = "Not all chunks are present in the public archive.";
      meta.appendChild(partialPill);
    }

    var button = document.createElement("button");
    button.className = "boot";
    if (partial) {
      button.disabled = true;
      button.textContent = "Unavailable · incomplete";
    } else if (!bootable && item.image && (item.image.kind === "external" || item.image.kind === "link")) {
      button.textContent = "Open ↗";
      button.addEventListener("click", function () {
        window.open(item.image.url, "_blank", "noopener");
      });
    } else if (!bootable) {
      button.disabled = true;
      button.textContent = "Not available";
    } else {
      button.textContent = "▶ Boot " + item.name;
      button.addEventListener("click", function () {
        openVm(item);
      });
    }

    card.appendChild(top);
    card.appendChild(desc);
    card.appendChild(meta);
    card.appendChild(button);
    return card;
  }

  /* ------------------------------------------------------------ engine */

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.onload = function () {
        resolve();
      };
      script.onerror = function () {
        script.remove();
        reject(new Error("Could not load " + src));
      };
      document.head.appendChild(script);
    });
  }

  function loadEngine() {
    if (window.V86) {
      if (!engineInfo) {
        engineInfo = {
          wasm: ENGINE_SOURCES[0].wasm,
          kind: typeof window.V86.prototype.wg === "function" ? "copy" : "legacy",
        };
      }
      return Promise.resolve(engineInfo);
    }
    if (enginePromise) return enginePromise;

    enginePromise = (async function () {
      var lastError = null;
      for (var i = 0; i < ENGINE_SOURCES.length; i++) {
        var source = ENGINE_SOURCES[i];
        try {
          await loadScript(source.js);
          if (window.V86) {
            engineInfo = { wasm: source.wasm, kind: source.kind };
            return engineInfo;
          }
        } catch (err) {
          lastError = err;
        }
      }
      enginePromise = null;
      throw lastError || new Error("The v86 engine could not be loaded.");
    })();

    return enginePromise;
  }

  /* ------------------------------------------------------------ v86 boot */

  function diskConfigLegacy(disk) {
    // v86 only builds its range/part loader when the disk is asynchronous.
    // Without this, chunked images are requested as a single ".img" path.
    var out = { url: disk.url, size: disk.size, async: true };
    if (disk.use_parts) {
      out.use_parts = true;
      out.fixed_chunk_size = disk.fixed_chunk_size;
    }
    return out;
  }

  function diskConfigCopy(disk) {
    // The bundle only builds its range/part loader when async is set;
    // otherwise it fetches the logical URL (which does not exist).
    var out = { url: disk.url, size: disk.size, async: true };
    if (disk.use_parts) {
      out.pa = true;
      out.$ = disk.fixed_chunk_size;
    } else {
      // Ask for 256 KiB-aligned ranges so a cold boot makes a handful of
      // requests instead of thousands of tiny range reads.
      out.$ = 262144;
    }
    return out;
  }

  // The copy.sh bundle uses minified option names. Keep this table in one
  // place so the mapping is obvious.
  function buildCopyOptions(item, engineWasm) {
    var boot = item.image.boot;
    var options = {
      Mj: engineWasm,
      screen: { Rc: els.screen, Em: false },
      ak: true,
      K: (Number(boot.memory) || 64) * 1048576,
      La: (Number(boot.vga_memory) || 8) * 1048576,
      fc: Number(boot.boot_order) || 0x123,
      Rb: BIOS,
      ye: VGA_BIOS,
    };
    if (boot.cmdline) options.ic = boot.cmdline;
    if (boot.network) options.gd = { type: boot.network };

    var diskKeys = { hda: "Y", hdb: "Cc", cdrom: "ca", fda: "ea", fdb: "lc" };
    Object.keys(diskKeys).forEach(function (key) {
      if (!boot.disks[key]) return;
      if (key === "hda" || key === "hdb" || key === "cdrom") {
        options[diskKeys[key]] = diskConfigCopy(boot.disks[key]);
      } else {
        options[diskKeys[key]] = {
          url: boot.disks[key].url,
          size: boot.disks[key].size,
        };
      }
    });

    var payloadKeys = { multiboot: "Jc", bzimage: "hc", initrd: "Ec" };
    Object.keys(payloadKeys).forEach(function (key) {
      if (!boot.disks[key]) return;
      options[payloadKeys[key]] = {
        url: boot.disks[key].url,
        size: boot.disks[key].size,
      };
    });

    if (boot.initial_state) {
      options.cd = { url: boot.initial_state.url, size: boot.initial_state.size };
    }
    if (boot.filesystem) {
      options.filesystem = { Fg: boot.filesystem.baseurl };
      if (boot.filesystem.basefs) options.filesystem.bk = { url: boot.filesystem.basefs };
    }
    return options;
  }

  function buildLegacyOptions(item, engineWasm) {
    var boot = item.image.boot;
    var options = {
      wasm_path: engineWasm,
      memory_size: (Number(boot.memory) || 64) * 1024 * 1024,
      vga_memory_size: (Number(boot.vga_memory) || 8) * 1024 * 1024,
      screen_container: els.screen,
      bios: BIOS,
      vga_bios: VGA_BIOS,
      autostart: true,
      boot_order: Number(boot.boot_order) || 0x123,
    };
    if (boot.cmdline) options.cmdline = boot.cmdline;
    if (boot.acpi) options.acpi = true;

    ["hda", "hdb", "cdrom", "fda", "fdb"].forEach(function (key) {
      if (boot.disks[key]) options[key] = diskConfigLegacy(boot.disks[key]);
    });
    ["multiboot", "bzimage", "initrd"].forEach(function (key) {
      if (boot.disks[key]) {
        options[key] = { url: boot.disks[key].url, size: boot.disks[key].size };
      }
    });
    if (boot.initial_state) {
      options.initial_state = {
        url: boot.initial_state.url,
        size: boot.initial_state.size,
      };
    }
    if (boot.filesystem) {
      options.filesystem = { baseurl: boot.filesystem.baseurl };
      if (boot.filesystem.basefs) {
        options.filesystem.basefs = { url: boot.filesystem.basefs };
      }
    }
    return options;
  }

  function buildOptions(item, engine) {
    return engine.kind === "copy" ? buildCopyOptions(item, engine.wasm) : buildLegacyOptions(item, engine.wasm);
  }

  function resetScreen() {
    els.screen.replaceChildren();
    var text = document.createElement("div");
    text.className = "v86-text";
    var canvas = document.createElement("canvas");
    els.screen.appendChild(text);
    els.screen.appendChild(canvas);
  }

  function setBadge(label, kind) {
    els.badge.textContent = label;
    els.badge.className = "vm-badge" + (kind ? " is-" + kind : "");
  }

  function setStatus(text) {
    els.status.textContent = text;
  }

  function showOverlay(text, isError) {
    els.overlayText.textContent = text;
    els.overlay.classList.toggle("error", Boolean(isError));
    els.overlay.hidden = false;
  }

  function hideOverlay() {
    els.overlay.hidden = true;
  }

  function setProgress(percent) {
    if (percent == null) {
      els.progress.hidden = true;
      return;
    }
    els.progress.hidden = false;
    els.progressBar.style.width = Math.max(0, Math.min(100, percent)) + "%";
  }

  function updateControls() {
    var ready = Boolean(emulator);
    els.pause.disabled = !ready;
    els.reset.disabled = !ready;
    els.cad.disabled = !ready;
    els.fullscreen.disabled = !ready;
    els.stop.disabled = !ready;
    els.pause.querySelector("span").textContent = paused ? "Resume" : "Pause";
    els.pause.firstChild.textContent = paused ? "▶ " : "⏸ ";
  }

  function wireEmulator(instance, item, kind) {
    function current() {
      return emulator === instance && !closing;
    }

    function listen(name, handler) {
      if (kind === "copy") instance.s.register(name, handler, instance);
      else instance.add_listener(name, handler);
    }

    listen("emulator-ready", function () {
      if (current()) setStatus("Starting " + item.name + "…");
    });

    listen("emulator-loaded", function () {
      if (!current()) return;
      hideOverlay();
      setProgress(null);
      setBadge("Running", "running");
      paused = false;
      setStatus("Running · click the screen and type.");
      updateControls();
    });

    listen("screen-set-size", function () {
      if (!current()) return;
      hideOverlay();
    });

    listen("emulator-started", function () {
      if (!current()) return;
      setBadge("Running", "running");
      paused = false;
      updateControls();
    });

    listen("emulator-stopped", function () {
      if (!current()) return;
      setBadge("Paused", "paused");
      setStatus("Paused.");
      paused = true;
      updateControls();
    });

    listen("download-progress", function (event) {
      if (!current() || !event) return;
      var name = event.Og || event.file_name || "disk image";
      var label = String(name).split("/").pop();
      if (event.total) {
        var pct = Math.max(0, Math.min(100, Math.round((event.loaded / event.total) * 100)));
        setProgress(pct);
        setStatus("Downloading " + label + " · " + pct + "%");
      } else {
        setStatus("Downloading " + label + "…");
      }
    });

    listen("download-error", function (event) {
      if (!current()) return;
      var name = event && (event.Og || event.file_name)
        ? " (" + String(event.Og || event.file_name).split("/").pop() + ")"
        : "";
      setBadge("Error", "error");
      setProgress(null);
      setStatus("Download failed" + name + ".");
      showOverlay("The disk image could not be streamed from the relay. Check the server log and try again.", true);
    });

    if (kind !== "copy") {
      try {
        instance.keyboard_set_enabled(false);
      } catch (err) {
        /* ignore */
      }
    }
  }

  function isRunning() {
    if (!emulator) return false;
    return activeEngine === "copy" ? Boolean(emulator.he()) : Boolean(emulator.is_running());
  }

  function startEmulator() {
    return activeEngine === "copy" ? emulator.wg() : emulator.run();
  }

  function focusScreen() {
    try {
      els.screen.focus({ preventScroll: true });
    } catch (err) {
      try {
        els.screen.focus();
      } catch (err2) {
        /* ignore */
      }
    }
    if (emulator) {
      if (activeEngine !== "copy") {
        try {
          emulator.keyboard_set_enabled(true);
        } catch (err) {
          /* ignore */
        }
      }
      els.screen.classList.add("is-active");
      els.hint.textContent = "Keyboard captured · click outside the screen to release it.";
    }
  }

  function releaseKeyboard() {
    if (emulator && activeEngine !== "copy") {
      try {
        emulator.keyboard_set_enabled(false);
      } catch (err) {
        /* ignore */
      }
    }
    els.screen.classList.remove("is-active");
    els.hint.textContent = "Click the screen to capture the keyboard.";
  }

  async function openVm(item) {
    activeItem = item;
    paused = false;
    closing = false;
    els.title.textContent = item.name;
    els.subtitle.textContent = (item.family || "Other") + " · " + mediumLabel(mediumFor(item)) + " · " + formatBytes(item.size);
    els.avatar.textContent = initials(item.name);
    els.avatar.style.color = item.color || "#38bdf8";
    els.avatar.style.borderColor = (item.color || "#38bdf8") + "66";
    els.avatar.style.background = (item.color || "#38bdf8") + "24";
    setBadge("Loading", null);
    setStatus("Loading the v86 engine…");
    setProgress(null);
    showOverlay("Starting the v86 engine…", false);
    els.modal.hidden = false;
    document.body.style.overflow = "hidden";
    updateControls();
    resetScreen();

    try {
      var engine = await loadEngine();
      if (closing || activeItem !== item) return;
      setStatus("Preparing " + item.name + "…");
      showOverlay("Attaching " + item.name + "…", false);

      activeEngine = engine.kind;
      emulator = new window.V86(buildOptions(item, engine));
      // Handy for debugging from the browser console (and used by the
      // integration checks). Harmless in production.
      window.__v86 = emulator;
      wireEmulator(emulator, item, engine.kind);
      updateControls();

      // Fallback in case a machine never reports a screen size.
      setTimeout(function () {
        if (emulator && activeItem === item && !closing && isRunning()) {
          hideOverlay();
        }
      }, 8000);
    } catch (err) {
      emulator = null;
      activeEngine = null;
      setBadge("Error", "error");
      setStatus("Could not start the VM: " + (err && err.message ? err.message : err));
      showOverlay("Could not start this VM. " + (err && err.message ? err.message : ""), true);
      updateControls();
    }
  }

  async function destroyEmulator() {
    closing = true;
    releaseKeyboard();
    var instance = emulator;
    emulator = null;
    paused = false;
    if (instance) {
      try {
        if (activeEngine === "copy") await instance.Ia();
        else await instance.destroy();
      } catch (err) {
        /* ignore */
      }
    }
    activeEngine = null;
    updateControls();
  }

  async function closeVm() {
    await destroyEmulator();
    els.modal.hidden = true;
    document.body.style.overflow = "";
    activeItem = null;
  }

  async function togglePause() {
    if (!emulator) return;
    try {
      if (isRunning()) {
        await emulator.stop();
        paused = true;
        setBadge("Paused", "paused");
        setStatus("Paused.");
      } else {
        await startEmulator();
        paused = false;
        hideOverlay();
        setBadge("Running", "running");
        setStatus("Running · click the screen and type.");
      }
    } catch (err) {
      setStatus("Pause/resume failed: " + (err && err.message ? err.message : err));
    }
    updateControls();
  }

  async function resetVm() {
    if (!emulator || !activeItem) return;
    var boot = activeItem.image && activeItem.image.boot;
    if (boot && boot.initial_state) {
      // The saved state is the machine's only boot medium. Reset by
      // re-attaching it rather than cold-booting an empty BIOS.
      var item = activeItem;
      setStatus("Restoring saved state…");
      await destroyEmulator();
      if (els.modal.hidden) return;
      await openVm(item);
      return;
    }
    try {
      if (activeEngine === "copy") emulator.Rh();
      else emulator.restart();
      hideOverlay();
      setBadge("Running", "running");
      paused = false;
      setStatus("Restarting…");
    } catch (err) {
      setStatus("Reset failed: " + (err && err.message ? err.message : err));
    }
    updateControls();
  }

  function sendCtrlAltDel() {
    if (!emulator) return;
    try {
      if (activeEngine === "copy") {
        // Same scancode sequence as copy.sh's Ctrl+Alt+Del button.
        [29, 56, 83, 157, 184, 211].forEach(function (code) {
          emulator.s.send("keyboard-code", code);
        });
      } else {
        emulator.keyboard_send_scancodes([0x1d, 0x38, 0x53, 0xd3, 0xb8, 0x9d]);
      }
      focusScreen();
    } catch (err) {
      setStatus("Could not send Ctrl+Alt+Del: " + (err && err.message ? err.message : err));
    }
  }

  async function goFullscreen() {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (els.screen.requestFullscreen) {
        await els.screen.requestFullscreen();
      } else {
        toast("This browser does not support fullscreen.");
      }
    } catch (err) {
      toast("Fullscreen failed: " + (err && err.message ? err.message : err));
    }
  }

  /* ------------------------------------------------------------ events */

  els.search.addEventListener("input", renderCatalog);

  els.screen.addEventListener("click", focusScreen);

  document.addEventListener("click", function (event) {
    if (!els.modal.hidden && emulator && !els.screen.contains(event.target)) {
      releaseKeyboard();
    }
  });

  els.close.addEventListener("click", closeVm);
  els.stop.addEventListener("click", closeVm);
  els.pause.addEventListener("click", togglePause);
  els.reset.addEventListener("click", resetVm);
  els.cad.addEventListener("click", sendCtrlAltDel);
  els.fullscreen.addEventListener("click", goFullscreen);

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !els.modal.hidden) {
      if (document.fullscreenElement) return;
      closeVm();
    }
  });

  /* ------------------------------------------------------------ startup */

  async function loadCatalog() {
    try {
      var res = await fetch("/api/catalog", { cache: "no-store" });
      if (!res.ok) throw new Error("catalog request failed: HTTP " + res.status);
      var data = await res.json();
      catalog = Array.isArray(data.items) ? data.items : [];
      catalog.forEach(function (item) {
        itemsById[item.id] = item;
      });
      renderFilters();
      renderCatalog();

      var stats = data.stats || {};
      var bootable = catalog.filter(isBootable).length;
      els.footerStats.textContent =
        catalog.length +
        " systems · " +
        bootable +
        " ready to boot · " +
        (stats.withState || 0) +
        " with saved states · " +
        (stats.partial || 0) +
        " incomplete";
    } catch (err) {
      els.count.textContent = "Could not load the catalog.";
      els.catalog.replaceChildren();
      els.empty.hidden = false;
      els.empty.textContent =
        "The relay catalog could not be loaded. Start the server with `node server.js` and refresh.";
      toast("Catalog error: " + (err && err.message ? err.message : err));
    }
  }

  async function loadStatus() {
    try {
      var res = await fetch("/api/status", { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      var status = await res.json();
      var text =
        status.release.volumes +
        " volumes · " +
        (status.release.bytes / 1024 ** 3).toFixed(1) +
        " GiB";
      els.relay.textContent = "relay online · " + text;
      els.relay.className = "status-pill ok";
      els.relay.title =
        status.index.files.toLocaleString() +
        " indexed files · cache " +
        (status.cache.diskBytes / 1024 ** 2).toFixed(0) +
        " MB";
    } catch (err) {
      els.relay.textContent = "relay offline";
      els.relay.className = "status-pill bad";
    }
  }

  loadStatus();
  loadCatalog();
})();
