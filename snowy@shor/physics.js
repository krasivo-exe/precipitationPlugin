/* exported PERIOD_SECONDS, SnowSimulation, computeMonitorOcclusion, shouldRenderFrame */
'use strict';

/**
 * Exact periodic wrap interval in seconds.
 *
 * All shader layer vertical speeds AND horizontal wind cell speeds are exact
 * multiples of 0.25 cells/sec, sway frequencies are even multiples of 2*PI/1024,
 * and cell hashes wrap modulo 256 — so 1024.0 seconds wraps every layer and
 * oscillator with ZERO visual seam while preserving sub-millisecond float32
 * precision at 180+ FPS over weeks of continuous uptime.
 */
var PERIOD_SECONDS = 1024.0;
var TWO_PI = Math.PI * 2.0;

function wrapPeriod(value, period) {
    if (!Number.isFinite(value) || !Number.isFinite(period) || period <= 0.0) {
        return 0.0;
    }
    var m = value % period;
    return m < 0.0 ? m + period : m;
}

function clamp(v, lo, hi) {
    if (!Number.isFinite(v)) {
        return lo;
    }
    return v < lo ? lo : (v > hi ? hi : v);
}

/**
 * Pure, framework-independent simulation state for continuous wind gusts,
 * damped per-monitor cursor wake, and soft snow accumulation.
 */
function SnowSimulation(config) {
    this._config = config;
    this.time = 0.0;
    this.windOffset = 0.0;
    this.windVelocity = clamp(config.windBase, -3.0, 3.0);
    this.windTilt = 0.0;

    // 3 wrapped gust phases modulo 2*PI (no unbounded clock growth)
    this._gustPhase1 = 0.0;
    this._gustPhase2 = 1.3;
    this._gustPhase3 = TWO_PI - 0.8;

    this.accumulation = 0.0;
    this._accumElapsed = 0.0;

    // Per-monitor smoothed cursor state keyed by monitor index
    this._cursors = {};
}

SnowSimulation.prototype.updateConfig = function (config) {
    this._config = config;
};

SnowSimulation.prototype._getCursorState = function (monitorIndex) {
    if (!this._cursors[monitorIndex]) {
        this._cursors[monitorIndex] = {
            initialized: false,
            active: false,
            x: -10.0,
            y: -10.0,
            smoothX: -10.0,
            smoothY: -10.0,
            vx: 0.0,
            vy: 0.0
        };
    }
    return this._cursors[monitorIndex];
};

/**
 * Reset cursor state for a single monitor (prevents phantom velocity impulse on unpause).
 */
SnowSimulation.prototype.resetCursor = function (monitorIndex) {
    var state = this._cursors[monitorIndex];
    if (!state) {
        return;
    }
    state.initialized = false;
    state.active = false;
    state.x = -10.0;
    state.y = -10.0;
    state.smoothX = -10.0;
    state.smoothY = -10.0;
    state.vx = 0.0;
    state.vy = 0.0;
};

/**
 * Reset all cursor states and remove entries for disconnected monitors.
 */
SnowSimulation.prototype.pruneCursors = function (validIndices) {
    var validSet = {};
    if (Array.isArray(validIndices)) {
        for (var i = 0; i < validIndices.length; i++) {
            validSet[String(validIndices[i])] = true;
        }
    }
    var keys = Object.keys(this._cursors);
    for (var j = 0; j < keys.length; j++) {
        if (!validSet[keys[j]]) {
            delete this._cursors[keys[j]];
        } else {
            this.resetCursor(keys[j]);
        }
    }
};

/**
 * Advance global wind, time, and accumulation by dt seconds.
 * dt is automatically clamped so resuming from pause never causes a jump.
 */
