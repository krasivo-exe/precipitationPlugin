/* exported init, enable, disable */
'use strict';

const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const Main = imports.ui.main;
const Extension = imports.ui.extension;
const Settings = imports.ui.settings;

const UUID = 'snowy@shor';
const HOTKEY_TOGGLE_ID = UUID + '-toggle-weather';
const HOTKEY_CYCLE_ID = UUID + '-cycle-weather';
const MAX_CONSECUTIVE_FRAME_ERRORS = 5;

let _controller = null;
let _metadata = null;

/**
 * Load sibling extension modules cleanly without polluting Cinnamon's global
 * imports.searchPath. Supports Cinnamon 6.8+ (Extension.getCurrentExtension),
 * Cinnamon 6.2-6.6 (imports.extensions[UUID]), and a scoped try/finally fallback.
 */
function _loadLocalModules() {
    let modRoot = null;

    try {
        if (Extension && typeof Extension.getCurrentExtension === 'function') {
            let ext = Extension.getCurrentExtension();
            if (ext && ext.imports && ext.imports.config) {
                modRoot = ext.imports;
            }
        }
    } catch (e) {
        // Ignore and try Cinnamon 6.2-6.6 path
    }

    if (!modRoot) {
        try {
            if (imports.extensions && imports.extensions[UUID] && imports.extensions[UUID].config) {
                modRoot = imports.extensions[UUID];
            }
        } catch (e) {
            // Fall through to scoped fallback
        }
    }

    if (modRoot && modRoot.config && modRoot.physics && modRoot.shader) {
        return {
            Config: modRoot.config,
            Physics: modRoot.physics,
            Shader: modRoot.shader
        };
    }

    if (_metadata && typeof _metadata.path === 'string' && _metadata.path.length > 0) {
        let added = false;
        if (imports.searchPath.indexOf(_metadata.path) === -1) {
            imports.searchPath.push(_metadata.path);
            added = true;
        }
        try {
            return {
                Config: imports.config,
                Physics: imports.physics,
                Shader: imports.shader
            };
        } finally {
            if (added) {
                let idx = imports.searchPath.indexOf(_metadata.path);
                if (idx !== -1) {
                    imports.searchPath.splice(idx, 1);
                }
            }
        }
    }

    throw new Error('[snowy@shor] Unable to locate extension modules.');
}

function _isIgnoredWindowType(wType) {
    return (
        wType === Meta.WindowType.DESKTOP ||
        wType === Meta.WindowType.DOCK ||
        wType === Meta.WindowType.NOTIFICATION ||
        wType === Meta.WindowType.TOOLTIP ||
        wType === Meta.WindowType.SPLASHSCREEN ||
        wType === Meta.WindowType.DROPDOWN_MENU ||
        wType === Meta.WindowType.POPUP_MENU ||
        wType === Meta.WindowType.COMBO ||
        wType === Meta.WindowType.DND
    );
}

function _hasValidKeybinding(kb) {
    return (typeof kb === 'string' && kb.replace(/:/g, '').trim().length > 0);
}

class SnowyController {
    constructor(modules) {
        this._Config = modules.Config;
        this._Physics = modules.Physics;
        this._Shader = modules.Shader;

        this._settings = null;
        this._s = {}; // Bound settings values populated by ExtensionSettings

        this._config = this._Config.getConfig();
        this._sim = new this._Physics.SnowSimulation(this._config);

        this._bgActor = null;
        this._container = null;
        this._overlays = [];
        this._timeline = null;
        this._timelineSigId = 0;

        this._signals = [];
        this._windowSignals = new Map();
        this._screensaverSubId = 0;
        this._screensaverOwnerSubId = 0;

        this._recheckBound = () => this._scheduleOcclusionCheck();

        this._lastSimTickUs = 0;
        this._lastFrameUs = 0;
        this._lastPointerTickUs = 0;
        this._pointerX = -10000;
        this._pointerY = -10000;

        this._occlusionIdleId = 0;
        this._restackIdleId = 0;
        this._resumeTimeoutId = 0;
        this._monitorsRebuildTimeoutId = 0;
        this._isEnabled = false;
        this._allPaused = false;
        this._screenLocked = false;
        this._consecutiveFrameErrors = 0;
    }

    _log(msg) {
        if (this._config.debugLogging) {
            global.log('[snowy@shor] ' + msg);
        }
    }

