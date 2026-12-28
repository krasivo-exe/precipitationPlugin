/* exported init, enable, disable */
'use strict';

const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const Main = imports.ui.main;
const Extension = imports.ui.extension;

const UUID = 'snowy@shor';

let _controller = null;
let _metadata = null;

function _loadLocalModules() {
    let modRoot = null;
    try {
        if (Extension && typeof Extension.getCurrentExtension === 'function') {
            let ext = Extension.getCurrentExtension();
            if (ext && ext.imports) {
                modRoot = ext.imports;
            }
        }
    } catch (e) {
        // Fall through to extensionSystem lookup
    }

    if (!modRoot && imports.ui.extensionSystem && imports.ui.extensionSystem.extensions) {
        modRoot = imports.ui.extensionSystem.extensions[UUID];
    }

    if (modRoot && modRoot.config && modRoot.physics && modRoot.shader) {
        return {
            Config: modRoot.config,
            Physics: modRoot.physics,
            Shader: modRoot.shader
        };
    }

    // Fallback via metadata.path on imports.searchPath
    if (_metadata && _metadata.path) {
        if (imports.searchPath.indexOf(_metadata.path) === -1) {
            imports.searchPath.unshift(_metadata.path);
        }
        return {
            Config: imports.config,
            Physics: imports.physics,
            Shader: imports.shader
        };
    }

    throw new Error('[snowy@shor] Unable to locate extension modules');
}

class SnowyController {
    constructor(modules) {
        this._Config = modules.Config;
        this._Physics = modules.Physics;
        this._Shader = modules.Shader;

        this._config = this._Config.getConfig();
        this._sim = new this._Physics.SnowSimulation(this._config);

        this._bgGroup = null;
        this._overlays = [];          // Per-monitor { monitorIndex, monitor, workArea, groundY, actor, effect, paused }
        this._timeline = null;
        this._timelineSignalId = 0;

        this._signals = [];           // { obj, id }
        this._windowSignals = new Map();

        this._lastTickUs = 0;
        this._lastRenderUs = 0;
        this._occlusionIdleId = 0;
        this._resumeTimeoutId = 0;
        this._isEnabled = false;
        this._allPaused = false;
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
        this._isEnabled = true;

        this._bgGroup = Main.layoutManager._backgroundGroup
            || global.background_actor
            || global.bottom_window_group;
        if (!this._bgGroup) {
            global.logError('[snowy@shor] Could not find Cinnamon background actor group.');
            return;
        }

        this._rebuildMonitorOverlays();
        this._connectSignals();
        this._setupTimeline();
        this._scheduleOcclusionCheck();

        global.log('[snowy@shor] Enabled on ' + this._overlays.length + ' monitor(s).');
    }