SnowSimulation.prototype.step = function (rawDt) {
    var dt = clamp(rawDt, 0.0, 0.1);
    if (dt <= 0.0) {
        return;
    }

    var cfg = this._config;
    var speed = clamp(cfg.speed, 0.05, 4.0);

    // Continuous time scaled by speed, wrapped cleanly at PERIOD_SECONDS
    this.time = wrapPeriod(this.time + dt * speed, PERIOD_SECONDS);

    // Smooth multi-octave wind gusts with bounded phase accumulators
    this._gustPhase1 = wrapPeriod(this._gustPhase1 + dt * 0.19, TWO_PI);
    this._gustPhase2 = wrapPeriod(this._gustPhase2 + dt * 0.47, TWO_PI);
    this._gustPhase3 = wrapPeriod(this._gustPhase3 + dt * 0.083, TWO_PI);

    var g1 = Math.sin(this._gustPhase1);
    var g2 = Math.sin(this._gustPhase2) * 0.55;
    var g3 = Math.sin(this._gustPhase3) * 0.75;
    var gustWave = (g1 + g2 + g3) / 2.3; // roughly [-1, 1]

    var windBase = clamp(cfg.windBase, -3.0, 3.0);
    var windGust = clamp(cfg.windGustStrength, 0.0, 3.0);
    var targetWind = windBase + windGust * gustWave;

    // Exponential smoothing toward target wind speed
    var windAlpha = 1.0 - Math.exp(-dt * 1.6);
    this.windVelocity += (targetWind - this.windVelocity) * windAlpha;

    // Integrate wind velocity into horizontal offset so gusts never jump backwards
    this.windOffset = wrapPeriod(this.windOffset + this.windVelocity * dt * speed, PERIOD_SECONDS);

    // Normalized wind slant for subtle flake tilt/sway bias
    this.windTilt = clamp(this.windVelocity * 1.5, -1.0, 1.0);

    // Gradually growing sculpted snowbank along the bottom work-area edge
    // Uses an ease-out growth curve: visible dusting quickly, full drifts over accumulationBuildSeconds
    if (cfg.accumulationEnabled && cfg.accumulationMax > 0.0) {
        var buildSec = clamp(cfg.accumulationBuildSeconds, 1.0, 3600.0);
        var targetAccum = clamp(cfg.accumulationMax, 0.0, 1.0);
        this._accumElapsed = Math.min(buildSec, this._accumElapsed + dt);
        var progress = clamp(this._accumElapsed / buildSec, 0.0, 1.0);
        var curve = 1.0 - Math.pow(1.0 - progress, 1.65);
        var desired = targetAccum * curve;
        if (this.accumulation < desired) {
            this.accumulation = desired;
        } else if (this.accumulation > targetAccum) {
            this.accumulation = Math.max(targetAccum, this.accumulation - dt * 0.25);
        }
    } else {
        this._accumElapsed = Math.max(0.0, this._accumElapsed - dt * 4.0);
        this.accumulation = Math.max(0.0, this.accumulation - dt * 0.5);
    }
};

/**
 * Update per-monitor cursor wake using global pointer coordinates (px, py)
 * and monitor geometry { x, y, width, height }.
 */
SnowSimulation.prototype.updateCursor = function (monitorIndex, pointerX, pointerY, monitor, rawDt) {
    var dt = clamp(rawDt, 0.0005, 0.1);
    var state = this._getCursorState(monitorIndex);

    var inside = (
        Number.isFinite(pointerX) &&
        Number.isFinite(pointerY) &&
        pointerX >= monitor.x &&
        pointerX < monitor.x + monitor.width &&
        pointerY >= monitor.y &&
        pointerY < monitor.y + monitor.height
    );

    if (inside) {
        var nx = (pointerX - monitor.x) / Math.max(1, monitor.width);
        var ny = (pointerY - monitor.y) / Math.max(1, monitor.height);

        if (!state.initialized || !state.active) {
            state.smoothX = nx;
            state.smoothY = ny;
            state.x = nx;
            state.y = ny;
            state.vx = 0.0;
            state.vy = 0.0;
            state.initialized = true;
            state.active = true;
        } else {
            var instVx = clamp((nx - state.x) / dt, -3.5, 3.5);
            var instVy = clamp((ny - state.y) / dt, -3.5, 3.5);

            // Fast response to movement, smooth decay to rest
            var posBlend = 1.0 - Math.exp(-dt * 18.0);
            var velBlend = 1.0 - Math.exp(-dt * 9.0);
            state.smoothX += (nx - state.smoothX) * posBlend;
            state.smoothY += (ny - state.smoothY) * posBlend;
            state.vx += (instVx - state.vx) * velBlend;
            state.vy += (instVy - state.vy) * velBlend;
            state.x = nx;
            state.y = ny;
        }
    } else if (state.active || state.vx !== 0.0 || state.vy !== 0.0) {
        // Decay wake smoothly to zero when cursor leaves this monitor
        var decay = Math.exp(-dt * 5.0);
        state.vx *= decay;
        state.vy *= decay;
        if (Math.abs(state.vx) < 0.002 && Math.abs(state.vy) < 0.002) {
            state.vx = 0.0;
            state.vy = 0.0;
            state.active = false;
            state.smoothX = -10.0;
            state.smoothY = -10.0;
        }
    }

    return state;
};

/**
 * Determine whether enough time has elapsed to render the next frame
 * under the configured fpsLimit (0 = native vsync, always true).
 */
function shouldRenderFrame(nowUs, lastFrameUs, fpsLimit) {
    if (!Number.isFinite(fpsLimit) || fpsLimit <= 0) {
        return true;
    }
    if (!Number.isFinite(lastFrameUs) || lastFrameUs <= 0) {
        return true;
    }
    var minIntervalUs = 1000000.0 / fpsLimit;
    // Allow a tiny 0.5ms tolerance so vsync beats don't accidentally skip every other frame
    return (nowUs - lastFrameUs) >= (minIntervalUs - 500.0);
}

/**
 * Compute exact union area of a list of axis-aligned rectangles clipped to workArea
 * using an X-coordinate sweep line. Handles 2+ tiled/side-by-side windows accurately.
 */