    _initSettings() {
        try {
            this._settings = new Settings.ExtensionSettings(this._s, UUID);
            let onChanged = () => this._onSettingsChanged();
            let onHotkeysChanged = () => this._registerHotkeys();

            let bindings = [
                ['weather-enabled', 'weatherEnabled', onChanged],
                ['weather-mode', 'weatherMode', onChanged],
                ['density', 'density', onChanged],
                ['speed', 'speed', onChanged],
                ['opacity', 'opacity', onChanged],
                ['wind-base', 'windBase', onChanged],
                ['wind-gust-strength', 'windGustStrength', onChanged],
                ['flake-size', 'flakeSize', onChanged],
                ['snow-color-tint', 'snowColorTint', onChanged],
                ['cursor-interaction', 'cursorInteraction', onChanged],
                ['accumulation-enabled', 'accumulationEnabled', onChanged],
                ['accumulation-max', 'accumulationMax', onChanged],
                ['accumulation-build-minutes', 'accumulationBuildMinutes', onChanged],
                ['rain-streak-length', 'rainStreakLength', onChanged],
                ['rain-splashes-enabled', 'rainSplashesEnabled', onChanged],
                ['rain-color-tint', 'rainColorTint', onChanged],
                ['drizzle-mist-strength', 'drizzleMistStrength', onChanged],
                ['enable-all-monitors', 'enableAllMonitors', onChanged],
                ['fps-limit', 'fpsLimit', onChanged],
                ['pause-all-on-fullscreen', 'pauseAllOnFullscreen', onChanged],
                ['pause-monitor-on-maximized', 'pauseMonitorOnMaximized', onChanged],
                ['occlusion-coverage-threshold', 'occlusionCoverageThreshold', onChanged],
                ['resume-delay-ms', 'resumeDelayMs', onChanged],
                ['debug-logging', 'debugLogging', onChanged],
                ['toggle-hotkey', 'toggleHotkey', onHotkeysChanged],
                ['cycle-hotkey', 'cycleHotkey', onHotkeysChanged]
            ];

            for (let i = 0; i < bindings.length; i++) {
                this._settings.bind(bindings[i][0], bindings[i][1], bindings[i][2]);
            }

            this._config = this._buildConfigFromSettings();
            this._sim.updateConfig(this._config);
        } catch (e) {
            global.logError('[snowy@shor] ExtensionSettings init failed (using defaults): ' + e);
            this._settings = null;
        }
    }

    _buildConfigFromSettings() {
        let s = this._s;
        let buildSec = (typeof s.accumulationBuildMinutes === 'number' && Number.isFinite(s.accumulationBuildMinutes))
            ? s.accumulationBuildMinutes * 60.0
            : this._Config.DEFAULT_CONFIG.accumulationBuildSeconds;

        return this._Config.getConfig({
            weatherEnabled: s.weatherEnabled,
            weatherMode: s.weatherMode,
            density: s.density,
            speed: s.speed,
            opacity: s.opacity,
            windBase: s.windBase,
            windGustStrength: s.windGustStrength,
            flakeSize: s.flakeSize,
            colorTint: s.snowColorTint,
            cursorInteraction: s.cursorInteraction,
            accumulationEnabled: s.accumulationEnabled,
            accumulationMax: s.accumulationMax,
            accumulationBuildSeconds: buildSec,
            rainStreakLength: s.rainStreakLength,
            rainSplashesEnabled: s.rainSplashesEnabled,
            rainColorTint: s.rainColorTint,
            drizzleMistStrength: s.drizzleMistStrength,
            enableAllMonitors: s.enableAllMonitors,
            fpsLimit: s.fpsLimit,
            pauseAllOnFullscreen: s.pauseAllOnFullscreen,
            pauseMonitorOnMaximized: s.pauseMonitorOnMaximized,
            occlusionCoverageThreshold: s.occlusionCoverageThreshold,
            resumeDelayMs: s.resumeDelayMs,
            debugLogging: s.debugLogging
        });
    }

    _onSettingsChanged() {
        let prevAllMonitors = this._config.enableAllMonitors;
        let prevEnabled = this._config.weatherEnabled;
        this._config = this._buildConfigFromSettings();
        this._sim.updateConfig(this._config);

        if (!this._isEnabled) {
            return;
        }

        if (prevAllMonitors !== this._config.enableAllMonitors) {
            if (this._monitorsRebuildTimeoutId) {
                GLib.source_remove(this._monitorsRebuildTimeoutId);
                this._monitorsRebuildTimeoutId = 0;
            }
            this._rebuildMonitorOverlays();
            this._scheduleRestack();
        } else {
            this._pushStaticUniformsAll();
        }

        if (!this._config.weatherEnabled) {
            this._pauseAllImmediate();
            return;
        }

        // If user just switched weather back ON, resume immediately without waiting for resumeDelayMs
        if (!prevEnabled && this._config.weatherEnabled && !this._screenLocked) {
            this._allPaused = false;
            this._lastSimTickUs = GLib.get_monotonic_time();
        }

        this._scheduleOcclusionCheck();
    }

    _registerHotkeys() {
        this._unregisterHotkeys();
        if (!this._isEnabled || !Main.keybindingManager) {
            return;
        }
        try {
            if (_hasValidKeybinding(this._s.toggleHotkey)) {
                Main.keybindingManager.addHotKey(
                    HOTKEY_TOGGLE_ID,
                    this._s.toggleHotkey,
                    () => this._onToggleHotkey()
                );
            }
            if (_hasValidKeybinding(this._s.cycleHotkey)) {
                Main.keybindingManager.addHotKey(
                    HOTKEY_CYCLE_ID,
                    this._s.cycleHotkey,
                    () => this._onCycleHotkey()
                );
            }
        } catch (e) {
            global.logError('[snowy@shor] Hotkey registration error: ' + e);
        }
    }