    disable() {
        if (!this._isEnabled) {
            return;
        }
        this._isEnabled = false;

        this._cancelTimers();
        this._destroyTimeline();
        this._disconnectSignals();
        this._destroyOverlays();

        this._bgGroup = null;
        global.log('[snowy@shor] Disabled.');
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

    _destroyOverlays() {
        for (let i = 0; i < this._overlays.length; i++) {
            let ov = this._overlays[i];
            try {
                if (ov.actor && ov.effect) {
                    ov.actor.remove_effect(ov.effect);
                }
                if (ov.actor && ov.actor.get_parent()) {
                    ov.actor.get_parent().remove_child(ov.actor);
                }
                if (ov.actor) {
                    ov.actor.destroy();
                }
            } catch (e) {
                global.logError('[snowy@shor] Cleanup error: ' + e);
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

    _rebuildMonitorOverlays() {
        this._destroyOverlays();
        if (!this._bgGroup) {
            return;
        }

        let monitors = Main.layoutManager.monitors || [];
        let primaryIdx = Main.layoutManager.primaryIndex || 0;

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
                background_color: new Clutter.Color({ red: 0, green: 0, blue: 0, alpha: 1 })
            });

            let effect = this._Shader.createSnowEffect();
            actor.add_effect_with_name('snowy-shader', effect);
            this._bgGroup.add_child(actor);

            // Ensure overlay sits above wallpaper actors inside _backgroundGroup
            // (and remains strictly beneath Nemo desktop icons & application windows)
            try {
                if (typeof this._bgGroup.set_child_above_sibling === 'function') {
                    this._bgGroup.set_child_above_sibling(actor, null);
                }
            } catch (e) {
                // Ignore if already top-most in background group
            }

            this._overlays.push({
                monitorIndex: i,
                monitor: { x: mon.x, y: mon.y, width: mon.width, height: mon.height },
                workArea: wa,
                groundY: groundY,
                actor: actor,
                effect: effect,
                paused: false
            });
        }
    }

    _setupTimeline() {
        this._destroyTimeline();

        // Synced directly to Muffin's compositor frame clock (matches 180Hz / 60Hz vsync)
        let timelineParams = {
            duration: 60000,
            repeat_count: -1
        };
        if (this._overlays.length > 0 && this._overlays[0].actor) {
            timelineParams.actor = this._overlays[0].actor;
        }

        try {
            this._timeline = new Clutter.Timeline(timelineParams);
        } catch (e) {
            // Older Clutter builds may not accept `actor` in Timeline constructor
            this._timeline = new Clutter.Timeline({
                duration: 60000,
                repeat_count: -1
            });
        }

        this._lastTickUs = GLib.get_monotonic_time();
        this._lastRenderUs = 0;

        this._timelineSignalId = this._timeline.connect('new-frame', () => {
            this._onFrame();
        });
        this._timeline.start();
    }

    _destroyTimeline() {
        if (this._timeline) {
            if (this._timelineSignalId) {
                this._timeline.disconnect(this._timelineSignalId);
                this._timelineSignalId = 0;
            }
            this._timeline.stop();
            this._timeline = null;
        }
    }

    _onFrame() {
        if (!this._isEnabled || this._allPaused || this._overlays.length === 0) {
            return;
        }

        let nowUs = GLib.get_monotonic_time();

        // Optional FPS cap (0 = native compositor vsync, e.g. 180fps on 1440p)
        if (!this._Physics.shouldRenderFrame(nowUs, this._lastRenderUs, this._config.fpsLimit)) {
            return;
        }

        let rawDt = (this._lastTickUs > 0) ? ((nowUs - this._lastTickUs) / 1000000.0) : (1.0 / 60.0);
        this._lastTickUs = nowUs;
        this._lastRenderUs = nowUs;

        this._sim.step(rawDt);

        // Single global pointer query per frame for subtle cursor wake
        let pointerX = -10000;
        let pointerY = -10000;
        if (this._config.cursorInteraction > 0.001) {
            try {
                let [px, py] = global.get_pointer();
                pointerX = px;
                pointerY = py;
            } catch (e) {
                // Ignore if pointer unavailable
            }
        }

        let cfg = this._config;
        let paramsVec = [cfg.density, cfg.flakeSize, cfg.opacity, cfg.cursorInteraction];
        let tintVec = cfg.colorTint;

        for (let i = 0; i < this._overlays.length; i++) {
            let ov = this._overlays[i];
            if (ov.paused || !ov.actor.visible) {
                continue;
            }

            let cState = this._sim.updateCursor(ov.monitorIndex, pointerX, pointerY, ov.monitor, rawDt);

            ov.effect.updateUniforms({
                resolution: [ov.monitor.width, ov.monitor.height],
                time: this._sim.time,
                windOffset: this._sim.windOffset,
                windTilt: this._sim.windTilt,
                mouse: [cState.smoothX, cState.smoothY],
                mouseVel: [cState.vx, cState.vy],
                params: paramsVec,
                accum: [this._sim.accumulation, ov.groundY],
                tint: tintVec
            });
        }
    }

    _connect(obj, signal, callback) {
        if (!obj || typeof obj.connect !== 'function') {
            return;
        }
        try {
            let id = obj.connect(signal, callback);
            this._signals.push({ obj: obj, id: id });
        } catch (e) {
            this._log('Skipped unavailable signal "' + signal + '": ' + e);
        }
    }

    _trackWindow(metaWin) {
        if (!metaWin || this._windowSignals.has(metaWin)) {
            return;
        }
        let ids = [];
        let recheck = () => this._scheduleOcclusionCheck();
        let watchSignals = [
            'notify::minimized',
            'notify::maximized-horizontally',
            'notify::maximized-vertically',
            'notify::fullscreen',
            'size-changed',
            'position-changed',
            'workspace-changed',
            'unmanaged'
        ];
        for (let i = 0; i < watchSignals.length; i++) {
            try {
                let sig = watchSignals[i];
                let id = metaWin.connect(sig, () => {
                    if (sig === 'unmanaged') {
                        this._untrackWindow(metaWin);
                    }
                    recheck();
                });
                ids.push(id);
            } catch (e) {
                // Ignore signals not present in this Muffin version
            }
        }
        this._windowSignals.set(metaWin, ids);
    }

    _untrackWindow(metaWin) {
        let ids = this._windowSignals.get(metaWin);
        if (!ids) {
            return;
        }
        for (let i = 0; i < ids.length; i++) {
            try {
                metaWin.disconnect(ids[i]);
            } catch (e) {
                // Already finalized
            }
        }
        this._windowSignals.delete(metaWin);
    }

    _connectSignals() {
        let recheck = () => this._scheduleOcclusionCheck();

        // Monitor & panel geometry changes (hotplug, resolution/refresh changes, panel resize)
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._rebuildMonitorOverlays();
            this._setupTimeline();
            this._scheduleOcclusionCheck();
        });

        let display = global.display;
        let screen = global.screen;
        let wm = global.window_manager;

