/* exported PERIOD_SECONDS, SnowSimulation, computeMonitorOcclusion, shouldRenderFrame */
'use strict';

/**
 * Exact periodic wrap interval in seconds.
 *
 * All shader layer speeds are multiples of 0.25 cells/sec and cell hashes wrap
 * modulo 256, so 1024.0 seconds wraps every layer and sway wave with ZERO visual
 * seam while preserving sub-millisecond float32 precision even at 180+ FPS over
 * weeks of continuous uptime.
 */
var PERIOD_SECONDS = 1024.0;
var TWO_PI = Math.PI * 2.0;

function wrapPeriod(value, period) {
    var m = value % period;
    return m < 0 ? m + period : m;
}

function clamp(v, lo, hi) {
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
    this.windVelocity = config.windBase || 0.0;
    this.windTilt = 0.0;
    this._gustClock = 0.0;
    this.accumulation = 0.0;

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
 * Advance global wind, time, and accumulation by dt seconds.
 * dt is automatically clamped so resuming from pause never causes a jump.
 */
SnowSimulation.prototype.step = function (rawDt) {
    var dt = clamp(rawDt, 0.0, 0.1);
    if (dt <= 0.0) {
        return;
    }

    var cfg = this._config;
    var speed = Math.max(0.05, cfg.speed);

    // Continuous time scaled by speed, wrapped cleanly at PERIOD_SECONDS
    this.time = wrapPeriod(this.time + dt * speed, PERIOD_SECONDS);

    // Smooth multi-octave wind gusts (never reverses abruptly, feels like real winter breeze)
    this._gustClock += dt;
    var g1 = Math.sin(this._gustClock * 0.19);
    var g2 = Math.sin(this._gustClock * 0.47 + 1.3) * 0.55;
    var g3 = Math.sin(this._gustClock * 0.083 - 0.8) * 0.75;
    var gustWave = (g1 + g2 + g3) / 2.3; // roughly [-1, 1]

    var targetWind = cfg.windBase + cfg.windGustStrength * gustWave;
    // Exponential smoothing toward target wind speed
    var windAlpha = 1.0 - Math.exp(-dt * 1.6);
    this.windVelocity += (targetWind - this.windVelocity) * windAlpha;

    // Integrate wind velocity into horizontal offset so gusts never jump backwards
    this.windOffset = wrapPeriod(this.windOffset + this.windVelocity * dt * speed, PERIOD_SECONDS);

    // Normalized wind slant for subtle flake tilt/sway bias
    this.windTilt = clamp(this.windVelocity * 1.5, -1.0, 1.0);

    // Soft snow accumulation along the bottom work-area edge
    if (cfg.accumulationEnabled && cfg.accumulationMax > 0.0) {
        var buildSec = Math.max(1.0, cfg.accumulationBuildSeconds || 90.0);
        var targetAccum = clamp(cfg.accumulationMax, 0.0, 1.0);
        if (this.accumulation < targetAccum) {
            this.accumulation = Math.min(targetAccum, this.accumulation + (targetAccum * dt) / buildSec);
        } else if (this.accumulation > targetAccum) {
            this.accumulation = Math.max(targetAccum, this.accumulation - dt * 0.25);
        }
    } else {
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
    } else {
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
    if (!fpsLimit || fpsLimit <= 0) {
        return true;
    }
    if (lastFrameUs <= 0) {
        return true;
    }
    var minIntervalUs = 1000000.0 / fpsLimit;
    // Allow a tiny 0.5ms tolerance so vsync beats don't accidentally skip every other frame
    return (nowUs - lastFrameUs) >= (minIntervalUs - 500.0);
}

/**
 * Compute per-monitor pause state from a list of monitor descriptors and
 * normalized window descriptors.
 *
 * monitors: [{ index, x, y, width, height, workArea: { x, y, width, height } }]
 * windows:  [{ monitorIndex, isFullscreen, isMaximizedBoth, isVisible, isDesktopOrDock, rect: { x, y, width, height } }]
 * config:   { pauseAllOnFullscreen, pauseMonitorOnMaximized, occlusionCoverageThreshold }
 *
 * Returns: { anyFullscreen: bool, pausedByMonitor: { [index]: bool }, anyActive: bool }
 */
function computeMonitorOcclusion(monitors, windows, config) {
    var pausedByMonitor = {};
    for (var i = 0; i < monitors.length; i++) {
        pausedByMonitor[monitors[i].index] = false;
    }

    var anyFullscreen = false;
    var threshold = (config.occlusionCoverageThreshold !== undefined)
        ? config.occlusionCoverageThreshold
        : 0.95;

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

        // Also catch borderless/tiled/near-fullscreen windows covering >= threshold of work area
        if (win.rect) {
            for (var m = 0; m < monitors.length; m++) {
                var mon = monitors[m];
                if (pausedByMonitor[mon.index]) {
                    continue;
                }
                var wa = mon.workArea || mon;
                var area = wa.width * wa.height;
                if (area <= 0) {
                    continue;
                }
                var ix1 = Math.max(wa.x, win.rect.x);
                var iy1 = Math.max(wa.y, win.rect.y);
                var ix2 = Math.min(wa.x + wa.width, win.rect.x + win.rect.width);
                var iy2 = Math.min(wa.y + wa.height, win.rect.y + win.rect.height);
                if (ix2 > ix1 && iy2 > iy1) {
                    var covered = ((ix2 - ix1) * (iy2 - iy1)) / area;
                    if (covered >= threshold) {
                        pausedByMonitor[mon.index] = true;
                    }
                }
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