    _unregisterHotkeys() {
        if (!Main.keybindingManager) {
            return;
        }
        try { Main.keybindingManager.removeHotKey(HOTKEY_TOGGLE_ID); } catch (e) { /* ignore */ }
        try { Main.keybindingManager.removeHotKey(HOTKEY_CYCLE_ID); } catch (e) { /* ignore */ }
    }

    _onToggleHotkey() {
        let next = !this._config.weatherEnabled;
        this._s.weatherEnabled = next;
        if (this._settings) {
            this._settings.setValue('weather-enabled', next);
        }
        // Cinnamon's ExtensionSettings.setValue() updates the UI/file but skips local bind callbacks
        this._onSettingsChanged();
        this._log('Toggle hotkey -> weatherEnabled=' + next);
    }

    _onCycleHotkey() {
        // Cycle: Snow -> Rain -> Drizzle -> Off -> Snow
        let nextEnabled = true;
        let nextMode = this._config.weatherMode;

        if (!this._config.weatherEnabled) {
            nextEnabled = true;
            nextMode = 'snow';
        } else if (this._config.weatherMode === 'snow') {
            nextEnabled = true;
            nextMode = 'rain';
        } else if (this._config.weatherMode === 'rain') {
            nextEnabled = true;
            nextMode = 'drizzle';
        } else {
            nextEnabled = false;
        }

        this._s.weatherMode = nextMode;
        this._s.weatherEnabled = nextEnabled;
        if (this._settings) {
            this._settings.setValue('weather-mode', nextMode);
            this._settings.setValue('weather-enabled', nextEnabled);
        }
        this._onSettingsChanged();
        this._log('Cycle hotkey -> enabled=' + nextEnabled + ', mode=' + nextMode);
    }

    enable() {
        if (this._isEnabled) {
            return;
        }

        let bgActor = global.background_actor || Main.layoutManager._backgroundGroup;
        if (!bgActor) {
            global.logError('[snowy@shor] Could not find Cinnamon background actor.');
            return;
        }

        let bgParent = (typeof bgActor.get_parent === 'function') ? bgActor.get_parent() : null;
        if (!bgParent) {
            global.logError('[snowy@shor] Cinnamon background actor has no parent container.');
            return;
        }

        this._initSettings();

        this._bgActor = bgActor;
        this._container = new Clutter.Actor({
            name: 'snowy-wallpaper-container',
            reactive: false
        });

        try {
            if (typeof bgParent.insert_child_above === 'function') {
                bgParent.insert_child_above(this._container, bgActor);
            } else {
                bgParent.add_child(this._container);
                if (typeof bgParent.set_child_above_sibling === 'function') {
                    bgParent.set_child_above_sibling(this._container, bgActor);
                }
            }
        } catch (e) {
            global.logError('[snowy@shor] Failed to attach overlay container: ' + e);
            try { this._container.destroy(); } catch (_err) { /* ignore */ }
            this._container = null;
            this._bgActor = null;
            if (this._settings) {
                try { this._settings.finalize(); } catch (_e) { /* ignore */ }
                this._settings = null;
            }
            return;
        }

        this._isEnabled = true;
        this._allPaused = !this._config.weatherEnabled;
        this._screenLocked = false;
        this._consecutiveFrameErrors = 0;
        this._lastSimTickUs = GLib.get_monotonic_time();

        this._rebuildMonitorOverlays();
        this._setupTimeline();
        this._connectSignals();
        this._subscribeScreensaver();
        this._registerHotkeys();
        this._restackContainer();
        this._scheduleOcclusionCheck();

        global.log(
            '[snowy@shor] Enabled (' + this._config.weatherMode + ') on ' +
            this._overlays.length + ' monitor(s).'
        );
    }

    disable() {
        if (!this._isEnabled) {
            return;
        }
        this._isEnabled = false;

        this._cancelTimers();
        this._destroyTimeline();
        this._unregisterHotkeys();
        this._unsubscribeScreensaver();
        this._disconnectSignals();
        this._destroyOverlays();

        if (this._settings) {
            try { this._settings.finalize(); } catch (e) { /* ignore */ }
            this._settings = null;
        }

        if (this._container) {
            try {
                let p = this._container.get_parent();
                if (p) {
                    p.remove_child(this._container);
                }
            } catch (e) {
                global.logError('[snowy@shor] Container detach error: ' + e);
            }
            try {
                this._container.destroy();
            } catch (e) {
                global.logError('[snowy@shor] Container destroy error: ' + e);
            }
            this._container = null;
        }
        this._bgActor = null;

        global.log('[snowy@shor] Disabled.');
    }

    _restackContainer() {
        if (!this._isEnabled || !this._container) {
            return;
        }
        try {
            let bgActor = global.background_actor || this._bgActor || Main.layoutManager._backgroundGroup;
            let parent = this._container.get_parent();
            if (!parent || !bgActor) {
                return;
            }
            if (bgActor.get_parent() === parent && typeof parent.set_child_above_sibling === 'function') {
                // No-op if already pinned immediately above bgActor (avoids Clutter relayout & FBO invalidation)
                if (typeof this._container.get_previous_sibling === 'function' &&
                    this._container.get_previous_sibling() === bgActor) {
                    return;
                }
                parent.set_child_above_sibling(this._container, bgActor);
            } else if (typeof parent.set_child_below_sibling === 'function') {
                if (typeof parent.get_first_child === 'function' &&
                    parent.get_first_child() === this._container) {
                    return;
                }
                parent.set_child_below_sibling(this._container, null);
            }
        } catch (e) {
            this._log('Restack container skipped: ' + e);
        }
    }

