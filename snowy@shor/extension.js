/* exported init, enable, disable */
'use strict';

const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const Main = imports.ui.main;
const Extension = imports.ui.extension;

const UUID = 'snowy@shor';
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

    // 1. Cinnamon 6.8+ forward-compatible API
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

    // 2. Cinnamon 6.x per-UUID directory importer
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

    // 3. Scoped fallback: append at lowest priority and immediately remove in finally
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

class SnowyController {
    constructor(modules) {
        this._Config = modules.Config;
        this._Physics = modules.Physics;
        this._Shader = modules.Shader;

        this._config = this._Config.getConfig();
        this._sim = new this._Physics.SnowSimulation(this._config);

        // Dedicated sibling container pinned strictly above global.background_actor
        // and strictly below every application window (even across Muffin restacking)
        this._bgActor = null;
        this._container = null;
        // Per-monitor { monitorIndex, monitor, workArea, groundY, actor, effect, timeline, timelineSigId, paused, lastRenderUs }
        this._overlays = [];

        this._signals = [];           // { obj, id }
        this._windowSignals = new Map();
        this._screensaverSubId = 0;

        this._recheckBound = () => this._scheduleOcclusionCheck();

        this._lastSimTickUs = 0;
        this._lastPointerTickUs = 0;
        this._pointerX = -10000;
        this._pointerY = -10000;

        this._occlusionIdleId = 0;
        this._resumeTimeoutId = 0;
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

        this._bgActor = bgActor;
        this._container = new Clutter.Actor({
            name: 'snowy-wallpaper-container',
            reactive: false
        });

        // Insert as a dedicated sibling right above global.background_actor
        // (stays cleanly above wallpapers and strictly beneath nemo-desktop icons & windows)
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
            return;
        }

        this._isEnabled = true;
        this._allPaused = false;
        this._screenLocked = false;
        this._consecutiveFrameErrors = 0;
        this._lastSimTickUs = GLib.get_monotonic_time();

        this._rebuildMonitorOverlays();
        this._connectSignals();
        this._subscribeScreensaver();
        this._restackContainer();
        this._scheduleOcclusionCheck();

