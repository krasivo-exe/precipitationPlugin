#!/usr/bin/env cjs
'use strict';

/**
 * Direct JavaScript runtime unit tests for snowy@shor/config.js and snowy@shor/physics.js.
 * Works under Cinnamon's `cjs`, GNOME's `gjs`, or `node`.
 */

function assert(cond, msg) {
    if (!cond) {
        throw new Error('Assertion failed: ' + msg);
    }
}

var Config, Physics;

if (typeof imports !== 'undefined') {
    // Running under cjs / gjs
    var Gio = imports.gi.Gio;
    var cwd = Gio.File.new_for_path('.').get_path();
    imports.searchPath.unshift(cwd + '/snowy@shor');
    Config = imports.config;
    Physics = imports.physics;
} else if (typeof require !== 'undefined') {
    // Running under Node.js
    var fs = require('fs');
    var vm = require('vm');
    var path = require('path');
    var extDir = path.resolve(__dirname, '..', 'snowy@shor');
    var loadCjs = function (file) {
        var ctx = {};
        vm.createContext(ctx);
        vm.runInContext(fs.readFileSync(path.join(extDir, file), 'utf8'), ctx, { filename: file });
        return ctx;
    };
    Config = loadCjs('config.js');
    Physics = loadCjs('physics.js');
}

// 1. Config validation & NaN resistance
var cfg = Config.getConfig({
    density: NaN,
    speed: -5.0,
    opacity: 9.0,
    colorTint: 'rgb(242, 247, 255)',
    enableAllMonitors: 'not-a-bool'
});
assert(cfg.density === Config.DEFAULT_CONFIG.density, 'NaN density should fall back to default');
assert(cfg.speed === 0.05, 'negative speed should clamp to 0.05');
assert(cfg.opacity === 1.0, 'opacity > 1 should clamp to 1.0');
assert(Math.abs(cfg.colorTint[0] - 242 / 255) < 1e-4, 'CSS rgb() tint should parse');
assert(cfg.enableAllMonitors === true, 'non-boolean override should fall back to default');
assert(Config.DEFAULT_CONFIG.cursorInteraction === 0.0, 'cursorInteraction should default to 0.0 (disabled)');
assert(Config.DEFAULT_CONFIG.weatherMode === 'snow', 'weatherMode should default to snow');

var rainCfg = Config.getConfig({
    weatherMode: 'rain',
    rainStreakLength: 1.4,
    rainSplashesEnabled: true,
    rainColorTint: 'rgb(206, 226, 248)'
});
assert(rainCfg.weatherMode === 'rain', 'weatherMode rain should validate');
assert(Math.abs(rainCfg.rainStreakLength - 1.4) < 1e-6, 'rainStreakLength should validate');
assert(Math.abs(rainCfg.rainColorTint[2] - 248 / 255) < 1e-4, 'rainColorTint CSS should parse');
var drizzleCfg = Config.getConfig({
    weatherMode: 'drizzle',
    drizzleMistStrength: 0.8
});
assert(drizzleCfg.weatherMode === 'drizzle', 'weatherMode drizzle should validate');
assert(Math.abs(drizzleCfg.drizzleMistStrength - 0.8) < 1e-6, 'drizzleMistStrength should validate');
var badMode = Config.getConfig({ weatherMode: 'tornado' });
assert(badMode.weatherMode === 'snow', 'invalid weatherMode should fall back to snow');

var hexTint = Config.parseColorTint('#88c0d0');
assert(Math.abs(hexTint[0] - 0x88 / 255) < 1e-4, 'Hex color tint should parse');

// 2. Simulation NaN guard, phase wrap, growing snowbank curve, cursor reset & prune
var sim = new Physics.SnowSimulation(Config.getConfig());
sim.step(NaN);
assert(Number.isFinite(sim.time) && Number.isFinite(sim.windOffset), 'step(NaN) must not poison state');
assert(sim.accumulation === 0.0, 'accumulation should start at 0');
for (var i = 0; i < 600; i++) {
    sim.step(1.0 / 60.0);
}
var accum10s = sim.accumulation;
assert(accum10s > 0.01 && accum10s < 0.2, 'snowbank should begin dusting cleanly after 10s');
for (var j = 0; j < 6000; j++) {
    sim.step(0.1);
}
assert(sim.accumulation > 0.99, 'snowbank should grow to full accumulationMax over build period');
assert(sim.time >= 0 && sim.time < Physics.PERIOD_SECONDS, 'sim.time must stay in [0, 1024)');
assert(sim.windOffset >= 0 && sim.windOffset < Physics.PERIOD_SECONDS, 'windOffset must stay in [0, 1024)');