    _scheduleRestack() {
        if (!this._isEnabled || this._restackIdleId) {
            return;
        }
        this._restackIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._restackIdleId = 0;
            this._restackContainer();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleMonitorRebuild() {
        if (!this._isEnabled) {
            return;
        }
        // Immediately pause rendering while XRandR/KVM DisplayPort topology settles
        if (this._timeline) {
            try { this._timeline.pause(); } catch (e) { /* ignore */ }
        }
        for (let i = 0; i < this._overlays.length; i++) {
            this._pauseOverlay(this._overlays[i]);
        }
        if (this._monitorsRebuildTimeoutId) {
            GLib.source_remove(this._monitorsRebuildTimeoutId);
            this._monitorsRebuildTimeoutId = 0;
        }
        this._monitorsRebuildTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._monitorsRebuildTimeoutId = 0;
            if (!this._isEnabled) {
                return GLib.SOURCE_REMOVE;
            }
            this._rebuildMonitorOverlays();
            this._restackContainer();
            this._scheduleOcclusionCheck();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelTimers() {
        if (this._occlusionIdleId) {
            GLib.source_remove(this._occlusionIdleId);
            this._occlusionIdleId = 0;
        }
        if (this._restackIdleId) {
            GLib.source_remove(this._restackIdleId);
            this._restackIdleId = 0;
        }
        if (this._resumeTimeoutId) {
            GLib.source_remove(this._resumeTimeoutId);
            this._resumeTimeoutId = 0;
        }
        if (this._monitorsRebuildTimeoutId) {
            GLib.source_remove(this._monitorsRebuildTimeoutId);
            this._monitorsRebuildTimeoutId = 0;
        }
    }

    _setupTimeline() {
        this._destroyTimeline();

        // Single synchronized timeline bound to global.stage so all active monitors
        // update atomically in the same X11 compositor frame (no out-of-phase partial swaps).
        let timeline = null;
        try {
            timeline = new Clutter.Timeline({
                duration: 60000,
                repeat_count: -1,
                actor: global.stage
            });
        } catch (e) {
            timeline = new Clutter.Timeline({
                duration: 60000,
                repeat_count: -1
            });
        }

        this._timeline = timeline;
        this._lastFrameUs = 0;
        this._timelineSigId = timeline.connect('new-frame', () => {
            this._onFrame();
        });

        if (!this._allPaused && !this._screenLocked && this._config.weatherEnabled) {
            timeline.start();
        }
    }

    _destroyTimeline() {
        if (!this._timeline) {
            return;
        }
        try {
            if (this._timelineSigId) {
                this._timeline.disconnect(this._timelineSigId);
                this._timelineSigId = 0;
            }
        } catch (e) { /* ignore */ }
        try {
            this._timeline.stop();
        } catch (e) { /* ignore */ }
        this._timeline = null;
    }

    _destroyOverlays() {
        for (let i = 0; i < this._overlays.length; i++) {
            let ov = this._overlays[i];

            if (ov.effect) {
                try { ov.effect.enabled = false; } catch (e) { /* ignore */ }
            }
            if (ov.actor && ov.effect) {
                try { ov.actor.remove_effect(ov.effect); } catch (e) {
                    global.logError('[snowy@shor] remove_effect error: ' + e);
                }
            }
            ov.effect = null;
            if (ov.actor) {
                try {
                    let parent = ov.actor.get_parent();
                    if (parent) {
                        parent.remove_child(ov.actor);
                    }
                } catch (e) {
                    global.logError('[snowy@shor] remove_child error: ' + e);
                }
                try {
                    ov.actor.destroy();
                } catch (e) {
                    global.logError('[snowy@shor] actor.destroy error: ' + e);
                }
                ov.actor = null;
            }
        }
        this._overlays = [];
    }

    _getMonitorCount() {
        try {
            if (global.display && typeof global.display.get_n_monitors === 'function') {
                return global.display.get_n_monitors();
            }
            if (global.screen && typeof global.screen.get_n_monitors === 'function') {
                return global.screen.get_n_monitors();
            }
        } catch (e) {
            // Fall back to layoutManager
        }
        return (Main.layoutManager && Main.layoutManager.monitors)
            ? Main.layoutManager.monitors.length
            : 0;
    }

    _getWorkAreaSafe(monitorIndex, monitor) {
        try {
            let nMon = this._getMonitorCount();
            if (monitorIndex >= 0 && monitorIndex < nMon &&
                Main.layoutManager && typeof Main.layoutManager.getWorkAreaForMonitor === 'function') {
                let wa = Main.layoutManager.getWorkAreaForMonitor(monitorIndex);
                if (wa && wa.width > 0 && wa.height > 0) {
                    return { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
                }
            }
        } catch (e) {
            // Fall back to full monitor geometry
        }
        return { x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height };
    }

    _pushStaticUniforms(ov) {
        let cfg = this._config;
        let modeNum = 0.0;
        if (cfg.weatherMode === 'rain') {
            modeNum = 1.0;
        } else if (cfg.weatherMode === 'drizzle') {
            modeNum = 2.0;
        }
        let activeTint = (modeNum > 0.5) ? cfg.rainColorTint : cfg.colorTint;
        ov.effect.setStaticUniforms(
            ov.monitor.width,
            ov.monitor.height,
            cfg.density,
            cfg.flakeSize,
            cfg.opacity,
            cfg.cursorInteraction,
            activeTint,
            modeNum,
            cfg.rainStreakLength,
            cfg.rainSplashesEnabled ? 1.0 : 0.0,
            cfg.drizzleMistStrength
        );
    }

    _pushStaticUniformsAll() {
        for (let i = 0; i < this._overlays.length; i++) {
            this._pushStaticUniforms(this._overlays[i]);
        }
    }

    _rebuildMonitorOverlays() {
        // Always pause timeline before tearing down actors/effects to avoid painting mid-rebuild
        if (this._timeline) {
            try { this._timeline.pause(); } catch (e) { /* ignore */ }
        }
        this._destroyOverlays();
        if (!this._container) {
            return;
        }

        let monitors = Main.layoutManager.monitors || [];
        let rawPrimary = Main.layoutManager.primaryIndex;
        let primaryIdx = (typeof rawPrimary === 'number' && rawPrimary >= 0 && rawPrimary < monitors.length)
            ? rawPrimary
            : 0;
        let activeIndices = [];
        let startHidden = this._allPaused || this._screenLocked || !this._config.weatherEnabled;

        for (let i = 0; i < monitors.length; i++) {
            if (!this._config.enableAllMonitors && i !== primaryIdx) {
                continue;
            }
            let mon = monitors[i];
            if (!mon || mon.width <= 0 || mon.height <= 0) {
                continue;
            }

            let wa = this._getWorkAreaSafe(i, mon);
            let groundY = Math.max(0.5, Math.min(1.0, ((wa.y + wa.height) - mon.y) / mon.height));

            let actor = new Clutter.Actor({
                x: mon.x,
                y: mon.y,
                width: mon.width,
                height: mon.height,
                reactive: false,
                visible: !startHidden,
                background_color: new Clutter.Color({ red: 0, green: 0, blue: 0, alpha: 1 })
            });

            let effect = null;
            try {
                effect = this._Shader.createSnowEffect();
            } catch (e) {
                global.logError('[snowy@shor] Failed to create GLSL effect: ' + e);
                actor.destroy();
                continue;
            }

            actor.add_effect_with_name('snowy-shader', effect);
            this._container.add_child(actor);

            let ov = {
                monitorIndex: i,
                monitor: { x: mon.x, y: mon.y, width: mon.width, height: mon.height },
                workArea: wa,
                groundY: groundY,
                actor: actor,
                effect: effect,
                paused: startHidden
            };

            this._pushStaticUniforms(ov);
            this._overlays.push(ov);
            activeIndices.push(i);
        }

        this._sim.pruneCursors(activeIndices);

        // Pause timeline cleanly if all DisplayPort monitors briefly disconnect during sleep
        if (this._overlays.length === 0 && this._timeline) {
            try { this._timeline.pause(); } catch (e) { /* ignore */ }
        }
    }

    _onFrame() {
        if (!this._isEnabled || !this._config.weatherEnabled || this._allPaused || this._screenLocked ||
            this._monitorsRebuildTimeoutId || this._overlays.length === 0) {
            return;
        }

        let nowUs = GLib.get_monotonic_time();
        if (!this._Physics.shouldRenderFrame(nowUs, this._lastFrameUs, this._config.fpsLimit)) {
            return;
        }

        let prevFrameUs = this._lastFrameUs;
        this._lastFrameUs = nowUs;

        try {
            let dt = (this._lastSimTickUs > 0) ? ((nowUs - this._lastSimTickUs) / 1000000.0) : (1.0 / 60.0);
            this._lastSimTickUs = nowUs;
            this._sim.step(dt);

            let wantCursor = (this._config.weatherMode === 'snow' && this._config.cursorInteraction > 0.001);
            if (wantCursor) {
                try {
                    let ptr = global.get_pointer();
                    this._pointerX = ptr[0];
                    this._pointerY = ptr[1];
                } catch (e) {
                    this._pointerX = -10000;
                    this._pointerY = -10000;
                }
            }

            let monDt = (prevFrameUs > 0) ? ((nowUs - prevFrameUs) / 1000000.0) : (1.0 / 60.0);

            for (let i = 0; i < this._overlays.length; i++) {
                let ov = this._overlays[i];
                if (ov.paused || !ov.actor || !ov.actor.visible) {
                    continue;
                }
                if (!ov.effect || ov.effect.isFailed()) {
                    this._pauseOverlay(ov);
                    continue;
                }

                let mx = -10.0;
                let my = -10.0;
                let mvx = 0.0;
                let mvy = 0.0;
                if (wantCursor) {
                    let cState = this._sim.updateCursor(
                        ov.monitorIndex,
                        this._pointerX,
                        this._pointerY,
                        ov.monitor,
                        monDt
                    );
                    mx = cState.smoothX;
                    my = cState.smoothY;
                    mvx = cState.vx;
                    mvy = cState.vy;
                }

                ov.effect.updateDynamicUniforms(
                    this._sim.time,
                    this._sim.windOffset,
                    this._sim.windTilt,
                    mx,
                    my,
                    mvx,
                    mvy,
                    this._sim.accumulation,
                    ov.groundY
                );
            }

            this._consecutiveFrameErrors = 0;
        } catch (e) {
            this._consecutiveFrameErrors++;
            if (this._consecutiveFrameErrors === 1 || this._consecutiveFrameErrors >= MAX_CONSECUTIVE_FRAME_ERRORS) {
                global.logError('[snowy@shor] Frame render error: ' + e);
            }
            if (this._consecutiveFrameErrors >= MAX_CONSECUTIVE_FRAME_ERRORS) {
                global.logError('[snowy@shor] Too many consecutive frame errors; pausing weather to protect compositor.');
                this._pauseAllImmediate();
            }
        }
    }

    _pauseOverlay(ov) {
        if (!ov.paused) {
            ov.paused = true;
            this._sim.resetCursor(ov.monitorIndex);
        }
        if (ov.actor && ov.actor.visible) {
            ov.actor.visible = false;
        }
    }

    _resumeOverlay(ov) {
        ov.paused = false;
        if (ov.actor && !ov.actor.visible) {
            ov.actor.visible = true;
        }
    }

    _pauseAllImmediate() {
        if (this._resumeTimeoutId) {
            GLib.source_remove(this._resumeTimeoutId);
            this._resumeTimeoutId = 0;
        }
        this._allPaused = true;
        if (this._timeline) {
            try { this._timeline.pause(); } catch (e) { /* ignore */ }
        }
        for (let i = 0; i < this._overlays.length; i++) {
            this._pauseOverlay(this._overlays[i]);
        }
    }

    _connect(obj, signal, callback) {
        if (!obj || typeof obj.connect !== 'function') {
            return false;
        }
        try {
            let id = obj.connect(signal, callback);
            this._signals.push({ obj: obj, id: id });
            return true;
        } catch (e) {
            this._log('Skipped unavailable signal "' + signal + '": ' + e);
            return false;
        }
    }

    _trackWindow(metaWin) {
        if (!metaWin || this._windowSignals.has(metaWin)) {
            return;
        }
        try {
            if (typeof metaWin.is_override_redirect === 'function' && metaWin.is_override_redirect()) {
                return;
            }
            if (_isIgnoredWindowType(metaWin.get_window_type())) {
                return;
            }
        } catch (e) {
            return;
        }

        let unmanagedId = 0;
        try {
            unmanagedId = metaWin.connect('unmanaged', () => {
                this._untrackWindow(metaWin);
                this._scheduleOcclusionCheck();
            });
        } catch (e) {
            return;
        }

        let ids = [unmanagedId];
        let watchSignals = [
            'notify::minimized',
            'notify::maximized-horizontally',
            'notify::maximized-vertically',
            'notify::fullscreen',
            'size-changed',
            'position-changed',
            'workspace-changed'
        ];
        for (let i = 0; i < watchSignals.length; i++) {
            try {
                let id = metaWin.connect(watchSignals[i], this._recheckBound);
                ids.push(id);
            } catch (e) {
                // Ignore signals absent on this Muffin build
            }
        }
        this._windowSignals.set(metaWin, ids);
    }

    _untrackWindow(metaWin) {
        if (!metaWin) {
            return;
        }
        let ids = this._windowSignals.get(metaWin);
        if (!ids) {
            return;
        }
        this._windowSignals.delete(metaWin);
        for (let i = 0; i < ids.length; i++) {
            try {
                metaWin.disconnect(ids[i]);
            } catch (e) {
                // Already finalized
            }
        }
    }

    _queryScreensaverActive() {
        try {
            Gio.DBus.session.call(
                'org.cinnamon.ScreenSaver',
                '/org/cinnamon/ScreenSaver',
                'org.cinnamon.ScreenSaver',
                'GetActive',
                null,
                GLib.VariantType.new('(b)'),
                Gio.DBusCallFlags.NONE,
                1000,
                null,
                (conn, res) => {
                    if (!this._isEnabled) {
                        return;
                    }
                    try {
                        let reply = conn.call_finish(res);
                        let [active] = reply.deep_unpack();
                        this._onScreensaverChanged(!!active);
                    } catch (e) {
                        // Screensaver service may not be running in some setups
                    }
                }
            );
        } catch (e) {
            this._log('ScreenSaver GetActive call unavailable: ' + e);
        }
    }

    _subscribeScreensaver() {
        try {
            this._screensaverSubId = Gio.DBus.session.signal_subscribe(
                'org.cinnamon.ScreenSaver',
                'org.cinnamon.ScreenSaver',
                'ActiveChanged',
                '/org/cinnamon/ScreenSaver',
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    try {
                        let [active] = params.deep_unpack();
                        this._onScreensaverChanged(!!active);
                    } catch (e) {
                        this._log('ScreenSaver ActiveChanged unpack error: ' + e);
                    }
                }
            );

            this._screensaverOwnerSubId = Gio.DBus.session.signal_subscribe(
                'org.freedesktop.DBus',
                'org.freedesktop.DBus',
                'NameOwnerChanged',
                '/org/freedesktop/DBus',
                'org.cinnamon.ScreenSaver',
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    if (!this._isEnabled) {
                        return;
                    }
                    try {
                        let [_name, _oldOwner, newOwner] = params.deep_unpack();
                        if (!newOwner) {
                            if (this._screenLocked) {
                                this._log('ScreenSaver D-Bus owner disappeared; clearing lock state.');
                                this._onScreensaverChanged(false);
                            }
                        } else {
                            this._queryScreensaverActive();
                        }
                    } catch (e) {
                        this._log('ScreenSaver NameOwnerChanged unpack error: ' + e);
                    }
                }
            );

            this._queryScreensaverActive();
        } catch (e) {
            this._log('ScreenSaver D-Bus subscription unavailable: ' + e);
        }
    }

    _unsubscribeScreensaver() {
        if (this._screensaverSubId) {
            try {
                Gio.DBus.session.signal_unsubscribe(this._screensaverSubId);
            } catch (e) { /* ignore */ }
            this._screensaverSubId = 0;
        }
        if (this._screensaverOwnerSubId) {
            try {
                Gio.DBus.session.signal_unsubscribe(this._screensaverOwnerSubId);
            } catch (e) { /* ignore */ }
            this._screensaverOwnerSubId = 0;
        }
    }

    _onScreensaverChanged(locked) {
        if (!this._isEnabled || this._screenLocked === locked) {
            return;
        }
        this._screenLocked = locked;
        if (locked) {
            this._log('Screen locked — pausing all weather.');
            this._pauseAllImmediate();
        } else {
            this._log('Screen unlocked — evaluating monitors.');
            this._scheduleOcclusionCheck();
        }
    }

    _connectSignals() {
        // Always defer restacking & occlusion checks to idle to avoid mutating
        // global.window_group synchronously inside Muffin stack-sync emissions.
        let restackAndRecheck = this._recheckBound;

        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._scheduleMonitorRebuild();
        });

