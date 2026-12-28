/* exported SHADER_DECLARATIONS, SHADER_BODY, createSnowEffect */
'use strict';

/**
 * Portable GLSL 1.20 / GLSL ES 1.00 / Cogl-compatible fragment shader for Snowy Desktop Wallpaper.
 *
 * Design highlights:
 *  - 6 parallax depth layers (distant atmospheric mist -> crisp mid-field -> soft foreground bokeh)
 *  - Shifted 2x2 neighborhood evaluation (max_offset + max_radius <= 0.83 < 1.0 -> zero clipping)
 *  - Exact periodic wrapping at 1024s & cell mod 256 for BOTH vertical fall, horizontal wind,
 *    and individual sway oscillators -> zero seam and zero float32 drift at 180Hz forever
 *  - Rigid-body cursor wake (displaces flake centers without distorting flake shapes)
 *  - Soft organic snowbank accumulation along the monitor's work-area bottom edge
 *  - Strict GLSL spec compliance (ascending smoothstep edges, premultiplied alpha output)
 */

var SHADER_DECLARATIONS = [
    'uniform vec2  u_resolution;',
    'uniform float u_time;',
    'uniform float u_wind_offset;',
    'uniform float u_wind_tilt;',
    'uniform vec2  u_mouse;',
    'uniform vec2  u_mouse_vel;',
    'uniform vec4  u_params;',    // x=density, y=flakeSize, z=opacity, w=cursorStrength
    'uniform vec2  u_accum;',     // x=accumAmount [0..1], y=groundY [0..1]
    'uniform vec3  u_tint;',      // RGB snow tint
    '',
    '// Stable 2D -> 3D hash without trig precision drift (portable across NVIDIA/AMD/Intel)',
    'vec3 snowy_hash32(vec2 p) {',
    '    p = mod(p, 256.0);',
    '    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));',
    '    p3 += dot(p3, p3.yxz + 33.33);',
    '    return fract((p3.xxy + p3.yzz) * p3.zyx);',
    '}',
    '',
    'float snowy_layer(',
    '    vec2 p,',
    '    vec2 mouseP,',
    '    vec2 mouseVel,',
    '    float cursorStrength,',
    '    float layerIdx,',
    '    float scale,',
    '    float fallSpeed,',
    '    float windCellSpeed,',
    '    float baseRadius,',
    '    float softness,',
    '    float density,',
    '    float timeSec,',
    '    float windOffset,',
    '    float windTilt',
    ') {',
    '    float depth = layerIdx / 5.0;',
    '',
    '    // Scale coordinates and apply per-layer parallax wind + vertical fall.',
    '    // Both fallSpeed and windCellSpeed are exact multiples of 0.25 cells/sec so',
    '    // 1024.0 * speed is an exact multiple of 256.0 (zero wrap seam in snowy_hash32).',
    '    // Note: Cogl UV has y=0 at top, y=1 at bottom, so subtracting time moves snow downward.',
    '    vec2 windShift = vec2(',
    '        windOffset * windCellSpeed + layerIdx * 17.31 + p.y * windTilt * 0.22 * scale * (0.35 + 0.65 * depth),',
    '        timeSec * fallSpeed + layerIdx * 31.73',
    '    );',
    '    vec2 g = p * scale - windShift;',
    '',
    '    // Precompute mouse position in this layer grid space for rigid-body flake displacement',
    '    bool hasMouse = (cursorStrength > 0.001 && mouseP.x > -5.0);',
    '    float mouseSpeed = hasMouse ? length(mouseVel) : 0.0;',
    '    vec2 mouseGrid = mouseP * scale - windShift;',
    '    float invScale = 1.0 / scale;',
    '',
    '    // Shifted 2x2 neighborhood guarantees zero clipping whenever max_offset + max_radius <= 1.0:',
    '    // worst case = jitter(0.20) + sway(0.16) + cursorPush(0.18) + maxRadius(0.058*1.8*1.15=0.120) = 0.660 < 1.0',
    '    vec2 baseCell = floor(g - 0.5);',
    '    float accum = 0.0;',
    '    float keepProb = clamp(density * (0.44 + 0.16 * (1.0 - depth)), 0.05, 0.96);',
    '',
    '    // Periodic sway base frequency (2*PI / 1024.0) with strictly EVEN integer multiplier',
    '    // so both swayX (freqMul) and swayY (freqMul * 0.5) complete integer cycles in 1024s.',
    '    float swayOmega = 0.00613592315;',
    '',
    '    for (int oy = 0; oy <= 1; oy++) {',
    '        for (int ox = 0; ox <= 1; ox++) {',
    '            vec2 cell = baseCell + vec2(float(ox), float(oy));',
    '            vec3 rnd = snowy_hash32(cell + vec2(layerIdx * 43.0, layerIdx * 19.0));',
    '',
    '            // Density thinning without changing grid scale',
    '            if (rnd.z > keepProb) {',
    '                continue;',
    '            }',
    '',
    '            // Individual gentle horizontal flutter & vertical bob (even freqMul guarantees seamless wrap)',
    '            float freqMul = 2.0 * floor(70.0 + rnd.x * 90.0);',
    '            float phase = rnd.y * 6.2831853;',
    '            float swayX = sin(timeSec * swayOmega * freqMul + phase) * (0.10 + 0.06 * depth);',
    '            float swayY = cos(timeSec * swayOmega * (freqMul * 0.5) + phase) * 0.035;',
    '',
    '            vec2 flakeCenter = cell + vec2(0.5, 0.5)',
    '                + (rnd.xy - 0.5) * 0.40',
    '                + vec2(swayX, swayY);',
    '',
    '            // Rigid-body cursor wake: displaces the whole flake center without distorting its shape',
    '            if (hasMouse && mouseSpeed > 0.004) {',
    '                vec2 worldDelta = (flakeCenter - mouseGrid) * invScale;',
    '                float dist2 = dot(worldDelta, worldDelta);',
    '                if (dist2 < 0.14) {',
    '                    float infl = exp(-dist2 * 22.0) * cursorStrength * (0.28 + 0.72 * depth);',
    '                    vec2 dir = worldDelta / (sqrt(dist2) + 0.04);',
    '                    vec2 pushWorld = (mouseVel * 0.055 + dir * min(mouseSpeed, 2.0) * 0.025) * infl;',
    '                    vec2 pushGrid = pushWorld * scale;',
    '                    float pushLen = length(pushGrid);',
    '                    if (pushLen > 0.18) {',
    '                        pushGrid *= (0.18 / pushLen);',
    '                    }',
    '                    flakeCenter += pushGrid;',
    '                }',
    '            }',
    '',
    '            vec2 diff = g - flakeCenter;',
    '            float dist = length(diff);',
    '',
    '            float radius = baseRadius * (0.72 + 0.43 * fract(rnd.z * 17.3));',
    '            if (dist < radius) {',
    '                float t = dist / radius;',
    '                // Crisp classic snowflake profile: bright solid white center + smooth anti-aliased rim',
    '                float body = 1.0 - smoothstep(softness, 1.0, t);',
    '                float core = 1.0 - smoothstep(0.0, 0.68, t);',
    '                float flake = clamp(body * 0.84 + core * 0.24, 0.0, 1.0);',
    '',
    '                // Subtle per-flake brightness & crisp winter sparkle',
    '                float twinkle = 0.92 + 0.08 * sin(timeSec * swayOmega * 220.0 + rnd.x * 25.13);',
    '                float bright = (0.72 + 0.28 * fract(rnd.x * 13.7)) * twinkle;',
    '                accum += flake * bright;',
    '            }',
    '        }',
    '    }',
    '',
    '    return clamp(accum, 0.0, 1.0);',
    '}',
    '',
    'vec4 snowy_render(vec2 uv) {',
    '    float resX = max(u_resolution.x, 1.0);',
    '    float resY = max(u_resolution.y, 1.0);',
    '    float aspect = resX / resY;',
    '',
    '    // Aspect-corrected coordinates with gentle DPI normalization so flakes look',
    '    // consistent in physical size across 1440p (27") and 1080p (22") displays',
    '    float dpiScale = mix(1.0, resY / 1080.0, 0.35);',
    '    vec2 p = vec2((uv.x - 0.5) * aspect, uv.y) * dpiScale;',
    '',
    '    vec2 mouseP = vec2(-10.0, -10.0);',
    '    vec2 mouseVel = u_mouse_vel * vec2(aspect, 1.0) * dpiScale;',
    '    if (u_mouse.x >= 0.0) {',
    '        mouseP = vec2((u_mouse.x - 0.5) * aspect, u_mouse.y) * dpiScale;',
    '    }',
    '',
    '    float density = u_params.x;',
    '    float sizeMul = clamp(u_params.y, 0.4, 1.8);',
    '    float masterOpacity = clamp(u_params.z, 0.0, 1.0);',
    '    float cursorStr = u_params.w;',
    '',
    '    // 6 crisp parallax layers (both fallSpeed & windCellSpeed are exact multiples of 0.25 for seamless 1024s wrap)',
    '    float l0 = snowy_layer(p, mouseP, mouseVel, cursorStr, 0.0, 34.0, 0.50, 0.75, 0.042 * sizeMul, 0.36, density, u_time, u_wind_offset, u_wind_tilt);',
    '    float l1 = snowy_layer(p, mouseP, mouseVel, cursorStr, 1.0, 27.5, 0.75, 1.00, 0.046 * sizeMul, 0.42, density, u_time, u_wind_offset, u_wind_tilt);',
    '    float l2 = snowy_layer(p, mouseP, mouseVel, cursorStr, 2.0, 22.0, 1.00, 1.25, 0.050 * sizeMul, 0.48, density, u_time, u_wind_offset, u_wind_tilt);',
    '    float l3 = snowy_layer(p, mouseP, mouseVel, cursorStr, 3.0, 17.5, 1.25, 1.50, 0.053 * sizeMul, 0.52, density, u_time, u_wind_offset, u_wind_tilt);',
    '    float l4 = snowy_layer(p, mouseP, mouseVel, cursorStr, 4.0, 13.8, 1.75, 1.75, 0.056 * sizeMul, 0.55, density, u_time, u_wind_offset, u_wind_tilt);',
    '    float l5 = snowy_layer(p, mouseP, mouseVel, cursorStr, 5.0, 10.8, 2.25, 2.00, 0.058 * sizeMul, 0.56, density, u_time, u_wind_offset, u_wind_tilt);',
    '',
    '    // Crisp classic winter snow colors (subtle cool depth tint only on distant layers)',
    '    vec3 farColor  = u_tint * vec3(0.90, 0.94, 1.00);',
    '    vec3 midColor  = u_tint * vec3(0.97, 0.985, 1.00);',
    '    vec3 nearColor = min(u_tint * vec3(1.02, 1.02, 1.02), vec3(1.0));',
    '',
    '    float a0 = l0 * 0.34;',
    '    float a1 = l1 * 0.48;',
    '    float a2 = l2 * 0.64;',
    '    float a3 = l3 * 0.78;',
    '    float a4 = l4 * 0.88;',
    '    float a5 = l5 * 0.94;',
    '',
    '    // Front-to-back Porter-Duff premultiplied accumulation (foreground layers first)',
    '    vec3 col = vec3(0.0);',
    '    float alpha = 0.0;',
    '',
    '    float w;',
    '    w = a5 * (1.0 - alpha); col += nearColor * w; alpha += w;',
    '    w = a4 * (1.0 - alpha); col += nearColor * w; alpha += w;',
    '    w = a3 * (1.0 - alpha); col += midColor  * w; alpha += w;',
    '',
    '    // Growing sculpted dual-layer snowbank resting cleanly on the monitor work-area bottom edge.',
    '    // Emerges organically in natural drift pockets first with height-based opacity fade so',
    '    // early/minimal snow never creates a harsh horizontal white line.',
    '    float accumAmt = u_accum.x;',
    '    float groundY = u_accum.y;',
    '    if (accumAmt > 0.005 && uv.y <= groundY + 0.003) {',
    '        float xw = uv.x * aspect;',
    '        float distFromGround = groundY - uv.y;',
    '',
    '        // Normalized [0..1] terrain contours for front & back rolling snowdrifts',
    '        float frontShape = clamp(',
    '            0.40 + 0.34 * sin(xw * 2.5 - 0.5) + 0.18 * sin(xw * 6.1 + 1.6) + 0.08 * sin(xw * 13.7 - 2.1),',
    '            0.05, 1.0',
    '        );',
    '        float backShape = clamp(',
    '            0.42 + 0.34 * sin(xw * 1.9 + 1.2) + 0.17 * sin(xw * 4.5 - 0.9) + 0.07 * sin(xw * 10.7 + 2.4),',
    '            0.05, 1.0',
    '        );',
    '',
    '        // Drift-pocket emergence: peaks build first as soft pillows, valleys fill in gradually',
    '        float fGrow = clamp((accumAmt - (1.0 - frontShape) * 0.32) / 0.68, 0.0, 1.0);',
    '        float bGrow = clamp((accumAmt - (1.0 - backShape)  * 0.36) / 0.64, 0.0, 1.0);',
    '        float fSmooth = fGrow * fGrow * (3.0 - 2.0 * fGrow);',
    '        float bSmooth = bGrow * bGrow * (3.0 - 2.0 * bGrow);',
    '',
    '        float frontH = (0.007 + 0.032 * frontShape) * fSmooth;',
    '        float backH  = (0.010 + 0.044 * backShape)  * bSmooth;',
    '',
    '        // Pixel-scaled anti-aliased snow ridge edge (~2.5px feather)',
    '        float aaEdge = max(2.5 / resY, 0.0018);',
    '        float maxH = max(frontH, backH);',
    '',
    '        if (maxH > 0.0005 && distFromGround >= 0.0 && distFromGround < maxH + aaEdge * 2.5) {',
    '            // Front drift layer: height-based opacity ramp prevents thin bright edge lines',
    '            if (frontH > 0.0005) {',
    '                float frontMask = 1.0 - smoothstep(max(frontH - aaEdge, 0.0), frontH + aaEdge, distFromGround);',
    '                float frontPresence = smoothstep(0.0005, 0.011, frontH);',
    '                float frontOpacity = clamp(frontMask * frontPresence * (0.84 + 0.12 * accumAmt), 0.0, 0.96);',
    '                if (frontOpacity > 0.001) {',
    '                    float crest = smoothstep(0.0, max(frontH, 0.001), distFromGround);',
    '                    float rimHighlight = smoothstep(0.72, 1.0, crest) * 0.10;',
    '                    vec3 frontCol = mix(u_tint * vec3(0.84, 0.89, 0.96), nearColor, pow(crest, 0.65));',
    '                    frontCol = min(frontCol + vec3(rimHighlight), vec3(1.0));',
    '',
    '                    // Delicate winter ice-crystal glints near the crest',
    '                    vec3 spRnd = snowy_hash32(floor(vec2(uv.x * resX, uv.y * resY) * 0.35));',
    '                    float sparkle = smoothstep(0.986, 1.0, spRnd.x)',
    '                        * (0.5 + 0.5 * sin(u_time * 0.00613592315 * 360.0 + spRnd.y * 25.0))',
    '                        * crest * frontPresence * 0.35;',
    '                    frontCol = min(frontCol + vec3(sparkle), vec3(1.0));',
    '',
    '                    float fw = frontOpacity * (1.0 - alpha);',
    '                    col += frontCol * fw;',
    '                    alpha += fw;',
    '                }',
    '            }',
    '',
    '            // Back snow mound peeking gently behind the front drift',
    '            if (backH > 0.0005) {',
    '                float backMask = 1.0 - smoothstep(max(backH - aaEdge * 1.6, 0.0), backH + aaEdge * 1.6, distFromGround);',
    '                float backPresence = smoothstep(0.0005, 0.014, backH);',
    '                float backOpacity = clamp(backMask * backPresence * (0.62 + 0.20 * accumAmt), 0.0, 0.82);',
    '                if (backOpacity > 0.001) {',
    '                    float bCrest = smoothstep(0.0, max(backH, 0.001), distFromGround);',
    '                    vec3 backCol = mix(u_tint * vec3(0.76, 0.83, 0.93), u_tint * vec3(0.91, 0.95, 1.00), bCrest);',
    '                    float bw = backOpacity * (1.0 - alpha);',
    '                    col += backCol * bw;',
    '                    alpha += bw;',
    '                }',
    '            }',
    '        }',
    '    }',
    '',
    '    // Distant layers behind snowbank & foreground flakes',
    '    w = a2 * (1.0 - alpha); col += midColor * w; alpha += w;',
    '    w = a1 * (1.0 - alpha); col += farColor * w; alpha += w;',
    '    w = a0 * (1.0 - alpha); col += farColor * w; alpha += w;',
    '',
    '    // Gentle fade-out below groundY (so snow settles onto bottom panel cleanly)',
    '    if (groundY < 0.999 && uv.y > groundY) {',
    '        float belowFade = 1.0 - smoothstep(groundY, groundY + 0.015, uv.y);',
    '        col *= belowFade;',
    '        alpha *= belowFade;',
    '    }',
    '',
    '    alpha = clamp(alpha * masterOpacity, 0.0, 1.0);',
    '    vec3 premulRgb = clamp(col * masterOpacity, vec3(0.0), vec3(alpha));',
    '    return vec4(premulRgb, alpha);',
    '}'
].join('\n');

