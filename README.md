# Snowy Desktop Wallpaper (`snowy@shor`)

A GPU-accelerated native **Linux Mint Cinnamon** extension that renders silky-smooth **60–180+ FPS** parallax snowfall directly above your desktop wallpaper (and cleanly behind desktop icons & windows).

## Features (v0.3.1)

- **100% GPU-Accelerated & Architecture-Agnostic**: Uses Cinnamon 6.2+'s leak-free `Cinnamon.GLSLEffect` fragment shader inside Muffin's OpenGL/Cogl compositor — strictly GLSL 1.20 / GLSL ES 1.00 compliant across NVIDIA, AMD, and Intel GPUs on any architecture.
- **6-Layer Crisp Classic Parallax Snowfall**: Sharper, smaller, bright snow-white flakes across 6 parallax depth layers (no blurry camera-bokeh blobs) with gentle individual flutter and winter sparkle.
- **Per-Monitor Native Refresh Rate**: Dedicated overlay & independent `Clutter.Timeline` per monitor (e.g. `2560x1440 @ 180Hz` + `1920x1080 @ 60Hz`), with zero-churn uniform buffers, optional `fpsLimit` capping, and DPI-normalized flake sizing.
- **Continuous Organic Wind & Gusts**: Multi-octave wind velocity integrated smoothly into horizontal drift, mathematically wrapped at 1024s across vertical fall, horizontal wind, and sway oscillators with zero seam or float32 drift even over weeks of uptime.
- **Growing Sculpted Dual-Layer Snowbank**: An organic two-layer rolling snowdrift rests right on top of each monitor's bottom work-area edge (automatically sitting above Cinnamon's bottom panel), emerging softly in drift pockets without a jarring thin white line and gradually growing over ~10 minutes of active snowfall. *(Cursor wake is off by default and kept ready for Phase 2 GUI settings.)*
- **Strict Behind-Windows Layering & Smart Auto-Pause**: Re-pins strictly above `global.background_actor` on every window restack/focus change so snow always falls around open windows (never on top), pauses per monitor when maximized or covered by side-by-side tiled windows (exact multi-window union coverage), pauses all monitors during fullscreen apps/games, and pauses while locked via `org.cinnamon.ScreenSaver`.

## Installation (Host Terminal)

Run from a normal Linux Mint terminal:

```bash
cd /mnt/LINUX_DISK/Programming/snowy
chmod +x scripts/install.sh scripts/uninstall.sh
./scripts/install.sh --enable
```

Then either toggle **Snowy Desktop Wallpaper** in **System Settings → Extensions**, or reload Cinnamon with `Alt+F2` → `r` → `Enter`.

### Viewing Logs / Diagnostics

```bash
grep -i 'snowy@shor' ~/.xsession-errors | tail -n 30
```

### Uninstall

```bash
./scripts/uninstall.sh
```

## Configuration (Phase 1) & Phase 2 Roadmap

All visual and performance parameters live in `snowy@shor/config.js` (`density`, `speed`, `flakeSize`, `opacity`, `colorTint`, `windBase`, `windGustStrength`, `cursorInteraction`, `accumulationEnabled`, `fpsLimit`, `pauseAllOnFullscreen`, `pauseMonitorOnMaximized`).

**Phase 2** will wire these keys directly into Cinnamon's native Extension Settings GUI (`settings-schema.json` + `Settings.ExtensionSettings`) for live slider/color customization.

## Testing & GPU Benchmarks

Run the full validation suite (GLSL validation, physics/occlusion unit tests, real GPU benchmark at 1440p & 1080p, and rendered PNG inspection):

```bash
python3 test/validate_shader.py
python3 test/test_physics.py
cjs test/test_js_runtime.js   # run on host Linux Mint to execute JS unit tests directly
```