        let display = global.display;
        let wsMgr = global.workspace_manager;
        let screen = global.screen;
        let wm = global.window_manager;

        this._connect(display, 'window-created', (_d, win) => {
            this._trackWindow(win);
            restackAndRecheck();
        });
        this._connect(display, 'notify::focus-window', () => {
            this._scheduleRestack();
        });
        if (!this._connect(display, 'in-fullscreen-changed', restackAndRecheck)) {
            this._connect(screen, 'in-fullscreen-changed', restackAndRecheck);
        }
        if (!this._connect(display, 'workareas-changed', () => {
            this._updateWorkAreas();
            restackAndRecheck();
        })) {
            this._connect(screen, 'workareas-changed', () => {
                this._updateWorkAreas();
                restackAndRecheck();
            });
        }
        if (!this._connect(display, 'restacked', restackAndRecheck)) {
            this._connect(screen, 'restacked', restackAndRecheck);
        }
        if (!this._connect(wsMgr, 'active-workspace-changed', restackAndRecheck)) {
            this._connect(screen, 'workspace-switched', restackAndRecheck);
        }

        this._connect(wm, 'minimize', restackAndRecheck);
        this._connect(wm, 'unminimize', restackAndRecheck);
        this._connect(wm, 'map', restackAndRecheck);
        this._connect(wm, 'destroy', (_wm, actor) => {
            if (actor && actor.meta_window) {
                this._untrackWindow(actor.meta_window);
            }
            restackAndRecheck();
        });
        this._connect(wm, 'switch-workspace', restackAndRecheck);

