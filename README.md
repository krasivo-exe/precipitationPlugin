# Snowy Desktop Wallpaper (`snowy@shor`)

A GPU-accelerated native **Linux Mint Cinnamon** extension that renders silky-smooth **60–180+ FPS** parallax snowfall directly above your desktop wallpaper (and cleanly behind desktop icons & windows).

## Features (v0.5.0)

- **Three Weather Modes (Instant Zero-Flicker Switching)**:
  - **Crisp Classic Snowfall**: 6 parallax layers of sharp bright snow-white flakes + a growing sculpted dual-layer snowbank along the bottom work-area edge.
  - **Crisp Angled Rain**: 5 parallax layers of wind-slanted rain streaks + tiny asymmetric bouncing splash ripples along the top edge of your bottom panel.
  - **Atmospheric Drizzle & Mist**: 4 fine, calm parallax drizzle layers + lazily drifting procedural ground mist along the bottom edge.
- **Native Cinnamon Extension Settings GUI**: Configure everything live from **System Settings → Extensions → Snowy Desktop Wallpaper → Configure** across 4 tabs (Weather, Snow, Rain & Drizzle, Performance) — density, speed, wind, opacity, color tints, snowbank growth, rain streaks/splashes, mist intensity, FPS cap, and auto-pause thresholds.
- **Built-In Live Hotkeys & CLI Toggle**:
  - `Super+Alt+E` toggles weather on/off; `Super+Alt+W` cycles `Snow → Rain → Drizzle → Off` (both customizable in Settings).
  - `./scripts/toggle.sh [--toggle|--snow|--rain|--drizzle|--off|--cycle|--extension]` for terminal or custom-shortcut control.
- **100% GPU-Accelerated & Architecture-Agnostic**: Uses Cinnamon 6.2+'s leak-free `Cinnamon.GLSLEffect` fragment shader inside Muffin's OpenGL/Cogl compositor — strictly GLSL 1.20 / GLSL ES 1.00 compliant across NVIDIA, AMD, and Intel GPUs on any architecture (~2,400 FPS Snow / ~11,100 FPS Rain at 1440p on RTX 4070 Ti SUPER).
- **Per-Monitor Native Refresh Rate**: Dedicated overlay & independent `Clutter.Timeline` per monitor (e.g. `2560x1440 @ 180Hz` + `1920x1080 @ 60Hz`), with zero-churn uniform buffers, optional FPS cap, and DPI-normalized sizing.
- **Strict Behind-Windows Layering & Smart Auto-Pause**: Re-pins strictly above `global.background_actor` on every window restack/focus change so weather always falls around open windows (never on top), pauses per monitor when maximized or covered by side-by-side tiled windows (exact multi-window union coverage), pauses all monitors during fullscreen apps/games, and pauses while locked via `org.cinnamon.ScreenSaver`.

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

## Configuration & Quick Toggling

- **GUI:** Open **System Settings → Extensions**, select **Snowy Desktop Wallpaper**, and click the **Configure (gear)** button.
- **Hotkeys:** `Super+Alt+E` (Toggle On/Off) and `Super+Alt+W` (Cycle `Snow → Rain → Drizzle → Off`), customizable in the extension's Settings window.
- **CLI:**
  ```bash
  ./scripts/toggle.sh             # toggle on/off live
  ./scripts/toggle.sh --snow      # switch live to Snow
  ./scripts/toggle.sh --rain      # switch live to Rain
  ./scripts/toggle.sh --drizzle   # switch live to Drizzle & Mist
  ./scripts/toggle.sh --cycle     # cycle Snow -> Rain -> Drizzle -> Off
  ```

## Testing & GPU Benchmarks

Run the full validation suite (GLSL validation, physics/occlusion unit tests, real GPU benchmark at 1440p & 1080p, and rendered PNG inspection):

```bash
python3 test/validate_shader.py
python3 test/test_physics.py
cjs test/test_js_runtime.js   # run on host Linux Mint to execute JS unit tests directly
```

## License

Licensed under the [GNU General Public License v3.0](LICENSE) (GPL-3.0).
