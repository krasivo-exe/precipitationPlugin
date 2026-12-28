#!/usr/bin/env python3
"""
Verification suite for Snowy Desktop Wallpaper's shader periodic wrap math,
2x2 zero-clipping bounds, occlusion logic, and direct JS execution of
snowy@shor/config.js + snowy@shor/physics.js when cjs/gjs/node is available.
"""

import math
import os
import re
import shutil
import subprocess
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PHYSICS_JS = os.path.join(REPO_ROOT, "snowy@shor", "physics.js")
SHADER_JS = os.path.join(REPO_ROOT, "snowy@shor", "shader.js")
JS_TEST = os.path.join(REPO_ROOT, "test", "test_js_runtime.js")


def require(cond: bool, msg: str) -> None:
    if not cond:
        raise RuntimeError(msg)


def test_periodic_wrap_and_clipping_math() -> None:
    """Verify exact 1024s seamless wrap for fallSpeed, windCellSpeed, swayX, swayY, and 2x2 reach."""
    with open(PHYSICS_JS, "r", encoding="utf-8") as f:
        phys = f.read()
    with open(SHADER_JS, "r", encoding="utf-8") as f:
        shdr = f.read()

    m_period = re.search(r"var\s+PERIOD_SECONDS\s*=\s*([0-9.]+);", phys)
    require(m_period is not None, "PERIOD_SECONDS missing in physics.js")
    period = float(m_period.group(1))
    require(period == 1024.0, f"Expected PERIOD_SECONDS == 1024.0, got {period}")

    require("mod(p, 256.0)" in shdr, "snowy_hash32 must wrap mod 256.0")
    require("2.0 * floor(" in shdr, "sway freqMul must be forced even so swayY wraps seamlessly at 1024s")
    require("1.0 - smoothstep(softness, 1.0, t)" in shdr, "outer smoothstep must use ascending edges")

    # Extract all snowy_layer calls: (..., layerIdx, scale, fallSpeed, windCellSpeed, baseRadius * sizeMul, ...)
    calls = re.findall(
        r"snowy_layer\([^,]+,[^,]+,[^,]+,[^,]+,\s*([0-9.]+),\s*([0-9.]+),\s*([0-9.]+),\s*([0-9.]+),\s*([0-9.]+)",
        shdr,
    )
    require(len(calls) == 6, f"Expected 6 parallax layers, found {len(calls)}")

    prev_world_wind = 0.0
    for idx_s, scale_s, speed_s, wind_s, rad_s in calls:
        scale = float(scale_s)
        fall_speed = float(speed_s)
        wind_cell_speed = float(wind_s)
        base_rad = float(rad_s)

        # Verify fallSpeed * 1024 is an exact multiple of 256
        fall_cycles = (fall_speed * period) / 256.0
        require(
            abs(fall_cycles - round(fall_cycles)) < 1e-9,
            f"Layer {idx_s} fallSpeed={fall_speed} does not wrap seamlessly at {period}s",
        )

        # Verify windCellSpeed * 1024 is ALSO an exact multiple of 256 (zero horizontal seam!)
        wind_cycles = (wind_cell_speed * period) / 256.0
        require(
            abs(wind_cycles - round(wind_cycles)) < 1e-9,
            f"Layer {idx_s} windCellSpeed={wind_cell_speed} does not wrap seamlessly at {period}s",
        )

        # Verify monotonic parallax speed increase in screen space from far -> near
        world_wind = wind_cell_speed / scale
        require(
            world_wind > prev_world_wind,
            f"Layer {idx_s} world wind speed ({world_wind:.4f}) should exceed previous layer ({prev_world_wind:.4f})",
        )
        prev_world_wind = world_wind

        # Exact worst-case shifted 2x2 reach including max jitter(0.20) + max sway(0.16)
        # + max cursor push(0.18) + max flake radius at max sizeMul=1.8 (base_rad * 1.8 * 1.18)
        worst_reach = 0.20 + 0.16 + 0.18 + (base_rad * 1.8 * 1.18)
        require(
            worst_reach < 0.95,
            f"Layer {idx_s} worst-case 2x2 reach {worst_reach:.3f} risks clipping (must be < 1.0)",
        )

    m_omega = re.search(r"float\s+swayOmega\s*=\s*([0-9.]+);", shdr)
    require(m_omega is not None, "swayOmega missing in shader.js")
    omega = float(m_omega.group(1))
    require(abs(omega * period - 2.0 * math.pi) < 1e-6, "swayOmega must equal 2*PI / 1024")

    # Verify all 5 rain_layer + 4 drizzle rain_layer fall speeds wrap cleanly at 1024s modulo 256
    rain_calls = re.findall(
        r"rain_layer\([^,]+,\s*([0-9.]+),\s*([0-9.]+),\s*([0-9.]+),\s*([0-9.]+),",
        shdr,
    )
    require(len(rain_calls) == 9, f"Expected 9 rain/drizzle parallax layers (5 rain + 4 drizzle), found {len(rain_calls)}")
    for r_idx, _cs, _rs, r_speed_s in rain_calls:
        r_cycles = (float(r_speed_s) * period) / 256.0
        require(
            abs(r_cycles - round(r_cycles)) < 1e-9,
            f"Rain/drizzle layer {r_idx} fallSpeed={r_speed_s} does not wrap seamlessly at {period}s",
        )

    print("[PASS] 1024s wrap math (6 snow + 5 rain + 4 drizzle layers + even swayY) & 2x2 clipping invariant verified")


