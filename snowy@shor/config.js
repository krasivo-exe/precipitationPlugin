/* exported DEFAULT_CONFIG, parseColorTint, getConfig */
'use strict';

/**
 * Default configuration for Snowy Desktop Wallpaper (v0.4.0).
 *
 * Mapped 1-to-1 with settings-schema.json via Cinnamon's Settings.ExtensionSettings.
 */
var DEFAULT_CONFIG = {
    // Master weather switch & mode ('snow' | 'rain' | 'drizzle')
    weatherEnabled: true,
    weatherMode: 'snow',

    // Shared atmosphere parameters
    density: 1.0,
    speed: 1.0,
    opacity: 0.95,
    windBase: 0.14,
    windGustStrength: 0.24,

    // Snow parameters
    flakeSize: 1.0,
    colorTint: [0.98, 0.99, 1.0],
    cursorInteraction: 0.0,
    accumulationEnabled: true,
    accumulationMax: 1.0,
    accumulationBuildSeconds: 600.0,

    // Rain & Drizzle parameters
    rainStreakLength: 1.0,
    rainSplashesEnabled: true,
    rainColorTint: [0.81, 0.89, 0.97],
    drizzleMistStrength: 0.75,

    // Frame rate control (0 = native per-monitor vsync)
    fpsLimit: 0,

    // Multi-monitor & smart power/gaming auto-pause
    enableAllMonitors: true,
    pauseAllOnFullscreen: true,
    pauseMonitorOnMaximized: true,
    occlusionCoverageThreshold: 0.95,
    resumeDelayMs: 250,

    // Diagnostics
    debugLogging: false
};

function _clampFinite(val, lo, hi, fallback) {
    if (typeof val !== 'number' || !Number.isFinite(val)) {
        return fallback;
    }
    return val < lo ? lo : (val > hi ? hi : val);
}

function _toBool(val, fallback) {
    return (typeof val === 'boolean') ? val : fallback;
}

function _toWeatherMode(val, fallback) {
    if (val === 'snow' || val === 'rain' || val === 'drizzle') {
        return val;
    }
    return fallback;
}

/**
 * Parse a color tint from either an [r, g, b] float array (0..1) or a CSS
 * color string emitted by Cinnamon's settings colorchooser ("rgb(r,g,b)",
 * "rgba(r,g,b,a)", or "#rrggbb"). Always returns a fresh validated 3-float array.
 */
function parseColorTint(value, fallback) {
    var fb = (Array.isArray(fallback) && fallback.length === 3)
        ? [fallback[0], fallback[1], fallback[2]]
        : [0.98, 0.99, 1.0];

    if (Array.isArray(value) && value.length >= 3) {
        var r = value[0];
        var g = value[1];
        var b = value[2];
        if (typeof r === 'number' && typeof g === 'number' && typeof b === 'number' &&
            Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            return [
                r < 0.0 ? 0.0 : (r > 1.0 ? 1.0 : r),
                g < 0.0 ? 0.0 : (g > 1.0 ? 1.0 : g),
                b < 0.0 ? 0.0 : (b > 1.0 ? 1.0 : b)
            ];
        }
        return fb;
    }

    if (typeof value === 'string') {
        var s = value.trim();
        var rgbMatch = /^rgba?\(\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)/.exec(s);
        if (rgbMatch) {
            return [
                _clampFinite(parseFloat(rgbMatch[1]) / 255.0, 0.0, 1.0, fb[0]),
                _clampFinite(parseFloat(rgbMatch[2]) / 255.0, 0.0, 1.0, fb[1]),
                _clampFinite(parseFloat(rgbMatch[3]) / 255.0, 0.0, 1.0, fb[2])
            ];
        }
        var hexMatch = /^#([0-9a-fA-F]{6})$/.exec(s);
        if (hexMatch) {
            var hex = hexMatch[1];
            return [
                parseInt(hex.slice(0, 2), 16) / 255.0,
                parseInt(hex.slice(2, 4), 16) / 255.0,
                parseInt(hex.slice(4, 6), 16) / 255.0
            ];
        }
    }

    return fb;
}

/**
 * Return a freshly cloned and fully validated/sanitized configuration object.
 */
function getConfig(overrides) {
    var d = DEFAULT_CONFIG;
    var src = (overrides && typeof overrides === 'object') ? overrides : {};

    var pick = function (key) {
        return Object.prototype.hasOwnProperty.call(src, key) ? src[key] : d[key];
    };

    return {
        weatherEnabled: _toBool(pick('weatherEnabled'), d.weatherEnabled),
        weatherMode: _toWeatherMode(pick('weatherMode'), d.weatherMode),
        density: _clampFinite(pick('density'), 0.05, 3.0, d.density),
        speed: _clampFinite(pick('speed'), 0.05, 4.0, d.speed),
        flakeSize: _clampFinite(pick('flakeSize'), 0.4, 1.8, d.flakeSize),
        opacity: _clampFinite(pick('opacity'), 0.0, 1.0, d.opacity),
        colorTint: parseColorTint(pick('colorTint'), d.colorTint),
        windBase: _clampFinite(pick('windBase'), -3.0, 3.0, d.windBase),
        windGustStrength: _clampFinite(pick('windGustStrength'), 0.0, 3.0, d.windGustStrength),
        cursorInteraction: _clampFinite(pick('cursorInteraction'), 0.0, 2.0, d.cursorInteraction),
        accumulationEnabled: _toBool(pick('accumulationEnabled'), d.accumulationEnabled),
        accumulationMax: _clampFinite(pick('accumulationMax'), 0.0, 1.0, d.accumulationMax),
        accumulationBuildSeconds: _clampFinite(pick('accumulationBuildSeconds'), 1.0, 3600.0, d.accumulationBuildSeconds),
        rainStreakLength: _clampFinite(pick('rainStreakLength'), 0.4, 2.2, d.rainStreakLength),
        rainSplashesEnabled: _toBool(pick('rainSplashesEnabled'), d.rainSplashesEnabled),
        rainColorTint: parseColorTint(pick('rainColorTint'), d.rainColorTint),
        drizzleMistStrength: _clampFinite(pick('drizzleMistStrength'), 0.0, 1.0, d.drizzleMistStrength),
        fpsLimit: Math.round(_clampFinite(pick('fpsLimit'), 0, 360, d.fpsLimit)),
        enableAllMonitors: _toBool(pick('enableAllMonitors'), d.enableAllMonitors),
        pauseAllOnFullscreen: _toBool(pick('pauseAllOnFullscreen'), d.pauseAllOnFullscreen),
        pauseMonitorOnMaximized: _toBool(pick('pauseMonitorOnMaximized'), d.pauseMonitorOnMaximized),
        occlusionCoverageThreshold: _clampFinite(pick('occlusionCoverageThreshold'), 0.5, 1.0, d.occlusionCoverageThreshold),
        resumeDelayMs: Math.round(_clampFinite(pick('resumeDelayMs'), 0, 5000, d.resumeDelayMs)),
        debugLogging: _toBool(pick('debugLogging'), d.debugLogging)
    };
}