        global.log('[snowy@shor] Enabled on ' + this._overlays.length + ' monitor(s).');
    }

    disable() {
        if (!this._isEnabled) {
            return;
        }
        this._isEnabled = false;

        this._cancelTimers();
        this._unsubscribeScreensaver();
        this._disconnectSignals();
        this._destroyOverlays();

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

    /**
     * Re-pin our snow container directly above global.background_actor so Muffin's
     * sync_actor_stacking() can NEVER push snow above normal or tiled application windows.
     */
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
                parent.set_child_above_sibling(this._container, bgActor);
            } else if (typeof parent.set_child_below_sibling === 'function') {
                // Fallback if bgActor moved: keep container at the bottom of its parent
                parent.set_child_below_sibling(this._container, null);
            }
        } catch (e) {
            this._log('Restack container skipped: ' + e);
        }
    }

    /**
     * Live-update configuration without restarting Cinnamon (Phase 2 GUI ready).
     */
    applyConfig(overrides) {
        let prevAllMonitors = this._config.enableAllMonitors;
        this._config = this._Config.getConfig(overrides);
        this._sim.updateConfig(this._config);

        if (!this._isEnabled) {
            return;
        }

        if (prevAllMonitors !== this._config.enableAllMonitors) {
            this._rebuildMonitorOverlays();
        } else {
            this._pushStaticUniformsAll();
        }
        this._scheduleOcclusionCheck();
    }

    _cancelTimers() {
        if (this._occlusionIdleId) {
            GLib.source_remove(this._occlusionIdleId);
            this._occlusionIdleId = 0;
        }
        if (this._resumeTimeoutId) {
            GLib.source_remove(this._resumeTimeoutId);
            this._resumeTimeoutId = 0;
        }
    }

    _stopOverlayTimeline(ov) {
        if (!ov || !ov.timeline) {
            return;
        }
        try {
            if (ov.timelineSigId) {
                ov.timeline.disconnect(ov.timelineSigId);
                ov.timelineSigId = 0;
            }
        } catch (e) { /* ignore */ }
        try {
            ov.timeline.stop();
        } catch (e) { /* ignore */ }
        ov.timeline = null;
    }

    _destroyOverlays() {
        for (let i = 0; i < this._overlays.length; i++) {
            let ov = this._overlays[i];

            // 1. Always stop & detach timeline BEFORE destroying the actor it is bound to
            this._stopOverlayTimeline(ov);

            // 2. Isolate each teardown step so one error cannot leak subsequent GPU/actor resources
            if (ov.effect) {
                try { ov.effect.enabled = false; } catch (e) { /* ignore */ }
            }
            if (ov.actor && ov.effect) {
                try { ov.actor.remove_effect(ov.effect); } catch (e) {
                    global.logError('[snowy@shor] remove_effect error: ' + e);
                }
            }
            if (ov.effect) {
                // Promptly reclaim offscreen FBO VRAM instead of waiting for SpiderMonkey GC
                try {
                    if (typeof ov.effect.run_dispose === 'function') {
                        ov.effect.run_dispose();
                    }
                } catch (e) { /* ignore */ }
                ov.effect = null;
            }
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

    _getWorkAreaSafe(monitorIndex, monitor) {
        try {
            if (Main.layoutManager && typeof Main.layoutManager.getWorkAreaForMonitor === 'function') {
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
        ov.effect.setStaticUniforms(
            ov.monitor.width,
            ov.monitor.height,
            cfg.density,
            cfg.flakeSize,
            cfg.opacity,
            cfg.cursorInteraction,
            cfg.colorTint
        );
    }

    _pushStaticUniformsAll() {
        for (let i = 0; i < this._overlays.length; i++) {
            this._pushStaticUniforms(this._overlays[i]);
        }
    }

    _createOverlayTimeline(ov) {
        let timeline = null;
        try {
            timeline = new Clutter.Timeline({
                duration: 60000,
                repeat_count: -1,
                actor: ov.actor
            });
        } catch (e) {
            timeline = new Clutter.Timeline({
                duration: 60000,
                repeat_count: -1
            });
        }

        ov.timeline = timeline;
        ov.timelineSigId = timeline.connect('new-frame', () => {
            this._onOverlayFrame(ov);
        });

        // Respect current pause/lock state so modesets during fullscreen games never wake a timeline
        if (!this._allPaused && !this._screenLocked && !ov.paused) {
            timeline.start();
        }
    }

    _rebuildMonitorOverlays() {
        this._destroyOverlays();
        if (!this._container) {
            return;
        }

        let monitors = Main.layoutManager.monitors || [];
        let primaryIdx = Main.layoutManager.primaryIndex || 0;
        let activeIndices = [];
        let startHidden = this._allPaused || this._screenLocked;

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

            // Non-zero alpha dummy fill ensures Clutter allocates & paints the effect target;
            // shader replaces cogl_color_out with pure premultiplied snow RGBA (0 alpha where clear).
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
                timeline: null,
                timelineSigId: 0,
                paused: startHidden,
                lastRenderUs: 0
            };

            this._pushStaticUniforms(ov);
            this._createOverlayTimeline(ov);
            this._overlays.push(ov);
            activeIndices.push(i);
        }

        this._sim.pruneCursors(activeIndices);
    }

    _onOverlayFrame(ov) {
        if (!this._isEnabled || this._allPaused || this._screenLocked || ov.paused || !ov.actor || !ov.actor.visible) {
            return;
        }
        if (!ov.effect || ov.effect.isFailed()) {
            this._pauseOverlay(ov);
            return;
        }

        let nowUs = GLib.get_monotonic_time();

        // Optional FPS cap (0 = native per-monitor compositor vsync)
        if (!this._Physics.shouldRenderFrame(nowUs, ov.lastRenderUs, this._config.fpsLimit)) {
            return;
        }

        let prevRenderUs = ov.lastRenderUs;
        ov.lastRenderUs = nowUs;

        try {
            // Advance shared simulation once per monotonic timestamp so multi-monitor ticks stay synchronized
            let simDt = (this._lastSimTickUs > 0) ? ((nowUs - this._lastSimTickUs) / 1000000.0) : (1.0 / 60.0);
            if (simDt > 0.0002) {
                this._lastSimTickUs = nowUs;
                this._sim.step(simDt);
            }

            // Only poll pointer & update cursor wake when cursorInteraction is enabled
            let mx = -10.0;
            let my = -10.0;
            let mvx = 0.0;
            let mvy = 0.0;
            if (this._config.cursorInteraction > 0.001) {
                if ((nowUs - this._lastPointerTickUs) > 2000) {
                    this._lastPointerTickUs = nowUs;
                    try {
                        let ptr = global.get_pointer();
                        this._pointerX = ptr[0];
                        this._pointerY = ptr[1];
                    } catch (e) {
                        this._pointerX = -10000;
                        this._pointerY = -10000;
                    }
                }
                let monDt = (prevRenderUs > 0) ? ((nowUs - prevRenderUs) / 1000000.0) : (1.0 / 60.0);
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

            this._consecutiveFrameErrors = 0;
        } catch (e) {
            this._consecutiveFrameErrors++;
            if (this._consecutiveFrameErrors === 1 || this._consecutiveFrameErrors >= MAX_CONSECUTIVE_FRAME_ERRORS) {
                global.logError('[snowy@shor] Frame render error: ' + e);
            }
            if (this._consecutiveFrameErrors >= MAX_CONSECUTIVE_FRAME_ERRORS) {
                global.logError('[snowy@shor] Too many consecutive frame errors; pausing snow to protect compositor.');
                this._pauseAllImmediate();
            }
        }
    }

    _pauseOverlay(ov) {
        if (!ov.paused) {
            ov.paused = true;
            this._sim.resetCursor(ov.monitorIndex);
        }
        if (ov.timeline) {
            try { ov.timeline.pause(); } catch (e) { /* ignore */ }
        }
        if (ov.actor && ov.actor.visible) {
            ov.actor.visible = false;
        }
    }

    _resumeOverlay(ov) {
        ov.paused = false;
        ov.lastRenderUs = 0;
        if (ov.actor && !ov.actor.visible) {
            ov.actor.visible = true;
        }
        if (ov.timeline) {
            try { ov.timeline.start(); } catch (e) { /* ignore */ }
        }
    }

    _pauseAllImmediate() {
        if (this._resumeTimeoutId) {
            GLib.source_remove(this._resumeTimeoutId);
            this._resumeTimeoutId = 0;
        }
        this._allPaused = true;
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

        // Connect 'unmanaged' first; never retain metaWin in _windowSignals without guaranteed cleanup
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

            // Query initial lock state asynchronously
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
    }

    _onScreensaverChanged(locked) {
        if (!this._isEnabled || this._screenLocked === locked) {
            return;
        }
        this._screenLocked = locked;
        if (locked) {
            this._log('Screen locked — pausing all snowfall.');
            this._pauseAllImmediate();
        } else {
            this._log('Screen unlocked — evaluating monitors.');
            this._scheduleOcclusionCheck();
        }
    }

    _connectSignals() {
        let recheck = this._recheckBound;
        let restackAndRecheck = () => {
            this._restackContainer();
            recheck();
        };

        // Monitor hotplug / modeset changes
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._rebuildMonitorOverlays();
            this._restackContainer();
            this._scheduleOcclusionCheck();
        });

        let display = global.display;
        let wsMgr = global.workspace_manager;
        let screen = global.screen;
        let wm = global.window_manager;

        // Prefer modern global.display & global.workspace_manager signals, falling back to global.screen
        this._connect(display, 'window-created', (_d, win) => {
            this._trackWindow(win);
            restackAndRecheck();
        });
        this._connect(display, 'notify::focus-window', () => {
            this._restackContainer();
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

        // Attach to all currently open normal windows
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
        if (!this._isEnabled || this._overlays.length === 0) {
            return;
        }

        // Always keep container pinned strictly above background_actor and below all windows
        this._restackContainer();

        if (this._screenLocked) {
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
            // Brief grace delay before unhiding & restarting timelines together (no frozen frame!)
            if (!this._resumeTimeoutId) {
                let delay = Math.max(0, this._config.resumeDelayMs || 0);
                this._resumeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                    this._resumeTimeoutId = 0;
                    if (!this._isEnabled || this._screenLocked) {
                        return GLib.SOURCE_REMOVE;
                    }
                    this._allPaused = false;
                    this._lastSimTickUs = GLib.get_monotonic_time();
                    // Re-evaluate fresh state before resuming individual monitors
                    this._evaluateOcclusion();
                    this._log('Resumed snowfall.');
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }

        // Apply per-monitor active/paused states independently (180Hz & 60Hz monitors independent)
        for (let k = 0; k < this._overlays.length; k++) {
            let ov = this._overlays[k];
            if (result.pausedByMonitor[ov.monitorIndex]) {
                this._pauseOverlay(ov);
            } else {
                this._resumeOverlay(ov);
            }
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
