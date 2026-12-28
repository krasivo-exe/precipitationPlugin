/* exported DEFAULT_CONFIG, getConfig */
'use strict';

/**
 * Default configuration for Snowy Desktop Wallpaper.
 *
 * Designed so Phase 2 GUI settings (settings-schema.json + Settings.ExtensionSettings)
 * map 1-to-1 onto these keys without touching the shader or renderer internals.
 */
var DEFAULT_CONFIG = {
    // Visual density multiplier (0.25 = light flurries, 1.0 = balanced, 1.8 = heavy snow)
    density: 1.0,

    // Vertical fall speed multiplier (1.0 = calm natural snowfall)
    speed: 1.0,

    // Flake radius multiplier (1.0 = balanced soft parallax flakes)
    flakeSize: 1.0,

    // Overall opacity (0.0 - 1.0)
    opacity: 0.90,

    // Subtle cool-white snow tint (harmonizes with Nord/dark wallpapers, still bright on light ones)
    colorTint: [0.95, 0.97, 1.0],

    // Base wind drift & organic gust strength (in horizontal grid units/sec)
    windBase: 0.14,
    windGustStrength: 0.24,

    // Subtle cursor wake interaction (0.0 = off, 1.0 = gentle breeze)
    cursorInteraction: 0.85,

    // Soft bottom snow accumulation drift along the work-area edge (0.0 = off, 1.0 = max subtle drift)
    accumulationEnabled: true,
    accumulationMax: 0.85,
    accumulationBuildSeconds: 90.0,

    // Frame rate control:
    //   0   = Native compositor vsync (matches 180Hz on primary / 60Hz on secondary)
    //   60  = Cap at 60 FPS
    //   120 = Cap at 120 FPS
    fpsLimit: 0,

    // Multi-monitor & smart power/gaming auto-pause
    enableAllMonitors: true,
    pauseAllOnFullscreen: true,
    pauseMonitorOnMaximized: true,
    // Fraction of a monitor's work area covered by a single normal window to count as occluded
    occlusionCoverageThreshold: 0.95,
    // Grace delay (ms) before resuming after a fullscreen/maximized window closes
    resumeDelayMs: 250,

    // Enable verbose logging to ~/.xsession-errors for debugging
    debugLogging: false
};

function getConfig(overrides) {
    var cfg = {};
    var keys = Object.keys(DEFAULT_CONFIG);
    for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var val = DEFAULT_CONFIG[k];
        cfg[k] = Array.isArray(val) ? val.slice() : val;
    }
    if (overrides && typeof overrides === 'object') {
        var oKeys = Object.keys(overrides);
        for (var j = 0; j < oKeys.length; j++) {
            var ok = oKeys[j];
            if (Object.prototype.hasOwnProperty.call(cfg, ok)) {
                cfg[ok] = overrides[ok];
            }
        }
    }
    return cfg;
}