function _computeUnionCoverage(workArea, rects) {
    var waArea = workArea.width * workArea.height;
    if (waArea <= 0 || !rects || rects.length === 0) {
        return 0.0;
    }

    var waX1 = workArea.x;
    var waY1 = workArea.y;
    var waX2 = workArea.x + workArea.width;
    var waY2 = workArea.y + workArea.height;

    var clipped = [];
    var xs = [];
    for (var i = 0; i < rects.length; i++) {
        var r = rects[i];
        var x1 = Math.max(waX1, r.x);
        var y1 = Math.max(waY1, r.y);
        var x2 = Math.min(waX2, r.x + r.width);
        var y2 = Math.min(waY2, r.y + r.height);
        if (x2 > x1 && y2 > y1) {
            clipped.push({ x1: x1, y1: y1, x2: x2, y2: y2 });
            xs.push(x1, x2);
        }
    }

    if (clipped.length === 0) {
        return 0.0;
    }

    xs.sort(function (a, b) { return a - b; });

    var coveredArea = 0.0;
    for (var s = 0; s < xs.length - 1; s++) {
        var sx1 = xs[s];
        var sx2 = xs[s + 1];
        if (sx2 <= sx1) {
            continue;
        }

        // Gather Y-intervals of all clipped rects spanning this X strip
        var ys = [];
        for (var c = 0; c < clipped.length; c++) {
            var cr = clipped[c];
            if (cr.x1 <= sx1 && cr.x2 >= sx2) {
                ys.push([cr.y1, cr.y2]);
            }
        }
        if (ys.length === 0) {
            continue;
        }

        ys.sort(function (a, b) { return a[0] - b[0]; });
        var mergedH = 0.0;
        var curStart = ys[0][0];
        var curEnd = ys[0][1];
        for (var y = 1; y < ys.length; y++) {
            if (ys[y][0] <= curEnd) {
                if (ys[y][1] > curEnd) {
                    curEnd = ys[y][1];
                }
            } else {
                mergedH += (curEnd - curStart);
                curStart = ys[y][0];
                curEnd = ys[y][1];
            }
        }
        mergedH += (curEnd - curStart);
        coveredArea += (sx2 - sx1) * mergedH;
    }

    return coveredArea / waArea;
}

/**
 * Compute per-monitor pause state from monitor descriptors, window descriptors,
 * and optional authoritative compositor fullscreen monitor flags.
 *
 * Detects single maximized/fullscreen windows AND multi-window tiled coverage
 * (e.g. two side-by-side windows covering >= threshold of a monitor's work area).
 */
function computeMonitorOcclusion(monitors, windows, config) {
    var pausedByMonitor = {};
    var anyFullscreen = false;
    var rectsByMonitor = {};

    for (var i = 0; i < monitors.length; i++) {
        var idx = monitors[i].index;
        var isMonFs = !!monitors[i].inFullscreen;
        pausedByMonitor[idx] = isMonFs;
        rectsByMonitor[idx] = [];
        if (isMonFs) {
            anyFullscreen = true;
        }
    }

    var threshold = clamp(
        (config.occlusionCoverageThreshold !== undefined) ? config.occlusionCoverageThreshold : 0.95,
        0.5,
        1.0
    );

    for (var w = 0; w < windows.length; w++) {
        var win = windows[w];
        if (!win.isVisible || win.isDesktopOrDock) {
            continue;
        }

        if (win.isFullscreen) {
            anyFullscreen = true;
            if (pausedByMonitor[win.monitorIndex] !== undefined) {
                pausedByMonitor[win.monitorIndex] = true;
            }
            continue;
        }

        if (!config.pauseMonitorOnMaximized) {
            continue;
        }

        if (win.isMaximizedBoth) {
            if (pausedByMonitor[win.monitorIndex] !== undefined) {
                pausedByMonitor[win.monitorIndex] = true;
            }
            continue;
        }

        if (win.rect && win.rect.width > 0 && win.rect.height > 0) {
            for (var m = 0; m < monitors.length; m++) {
                var mon = monitors[m];
                if (pausedByMonitor[mon.index]) {
                    continue;
                }
                rectsByMonitor[mon.index].push(win.rect);
            }
        }
    }

    // Evaluate exact multi-window union coverage per non-paused monitor
    if (config.pauseMonitorOnMaximized) {
        for (var u = 0; u < monitors.length; u++) {
            var monU = monitors[u];
            if (pausedByMonitor[monU.index]) {
                continue;
            }
            var wa = monU.workArea || monU;
            if (_computeUnionCoverage(wa, rectsByMonitor[monU.index]) >= threshold) {
                pausedByMonitor[monU.index] = true;
            }
        }
    }

    if (anyFullscreen && config.pauseAllOnFullscreen) {
        for (var k = 0; k < monitors.length; k++) {
            pausedByMonitor[monitors[k].index] = true;
        }
    }

    var anyActive = false;
    for (var j = 0; j < monitors.length; j++) {
        if (!pausedByMonitor[monitors[j].index]) {
            anyActive = true;
            break;
        }
    }

    return {
        anyFullscreen: anyFullscreen,
        pausedByMonitor: pausedByMonitor,
        anyActive: anyActive
    };
}