def run_js_runtime_tests_if_available() -> None:
    """Execute snowy@shor/config.js and physics.js directly whenever cjs/gjs/node is installed."""
    for runtime in ("cjs", "gjs", "node"):
        exe = shutil.which(runtime)
        if exe:
            res = subprocess.run([exe, JS_TEST], capture_output=True, text=True, timeout=30)
            if res.returncode != 0:
                raise RuntimeError(
                    f"Direct JS runtime test ({runtime}) failed:\n{res.stdout}\n{res.stderr}"
                )
            print(res.stdout.strip())
            print(f"[PASS] Direct JS execution of config.js & physics.js via {runtime}")
            return
    print("[INFO] No cjs/gjs/node runtime in sandbox PATH — run `cjs test/test_js_runtime.js` on host to execute JS unit tests directly.")


def test_occlusion_and_pacing_reference() -> None:
    """Cross-check reference occlusion matrix and dt-independent wind integration."""
    monitors = [
        {"index": 0, "x": 0, "y": 0, "width": 2560, "height": 1440,
         "workArea": {"x": 0, "y": 0, "width": 2560, "height": 1400}, "inFullscreen": False},
        {"index": 1, "x": 2560, "y": 180, "width": 1920, "height": 1080,
         "workArea": {"x": 2560, "y": 180, "width": 1920, "height": 1080}, "inFullscreen": False},
    ]

    def union_cov(wa, rects):
        area = wa["width"] * wa["height"]
        if area <= 0 or not rects:
            return 0.0
        clipped = []
        xs = set()
        for r in rects:
            x1 = max(wa["x"], r["x"])
            y1 = max(wa["y"], r["y"])
            x2 = min(wa["x"] + wa["width"], r["x"] + r["width"])
            y2 = min(wa["y"] + wa["height"], r["y"] + r["height"])
            if x2 > x1 and y2 > y1:
                clipped.append((x1, y1, x2, y2))
                xs.add(x1)
                xs.add(x2)
        if not clipped:
            return 0.0
        sxs = sorted(xs)
        cov = 0.0
        for a, b in zip(sxs, sxs[1:]):
            ys = sorted((y1, y2) for x1, y1, x2, y2 in clipped if x1 <= a and x2 >= b)
            if not ys:
                continue
            cs, ce = ys[0]
            mh = 0.0
            for y1, y2 in ys[1:]:
                if y1 <= ce:
                    ce = max(ce, y2)
                else:
                    mh += ce - cs
                    cs, ce = y1, y2
            mh += ce - cs
            cov += (b - a) * mh
        return cov / area

    def compute(mons, windows, pause_all_fs=True, pause_max=True, thresh=0.95):
        paused = {}
        rects_by_mon = {}
        any_fs = False
        for m in mons:
            is_fs = bool(m.get("inFullscreen", False))
            paused[m["index"]] = is_fs
            rects_by_mon[m["index"]] = []
            if is_fs:
                any_fs = True
        for w in windows:
            if not w["isVisible"] or w["isDesktopOrDock"]:
                continue
            if w["isFullscreen"]:
                any_fs = True
                paused[w["monitorIndex"]] = True
                continue
            if not pause_max:
                continue
            if w["isMaximizedBoth"]:
                paused[w["monitorIndex"]] = True
                continue
            r = w.get("rect")
            if r:
                for m in mons:
                    if not paused[m["index"]]:
                        rects_by_mon[m["index"]].append(r)
        if pause_max:
            for m in mons:
                if not paused[m["index"]] and union_cov(m["workArea"], rects_by_mon[m["index"]]) >= thresh:
                    paused[m["index"]] = True
        if any_fs and pause_all_fs:
            for m in mons:
                paused[m["index"]] = True
        return paused, any(not v for v in paused.values())

    # Unredirected fullscreen game detected via monitor.inFullscreen even with no MetaWindow flagged
    mons_fs = [dict(monitors[0], inFullscreen=True), dict(monitors[1])]
    p, active = compute(mons_fs, [])
    require(p == {0: True, 1: True} and active is False, "Authoritative inFullscreen must pause all monitors")

    # Maximized window on monitor 0 pauses only monitor 0
    p, active = compute(monitors, [
        {"monitorIndex": 0, "isFullscreen": False, "isMaximizedBoth": True, "isVisible": True, "isDesktopOrDock": False},
    ])
    require(p == {0: True, 1: False} and active is True, "Maximized monitor 0 should leave monitor 1 active")

    # Two full side-by-side tiled windows on monitor 0 -> pauses monitor 0, leaves monitor 1 active
    p, active = compute(monitors, [
        {"monitorIndex": 0, "isFullscreen": False, "isMaximizedBoth": False, "isVisible": True, "isDesktopOrDock": False,
         "rect": {"x": 0, "y": 0, "width": 1280, "height": 1400}},
        {"monitorIndex": 0, "isFullscreen": False, "isMaximizedBoth": False, "isVisible": True, "isDesktopOrDock": False,
         "rect": {"x": 1280, "y": 0, "width": 1280, "height": 1400}},
    ])
    require(p == {0: True, 1: False} and active is True, "Two full side-by-side windows should pause monitor 0")

    # Two side-by-side windows with margins (~75% coverage) -> keeps snowing around them
    p, active = compute(monitors, [
        {"monitorIndex": 0, "isFullscreen": False, "isMaximizedBoth": False, "isVisible": True, "isDesktopOrDock": False,
         "rect": {"x": 100, "y": 80, "width": 1100, "height": 1200}},
        {"monitorIndex": 0, "isFullscreen": False, "isMaximizedBoth": False, "isVisible": True, "isDesktopOrDock": False,
         "rect": {"x": 1360, "y": 80, "width": 1100, "height": 1200}},
    ])
    require(p == {0: False, 1: False} and active is True, "Side-by-side windows with margins should stay active")

    # Two overlapping windows (60% each, 75% union) -> must NOT sum to 120%
    p, active = compute(monitors, [
        {"monitorIndex": 0, "isFullscreen": False, "isMaximizedBoth": False, "isVisible": True, "isDesktopOrDock": False,
         "rect": {"x": 0, "y": 0, "width": 1536, "height": 1400}},
        {"monitorIndex": 0, "isFullscreen": False, "isMaximizedBoth": False, "isVisible": True, "isDesktopOrDock": False,
         "rect": {"x": 384, "y": 0, "width": 1536, "height": 1400}},
    ])
    require(p == {0: False, 1: False} and active is True, "Overlapping 75% union must stay active")

    # Verify dt-independent wrapped-phase wind integration (60Hz vs 180Hz)
    two_pi = 2.0 * math.pi
    def run_sim(hz, seconds):
        dt = 1.0 / hz
        t = 0.0
        wind_off = 0.0
        wind_v = 0.14
        p1, p2, p3 = 0.0, 1.3, two_pi - 0.8
        for _ in range(int(hz * seconds)):
            t = (t + dt) % 1024.0
            p1 = (p1 + dt * 0.19) % two_pi
            p2 = (p2 + dt * 0.47) % two_pi
            p3 = (p3 + dt * 0.083) % two_pi
            gw = (math.sin(p1) + math.sin(p2) * 0.55 + math.sin(p3) * 0.75) / 2.3
            target = 0.14 + 0.24 * gw
            wind_v += (target - wind_v) * (1.0 - math.exp(-dt * 1.6))
            wind_off = (wind_off + wind_v * dt) % 1024.0
        return t, wind_off

    t60, w60 = run_sim(60, 10.0)
    t180, w180 = run_sim(180, 10.0)
    require(abs(t60 - t180) < 1e-6, "Time diverged between 60Hz and 180Hz")
    require(abs(w60 - w180) < 0.01, f"Wind diverged between 60Hz ({w60}) and 180Hz ({w180})")

    print("[PASS] Reference occlusion matrix (including authoritative inFullscreen) & wrapped-phase wind verified")


if __name__ == "__main__":
    try:
        test_periodic_wrap_and_clipping_math()
        test_occlusion_and_pacing_reference()
        run_js_runtime_tests_if_available()
        print("All physics/math/occlusion tests passed!")
    except Exception as exc:
        print(f"[FAIL] {exc}", file=sys.stderr)
        sys.exit(1)