        let actors = global.get_window_actors();
        for (let i = 0; i < actors.length; i++) {
            if (actors[i] && actors[i].meta_window) {
                this._trackWindow(actors[i].meta_window);
            }
        }
    }

    _disconnectSignals() {
        for (let i = 0; i < this._signals.length; i++) {
            let s = this._signals[i];
            try {
                s.obj.disconnect(s.id);
            } catch (e) { /* ignore */ }
        }
        this._signals = [];

        for (let [win, ids] of this._windowSignals.entries()) {
            for (let j = 0; j < ids.length; j++) {
                try {
                    win.disconnect(ids[j]);
                } catch (e) { /* ignore */ }
            }
        }
        this._windowSignals.clear();
    }

    _updateWorkAreas() {
        if (this._monitorsRebuildTimeoutId) {
            return;
        }
        for (let i = 0; i < this._overlays.length; i++) {
            let ov = this._overlays[i];
            let wa = this._getWorkAreaSafe(ov.monitorIndex, ov.monitor);
            ov.workArea = wa;
            ov.groundY = Math.max(0.5, Math.min(1.0, ((wa.y + wa.height) - ov.monitor.y) / ov.monitor.height));
        }
    }

    _scheduleOcclusionCheck() {
        if (!this._isEnabled || this._occlusionIdleId) {
            return;
        }
        this._occlusionIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._occlusionIdleId = 0;
            this._evaluateOcclusion();
            return GLib.SOURCE_REMOVE;
        });
    }

    _getActiveWorkspace() {
        try {
            if (global.workspace_manager && typeof global.workspace_manager.get_active_workspace === 'function') {
                return global.workspace_manager.get_active_workspace();
            }
            if (global.screen && typeof global.screen.get_active_workspace === 'function') {
                return global.screen.get_active_workspace();
            }
        } catch (e) {
            // Ignore
        }
        return null;
    }

    _isMonitorInFullscreen(monitorIndex) {
        try {
            let nMon = this._getMonitorCount();
            if (monitorIndex < 0 || monitorIndex >= nMon) {
                return false;
            }
            if (global.display && typeof global.display.get_monitor_in_fullscreen === 'function') {
                return !!global.display.get_monitor_in_fullscreen(monitorIndex);
            }
            if (global.screen && typeof global.screen.get_monitor_in_fullscreen === 'function') {
                return !!global.screen.get_monitor_in_fullscreen(monitorIndex);
            }
        } catch (e) {
            // Ignore
        }
        return false;
    }

    _evaluateOcclusion() {
        if (!this._isEnabled || this._monitorsRebuildTimeoutId || this._overlays.length === 0) {
            return;
        }

        this._restackContainer();

        if (this._screenLocked || !this._config.weatherEnabled) {
            this._pauseAllImmediate();
            return;
        }

        let activeWorkspace = this._getActiveWorkspace();

        let monitorDescs = [];
        for (let i = 0; i < this._overlays.length; i++) {
            let ov = this._overlays[i];
            monitorDescs.push({
                index: ov.monitorIndex,
                x: ov.monitor.x,
                y: ov.monitor.y,
                width: ov.monitor.width,
                height: ov.monitor.height,
                workArea: ov.workArea,
                inFullscreen: this._isMonitorInFullscreen(ov.monitorIndex)
            });
        }

        let winDescs = [];
        let actors = global.get_window_actors();
        for (let j = 0; j < actors.length; j++) {
            try {
                let wActor = actors[j];
                if (!wActor || !wActor.visible) {
                    continue;
                }
                let win = wActor.meta_window;
                if (!win || win.minimized) {
                    continue;
                }

                if (activeWorkspace && typeof win.located_on_workspace === 'function') {
                    if (!win.is_on_all_workspaces() && !win.located_on_workspace(activeWorkspace)) {
                        continue;
                    }
                }

                let isDesktopOrDock = _isIgnoredWindowType(win.get_window_type());
                let rect = null;
                try {
                    let r = win.get_frame_rect();
                    rect = { x: r.x, y: r.y, width: r.width, height: r.height };
                } catch (e) {
                    rect = null;
                }

                let maxFlags = win.get_maximized();
                let isMaxBoth = (maxFlags & Meta.MaximizeFlags.BOTH) === Meta.MaximizeFlags.BOTH;

                winDescs.push({
                    monitorIndex: win.get_monitor(),
                    isFullscreen: win.is_fullscreen(),
                    isMaximizedBoth: isMaxBoth,
                    isVisible: true,
                    isDesktopOrDock: isDesktopOrDock,
                    rect: rect
                });
            } catch (e) {
                // Skip windows transitioning/unmanaging mid-enumeration
            }
        }

        let result = this._Physics.computeMonitorOcclusion(monitorDescs, winDescs, this._config);

        if (!result.anyActive) {
            if (!this._allPaused) {
                this._log('Auto-paused (all monitors covered or fullscreen active).');
            }
            this._pauseAllImmediate();
            return;
        }

        if (this._allPaused) {
            if (!this._resumeTimeoutId) {
                let delay = Math.max(0, this._config.resumeDelayMs || 0);
                this._resumeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                    this._resumeTimeoutId = 0;
                    if (!this._isEnabled || this._screenLocked || !this._config.weatherEnabled) {
                        return GLib.SOURCE_REMOVE;
                    }
                    this._allPaused = false;
                    this._lastSimTickUs = GLib.get_monotonic_time();
                    this._evaluateOcclusion();
                    this._log('Resumed weather.');
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }

        // Apply per-monitor visibility and ensure the synchronized stage timeline is running
        for (let k = 0; k < this._overlays.length; k++) {
            let ov = this._overlays[k];
            if (result.pausedByMonitor[ov.monitorIndex]) {
                this._pauseOverlay(ov);
            } else {
                this._resumeOverlay(ov);
            }
        }
        if (this._timeline && !this._timeline.is_playing()) {
            this._lastFrameUs = 0;
            try { this._timeline.start(); } catch (e) { /* ignore */ }
        }
    }
}

function init(metadata) {
    _metadata = metadata;
}

function enable() {
    if (_controller) {
        _controller.disable();
        _controller = null;
    }
    let modules = _loadLocalModules();
    _controller = new SnowyController(modules);
    _controller.enable();
}

function disable() {
    if (_controller) {
        _controller.disable();
        _controller = null;
    }
}