var SHADER_BODY = [
    'cogl_color_out = snowy_render(cogl_tex_coord_in[0].xy);'
].join('\n');

var _SnowGLSLEffectClass = null;
var MAX_UNIFORM_LOOKUP_RETRIES = 4;

/**
 * Create a leak-free GPU shader effect using Cinnamon.GLSLEffect (Cinnamon 6.2+).
 *
 * Uses pre-allocated uniform buffers and static/dynamic uniform separation to
 * minimize per-frame JS/GI heap allocation churn at 180+ FPS.
 */
function createSnowEffect() {
    var Cinnamon = imports.gi.Cinnamon;
    var Cogl = imports.gi.Cogl;
    var GLib = imports.gi.GLib;
    var GObject = imports.gi.GObject;

    if (!Cinnamon || typeof Cinnamon.GLSLEffect !== 'function') {
        throw new Error(
            '[snowy@shor] Cinnamon.GLSLEffect is unavailable (requires Cinnamon 6.2 or newer).'
        );
    }

    if (!_SnowGLSLEffectClass) {
        var fragHook = (Cinnamon.SnippetHook && Cinnamon.SnippetHook.FRAGMENT !== undefined)
            ? Cinnamon.SnippetHook.FRAGMENT
            : Cogl.SnippetHook.FRAGMENT;

        // Unique GTypeName prevents registration collisions on Looking Glass hot-reload
        var uniqueTypeName = 'SnowyGLSLEffect_' + GLib.get_monotonic_time();

        _SnowGLSLEffectClass = GObject.registerClass(
            {
                GTypeName: uniqueTypeName
            },
            class SnowyGLSLEffect extends Cinnamon.GLSLEffect {
                _init() {
                    super._init();
                    this._locs = null;
                    this._lookupRetries = 0;
                    this._pipelineFailed = false;

                    // Pre-allocated uniform scratch buffers (zero per-frame JS array allocations)
                    this._buf1 = [0.0];
                    this._buf2 = [0.0, 0.0];
                    this._buf3 = [0.0, 0.0, 0.0];
                    this._buf4 = [0.0, 0.0, 0.0, 0.0];

                    // Cached static uniforms (re-uploaded after pipeline rebuild or config/resize change)
                    this._staticDirty = true;
                    this._staticResW = 1920.0;
                    this._staticResH = 1080.0;
                    this._staticParams = [1.0, 1.0, 0.9, 0.85];
                    this._staticTint = [0.95, 0.97, 1.0];

                    // Dirty-check state for rarely changing dynamic uniforms
                    this._lastMouseX = NaN;
                    this._lastMouseY = NaN;
                    this._lastMouseVx = NaN;
                    this._lastMouseVy = NaN;
                    this._lastAccum = NaN;
                    this._lastGroundY = NaN;
                }

                vfunc_build_pipeline() {
                    // is_replace = true avoids sampling the dummy actor texture completely
                    this.add_glsl_snippet(
                        fragHook,
                        SHADER_DECLARATIONS,
                        SHADER_BODY,
                        true
                    );
                    this._locs = null;
                    this._lookupRetries = 0;
                    this._pipelineFailed = false;
                    this._staticDirty = true;
                    this._lastMouseX = NaN;
                    this._lastAccum = NaN;
                }

                _ensureLocations() {
                    if (this._locs !== null) {
                        return true;
                    }
                    if (this._pipelineFailed) {
                        return false;
                    }
                    var locs = {
                        resolution: this.get_uniform_location('u_resolution'),
                        time: this.get_uniform_location('u_time'),
                        windOffset: this.get_uniform_location('u_wind_offset'),
                        windTilt: this.get_uniform_location('u_wind_tilt'),
                        mouse: this.get_uniform_location('u_mouse'),
                        mouseVel: this.get_uniform_location('u_mouse_vel'),
                        params: this.get_uniform_location('u_params'),
                        accum: this.get_uniform_location('u_accum'),
                        tint: this.get_uniform_location('u_tint')
                    };
                    if (locs.time >= 0 && locs.resolution >= 0) {
                        this._locs = locs;
                        this._staticDirty = true;
                        return true;
                    }
                    this._lookupRetries++;
                    if (this._lookupRetries >= MAX_UNIFORM_LOOKUP_RETRIES) {
                        this._pipelineFailed = true;
                        global.logError('[snowy@shor] GLSL shader uniform lookup failed; pausing effect repaints.');
                    }
                    return false;
                }

                isFailed() {
                    return this._pipelineFailed;
                }

                setStaticUniforms(width, height, density, flakeSize, opacity, cursorStr, tint) {
                    this._staticResW = width;
                    this._staticResH = height;
                    this._staticParams[0] = density;
                    this._staticParams[1] = flakeSize;
                    this._staticParams[2] = opacity;
                    this._staticParams[3] = cursorStr;
                    this._staticTint[0] = tint[0];
                    this._staticTint[1] = tint[1];
                    this._staticTint[2] = tint[2];
                    this._staticDirty = true;
                }

                updateDynamicUniforms(time, windOffset, windTilt, mx, my, mvx, mvy, accum, groundY) {
                    if (!this._ensureLocations()) {
                        if (!this._pipelineFailed) {
                            this.queue_repaint();
                        }
                        return;
                    }

                    var l = this._locs;
                    var b1 = this._buf1;
                    var b2 = this._buf2;

                    if (this._staticDirty) {
                        if (l.resolution >= 0) {
                            b2[0] = this._staticResW;
                            b2[1] = this._staticResH;
                            this.set_uniform_float(l.resolution, 2, b2);
                        }
                        if (l.params >= 0) {
                            this.set_uniform_float(l.params, 4, this._staticParams);
                        }
                        if (l.tint >= 0) {
                            this.set_uniform_float(l.tint, 3, this._staticTint);
                        }
                        this._staticDirty = false;
                    }

                    if (l.time >= 0) {
                        b1[0] = time;
                        this.set_uniform_float(l.time, 1, b1);
                    }
                    if (l.windOffset >= 0) {
                        b1[0] = windOffset;
                        this.set_uniform_float(l.windOffset, 1, b1);
                    }
                    if (l.windTilt >= 0) {
                        b1[0] = windTilt;
                        this.set_uniform_float(l.windTilt, 1, b1);
                    }

                    if (l.mouse >= 0 && (mx !== this._lastMouseX || my !== this._lastMouseY)) {
                        this._lastMouseX = mx;
                        this._lastMouseY = my;
                        b2[0] = mx;
                        b2[1] = my;
                        this.set_uniform_float(l.mouse, 2, b2);
                    }

                    if (l.mouseVel >= 0 && (mvx !== this._lastMouseVx || mvy !== this._lastMouseVy)) {
                        this._lastMouseVx = mvx;
                        this._lastMouseVy = mvy;
                        b2[0] = mvx;
                        b2[1] = mvy;
                        this.set_uniform_float(l.mouseVel, 2, b2);
                    }

                    if (l.accum >= 0 && (accum !== this._lastAccum || groundY !== this._lastGroundY)) {
                        this._lastAccum = accum;
                        this._lastGroundY = groundY;
                        b2[0] = accum;
                        b2[1] = groundY;
                        this.set_uniform_float(l.accum, 2, b2);
                    }

                    this.queue_repaint();
                }
            }
        );
    }

    return new _SnowGLSLEffectClass();
}