        this._connect(display, 'window-created', (_d, win) => {
            this._trackWindow(win);
            recheck();
        });
        this._connect(display, 'in-fullscreen-changed', recheck);
        this._connect(screen, 'in-fullscreen-changed', recheck);
        this._connect(screen, 'workspace-switched', recheck);
        this._connect(screen, 'restacked', recheck);
        this._connect(screen, 'workareas-changed', () => {
            this._updateWorkAreas();
            recheck();
        });

        this._connect(wm, 'minimize', recheck);
        this._connect(wm, 'unminimize', recheck);
        this._connect(wm, 'map', recheck);
        this._connect(wm, 'destroy', recheck);
        this._connect(wm, 'switch-workspace', recheck);

        // Keep overlay above newly created wallpaper actors when user changes wallpaper
        let keepAbove = (_parent, child) => {
            for (let i = 0; i < this._overlays.length; i++) {
                let ovActor = this._overlays[i].actor;
                if (child !== ovActor && ovActor.get_parent() === this._bgGroup) {
                    try {
                        this._bgGroup.set_child_above_sibling(ovActor, null);
                    } catch (e) {
                        // Ignore
                    }
                }
            }
        };
        this._connect(this._bgGroup, 'child-added', keepAbove);
        this._connect(this._bgGroup, 'actor-added', keepAbove);

        // Attach to all existing windows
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
            } catch (e) {
                // Ignore
            }
        }
        this._signals = [];

        for (let [win, ids] of this._windowSignals.entries()) {
            for (let j = 0; j < ids.length; j++) {
                try {
                    win.disconnect(ids[j]);
                } catch (e) {
                    // Ignore
                }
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

    _evaluateOcclusion() {
        if (!this._isEnabled || this._overlays.length === 0) {
            return;
        }

        let activeWorkspace = null;
        try {
            if (global.screen && typeof global.screen.get_active_workspace === 'function') {
                activeWorkspace = global.screen.get_active_workspace();
            } else if (global.workspace_manager && typeof global.workspace_manager.get_active_workspace === 'function') {
                activeWorkspace = global.workspace_manager.get_active_workspace();
            }
        } catch (e) {
            activeWorkspace = null;
        }

        let monitorDescs = [];
        for (let i = 0; i < this._overlays.length; i++) {
            let ov = this._overlays[i];
            monitorDescs.push({
                index: ov.monitorIndex,
                x: ov.monitor.x,
                y: ov.monitor.y,
                width: ov.monitor.width,
                height: ov.monitor.height,
                workArea: ov.workArea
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

            // Skip windows on other workspaces unless sticky
            if (activeWorkspace && typeof win.located_on_workspace === 'function') {
                if (!win.is_on_all_workspaces() && !win.located_on_workspace(activeWorkspace)) {
                    continue;
                }
            }

            let wType = win.get_window_type();
            let isDesktopOrDock = (
                wType === Meta.WindowType.DESKTOP ||
                wType === Meta.WindowType.DOCK ||
                wType === Meta.WindowType.NOTIFICATION ||
                wType === Meta.WindowType.TOOLTIP ||
                wType === Meta.WindowType.SPLASHSCREEN
            );

            let rect = null;
            try {
                let r = win.get_frame_rect();
                rect = { x: r.x, y: r.y, width: r.width, height: r.height };
            } catch (e) {
                rect = null;
            }

            let maxFlags = win.get_maximized();
            winDescs.push({
                monitorIndex: win.get_monitor(),
                isFullscreen: win.is_fullscreen(),
                isMaximizedBoth: maxFlags === Meta.MaximizeFlags.BOTH,
                isVisible: true,
                isDesktopOrDock: isDesktopOrDock,
                rect: rect
            });
        }

        let result = this._Physics.computeMonitorOcclusion(monitorDescs, winDescs, this._config);

        for (let k = 0; k < this._overlays.length; k++) {
            let ov = this._overlays[k];
            let shouldPause = !!result.pausedByMonitor[ov.monitorIndex];
            ov.paused = shouldPause;
            if (ov.actor) {
                ov.actor.visible = !shouldPause;
            }
        }

        if (!result.anyActive) {
            if (this._resumeTimeoutId) {
                GLib.source_remove(this._resumeTimeoutId);
                this._resumeTimeoutId = 0;
            }
            if (!this._allPaused) {
                this._allPaused = true;
                if (this._timeline) {
                    this._timeline.pause();
                }
                this._log('Auto-paused (all monitors covered or fullscreen active).');
            }
        } else if (this._allPaused) {
            // Brief grace delay on resume so alt-tabbing / closing a game feels crisp
            if (!this._resumeTimeoutId) {
                let delay = Math.max(0, this._config.resumeDelayMs || 0);
                this._resumeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                    this._resumeTimeoutId = 0;
                    if (!this._isEnabled) {
                        return GLib.SOURCE_REMOVE;
                    }
                    this._allPaused = false;
                    this._lastTickUs = GLib.get_monotonic_time();
                    if (this._timeline) {
                        this._timeline.start();
                    }
                    this._log('Resumed snowfall.');
                    return GLib.SOURCE_REMOVE;
                });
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