var mon0 = { x: 0, y: 0, width: 2560, height: 1440 };
sim.updateCursor(0, 1280, 720, mon0, 1.0 / 180.0);
sim.updateCursor(0, 1400, 700, mon0, 1.0 / 180.0);
assert(Math.abs(sim._cursors[0].vx) > 0.01, 'cursor movement should generate velocity');
sim.resetCursor(0);
assert(sim._cursors[0].vx === 0 && !sim._cursors[0].active, 'resetCursor must clear velocity');
sim.updateCursor(1, 3000, 500, { x: 2560, y: 0, width: 1920, height: 1080 }, 1.0 / 60.0);
sim.pruneCursors([0]);
assert(sim._cursors[1] === undefined, 'pruneCursors must remove disconnected monitors');

// 3. Occlusion: authoritative inFullscreen + multi-window side-by-side union coverage
var mon0Desc = { index: 0, x: 0, y: 0, width: 2560, height: 1440, workArea: { x: 0, y: 0, width: 2560, height: 1400 }, inFullscreen: false };
var mon1Desc = { index: 1, x: 2560, y: 0, width: 1920, height: 1080, workArea: { x: 2560, y: 0, width: 1920, height: 1080 }, inFullscreen: false };

var occ = Physics.computeMonitorOcclusion(
    [Object.assign({}, mon0Desc, { inFullscreen: true }), mon1Desc],
    [],
    Config.getConfig()
);
assert(occ.anyFullscreen === true && occ.anyActive === false, 'authoritative inFullscreen must pause all monitors');

// Two side-by-side tiled windows covering 100% of monitor 0 -> monitor 0 paused, monitor 1 active
var occTiled = Physics.computeMonitorOcclusion(
    [mon0Desc, mon1Desc],
    [
        { monitorIndex: 0, isFullscreen: false, isMaximizedBoth: false, isVisible: true, isDesktopOrDock: false, rect: { x: 0, y: 0, width: 1280, height: 1400 } },
        { monitorIndex: 0, isFullscreen: false, isMaximizedBoth: false, isVisible: true, isDesktopOrDock: false, rect: { x: 1280, y: 0, width: 1280, height: 1400 } }
    ],
    Config.getConfig()
);
assert(occTiled.pausedByMonitor[0] === true && occTiled.pausedByMonitor[1] === false, 'two full side-by-side windows should pause monitor 0');

// Two side-by-side windows with visible wallpaper around them (~75% coverage) -> stays active
var occGapped = Physics.computeMonitorOcclusion(
    [mon0Desc, mon1Desc],
    [
        { monitorIndex: 0, isFullscreen: false, isMaximizedBoth: false, isVisible: true, isDesktopOrDock: false, rect: { x: 100, y: 80, width: 1100, height: 1200 } },
        { monitorIndex: 0, isFullscreen: false, isMaximizedBoth: false, isVisible: true, isDesktopOrDock: false, rect: { x: 1360, y: 80, width: 1100, height: 1200 } }
    ],
    Config.getConfig()
);
assert(occGapped.pausedByMonitor[0] === false && occGapped.pausedByMonitor[1] === false, 'side-by-side windows with wallpaper margins should keep snowing around them');

// Two heavily overlapping windows (60% each, union = 75%) must NOT falsely sum to 120%
var occOverlap = Physics.computeMonitorOcclusion(
    [mon0Desc],
    [
        { monitorIndex: 0, isFullscreen: false, isMaximizedBoth: false, isVisible: true, isDesktopOrDock: false, rect: { x: 0, y: 0, width: 1536, height: 1400 } },
        { monitorIndex: 0, isFullscreen: false, isMaximizedBoth: false, isVisible: true, isDesktopOrDock: false, rect: { x: 384, y: 0, width: 1536, height: 1400 } }
    ],
    Config.getConfig()
);
assert(occOverlap.pausedByMonitor[0] === false, 'overlapping windows covering 75% union must not falsely trigger 95% pause');

// 4. FPS cap frame pacing
assert(Physics.shouldRenderFrame(16667, 0, 60) === true, 'first frame always renders');
assert(Physics.shouldRenderFrame(22222, 16667, 60) === false, '5.5ms later should skip under 60fps cap');
assert(Physics.shouldRenderFrame(33333, 16667, 60) === true, '16.6ms later should render under 60fps cap');

if (typeof print === 'function') {
    print('[PASS] Direct JS runtime unit tests (config.js + physics.js): all assertions passed');
} else {
    console.log('[PASS] Direct JS runtime unit tests (config.js + physics.js): all assertions passed');
}
