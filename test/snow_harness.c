/*
 * OpenGL GPU Benchmark & Visual Preview Harness for snowy@shor
 *
 * Loads the EXACT fragment shader extracted from snowy@shor/shader.js,
 * compiles and links it on the live GPU via GLX + OpenGL 3.3 Core,
 * benchmarks offscreen FBO rendering at 2560x1440 and 1920x1080,
 * and saves composited PNG previews over a Nord-inspired dark desktop wallpaper
 * (with a simulated Cinnamon panel bar) for visual inspection.
 */

#define GL_GLEXT_PROTOTYPES
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <math.h>
#include <time.h>
#include <sys/stat.h>

#include <X11/Xlib.h>
#include <GL/gl.h>
#include <GL/glext.h>
#include <GL/glx.h>
#include <cairo/cairo.h>

#define MAX_SHADER_BYTES (1024L * 1024L)

typedef GLXContext (*glXCreateContextAttribsARBProc)(Display*, GLXFBConfig, GLXContext, Bool, const int*);

static double now_seconds(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec * 1e-9;
}

static uint8_t clamp_u8(float v) {
    if (!(v > 0.0f)) {
        return 0;
    }
    if (v >= 255.0f) {
        return 255;
    }
    return (uint8_t)(v + 0.5f);
}

static char *read_entire_file(const char *path) {
    if (!path || path[0] == '\0') {
        fprintf(stderr, "Empty shader path\n");
        return NULL;
    }
    FILE *f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "Failed to open %s\n", path);
        return NULL;
    }

    struct stat st;
    if (fstat(fileno(f), &st) != 0 || !S_ISREG(st.st_mode)) {
        fprintf(stderr, "Refusing to read non-regular file: %s\n", path);
        fclose(f);
        return NULL;
    }
    if (st.st_size < 0 || st.st_size > MAX_SHADER_BYTES) {
        fprintf(stderr, "Shader file size out of bounds (%lld bytes): %s\n",
                (long long)st.st_size, path);
        fclose(f);
        return NULL;
    }

    size_t sz = (size_t)st.st_size;
    char *buf = (char *)malloc(sz + 1);
    if (!buf) {
        fprintf(stderr, "Out of memory reading %s\n", path);
        fclose(f);
        return NULL;
    }
    if (sz > 0 && fread(buf, 1, sz, f) != sz) {
        fprintf(stderr, "Short read on %s\n", path);
        free(buf);
        fclose(f);
        return NULL;
    }
    buf[sz] = '\0';
    fclose(f);
    return buf;
}

static GLuint compile_shader(GLenum type, const char *src, const char *label) {
    GLuint sh = glCreateShader(type);
    if (!sh) {
        fprintf(stderr, "glCreateShader failed (%s)\n", label);
        return 0;
    }
    glShaderSource(sh, 1, &src, NULL);
    glCompileShader(sh);
    GLint ok = 0;
    glGetShaderiv(sh, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[4096] = {0};
        glGetShaderInfoLog(sh, (GLsizei)(sizeof(log) - 1), NULL, log);
        fprintf(stderr, "Shader compile error (%s):\n%s\n", label, log);
        glDeleteShader(sh);
        return 0;
    }
    return sh;
}

static const char *VERT_SRC_330 =
    "#version 330 core\n"
    "out vec2 v_uv;\n"
    "void main() {\n"
    "    vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);\n"
    "    gl_Position = vec4(pos, 0.0, 1.0);\n"
    "    // Match Cogl UV convention: y=0 at top, y=1 at bottom\n"
    "    v_uv = vec2((pos.x + 1.0) * 0.5, 1.0 - (pos.y + 1.0) * 0.5);\n"
    "}\n";

static int write_composited_png(const char *path, int w, int h, const unsigned char *rgba, float groundY) {
    if (!path || !rgba || w <= 0 || h <= 0) {
        fprintf(stderr, "Invalid arguments to write_composited_png\n");
        return 1;
    }

    cairo_surface_t *surf = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, w, h);
    if (!surf || cairo_surface_status(surf) != CAIRO_STATUS_SUCCESS) {
        fprintf(stderr, "Failed creating Cairo image surface (%dx%d)\n", w, h);
        if (surf) cairo_surface_destroy(surf);
        return 1;
    }

    cairo_surface_flush(surf);
    unsigned char *dst = cairo_image_surface_get_data(surf);
    int stride = cairo_image_surface_get_stride(surf);
    if (!dst || stride < w * 4) {
        fprintf(stderr, "Invalid Cairo surface buffer/stride (%d)\n", stride);
        cairo_surface_destroy(surf);
        return 1;
    }

    float inv_w = (w > 1) ? (1.0f / (float)(w - 1)) : 0.0f;
    float inv_h = (h > 1) ? (1.0f / (float)(h - 1)) : 0.0f;

    for (int y = 0; y < h; y++) {
        /* OpenGL glReadPixels is bottom-up, while Cogl/screen is top-down */
        int gl_y = h - 1 - y;
        float ny = (float)y * inv_h;
        const unsigned char *src_row = rgba + (size_t)gl_y * (size_t)w * 4;
        uint32_t *dst_row = (uint32_t *)(void *)(dst + (size_t)y * (size_t)stride);

        for (int x = 0; x < w; x++) {
            float nx = (float)x * inv_w;

            /* Nord winter night sky + subtle pine mountain silhouette wallpaper */
            float glow = expf(-((nx - 0.65f)*(nx - 0.65f) + (ny - 0.25f)*(ny - 0.25f)) * 7.0f);
            float bg_r = 18.0f + 22.0f * (1.0f - ny) + 12.0f * glow;
            float bg_g = 24.0f + 28.0f * (1.0f - ny) + 18.0f * glow;
            float bg_b = 36.0f + 38.0f * (1.0f - ny) + 26.0f * glow;

            float ridge1 = 0.72f - 0.14f * sinf(nx * 4.8f + 0.4f) - 0.05f * sinf(nx * 13.0f);
            float ridge2 = 0.83f - 0.08f * sinf(nx * 6.2f + 2.1f) - 0.03f * sinf(nx * 19.0f);
            if (ny > ridge1) {
                bg_r = 24.0f; bg_g = 31.0f; bg_b = 44.0f;
            }
            if (ny > ridge2) {
                bg_r = 16.0f; bg_g = 21.0f; bg_b = 30.0f;
            }

            /* Simulated Cinnamon dark panel below groundY */
            if (groundY < 0.999f && ny >= groundY) {
                bg_r = 30.0f; bg_g = 34.0f; bg_b = 42.0f;
            }

            /* Shader outputs PREMULTIPLIED RGBA, just like Cogl! */
            size_t si = (size_t)x * 4;
            float sr = (float)src_row[si + 0];
            float sg = (float)src_row[si + 1];
            float sb = (float)src_row[si + 2];
            float sa = (float)src_row[si + 3] / 255.0f;

            uint32_t out_r = clamp_u8(sr + bg_r * (1.0f - sa));
            uint32_t out_g = clamp_u8(sg + bg_g * (1.0f - sa));
            uint32_t out_b = clamp_u8(sb + bg_b * (1.0f - sa));

            /* Portable native-endian CAIRO_FORMAT_ARGB32 packing */
            dst_row[x] = (0xFFu << 24) | (out_r << 16) | (out_g << 8) | out_b;
        }
    }

    cairo_surface_mark_dirty(surf);
    cairo_status_t st = cairo_surface_write_to_png(surf, path);
    cairo_surface_destroy(surf);

    if (st != CAIRO_STATUS_SUCCESS) {
        fprintf(stderr, "Failed writing PNG %s: %s\n", path, cairo_status_to_string(st));
        return 1;
    }
    printf("[SAVED] %s (%dx%d)\n", path, w, h);
    return 0;
}

static int run_resolution_bench(
    GLuint prog,
    GLuint vao,
    int w,
    int h,
    float modeNum,
    float accumAmt,
    float groundY,
    int frames,
    const char *png_out
) {
    int rc = 1;
    GLuint fbo = 0;
    GLuint tex = 0;
    unsigned char *pixels = NULL;

    if (w <= 0 || h <= 0 || frames <= 0) {
        fprintf(stderr, "Invalid benchmark dimensions or frame count (%dx%d, %d)\n", w, h, frames);
        return 1;
    }
    if ((size_t)w > SIZE_MAX / 4 / (size_t)h) {
        fprintf(stderr, "Framebuffer allocation overflow (%dx%d)\n", w, h);
        return 1;
    }

    glGenFramebuffers(1, &fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);

    glGenTextures(1, &tex);
    glBindTexture(GL_TEXTURE_2D, tex);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);

    if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
        fprintf(stderr, "FBO incomplete for %dx%d\n", w, h);
        goto cleanup;
    }

    glViewport(0, 0, w, h);
    glUseProgram(prog);
    glBindVertexArray(vao);

    GLint loc_res = glGetUniformLocation(prog, "u_resolution");
    GLint loc_time = glGetUniformLocation(prog, "u_time");
    GLint loc_wind_off = glGetUniformLocation(prog, "u_wind_offset");
    GLint loc_wind_tilt = glGetUniformLocation(prog, "u_wind_tilt");
    GLint loc_mouse = glGetUniformLocation(prog, "u_mouse");
    GLint loc_mouse_vel = glGetUniformLocation(prog, "u_mouse_vel");
    GLint loc_params = glGetUniformLocation(prog, "u_params");
    GLint loc_accum = glGetUniformLocation(prog, "u_accum");
    GLint loc_tint = glGetUniformLocation(prog, "u_tint");
    GLint loc_weather = glGetUniformLocation(prog, "u_weather");

    glUniform2f(loc_res, (float)w, (float)h);
    glUniform4f(loc_params, 1.0f, 1.0f, 0.95f, 0.0f);
    glUniform2f(loc_accum, accumAmt, groundY);
    if (modeNum > 0.5f) {
        glUniform3f(loc_tint, 0.81f, 0.89f, 0.97f);
    } else {
        glUniform3f(loc_tint, 0.98f, 0.99f, 1.00f);
    }
    glUniform4f(loc_weather, modeNum, 1.0f, 1.0f, 0.75f);

    /* Warmup frames */
    for (int i = 0; i < 15; i++) {
        float t = 12.0f + (float)i * (1.0f / 180.0f);
        glUniform1f(loc_time, t);
        glUniform1f(loc_wind_off, t * 0.22f);
        glUniform1f(loc_wind_tilt, 0.35f);
        glUniform2f(loc_mouse, -10.0f, -10.0f);
        glUniform2f(loc_mouse_vel, 0.0f, 0.0f);
        glDrawArrays(GL_TRIANGLES, 0, 3);
    }
    glFinish();

    /* Timed GPU benchmark */
    double t0 = now_seconds();
    for (int i = 0; i < frames; i++) {
        float t = 18.5f + (float)i * (1.0f / 180.0f);
        glUniform1f(loc_time, t);
        glUniform1f(loc_wind_off, t * 0.22f);
        glUniform1f(loc_wind_tilt, 0.35f);
        glUniform2f(loc_mouse, -10.0f, -10.0f);
        glUniform2f(loc_mouse_vel, 0.0f, 0.0f);
        glDrawArrays(GL_TRIANGLES, 0, 3);
    }
    glFinish();
    double elapsed = now_seconds() - t0;
    if (elapsed <= 0.0) {
        elapsed = 1e-9;
    }
    double ms_per_frame = (elapsed * 1000.0) / (double)frames;
    double max_fps = (double)frames / elapsed;

    const char *mode_label = (modeNum > 1.5f) ? "DRIZZLE" : ((modeNum > 0.5f) ? "RAIN" : "SNOW");
    printf("[BENCH] %s %dx%d (%d frames): %.3f ms/frame  (~%.1f FPS GPU throughput)\n",
           mode_label, w, h, frames, ms_per_frame, max_fps);

    /* Verify non-empty alpha coverage and valid premultiplied invariant */
    size_t total_px = (size_t)w * (size_t)h;
    pixels = (unsigned char *)malloc(total_px * 4);
    if (!pixels) {
        fprintf(stderr, "Out of memory allocating readback buffer (%zu bytes)\n", total_px * 4);
        goto cleanup;
    }

    glPixelStorei(GL_PACK_ALIGNMENT, 1);
    glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, pixels);

    long long nonzero_alpha = 0;
    long long premul_violations = 0;
    double alpha_sum = 0.0;
    for (size_t i = 0; i < total_px; i++) {
        unsigned char r = pixels[i * 4 + 0];
        unsigned char g = pixels[i * 4 + 1];
        unsigned char b = pixels[i * 4 + 2];
        unsigned char a = pixels[i * 4 + 3];
        if (a > 0) nonzero_alpha++;
        alpha_sum += (double)a / 255.0;
        if (r > a + 1 || g > a + 1 || b > a + 1) {
            premul_violations++;
        }
    }
    double coverage_pct = (100.0 * (double)nonzero_alpha) / (double)total_px;
    double avg_alpha_pct = (100.0 * alpha_sum) / (double)total_px;
    printf("[CHECK] %dx%d: snow coverage=%.2f%%, avg alpha=%.2f%%, premul_violations=%lld\n",
           w, h, coverage_pct, avg_alpha_pct, premul_violations);

    if (premul_violations > 0) {
        fprintf(stderr, "ERROR: Premultiplied alpha invariant violated!\n");
        goto cleanup;
    }
    if (coverage_pct < 0.5 || coverage_pct > 55.0) {
        fprintf(stderr, "WARNING: Unexpected snow coverage %.2f%%\n", coverage_pct);
    }

    if (png_out) {
        if (write_composited_png(png_out, w, h, pixels, groundY) != 0) {
            goto cleanup;
        }
    }

    rc = 0;

cleanup:
    free(pixels);
    if (tex) glDeleteTextures(1, &tex);
    if (fbo) glDeleteFramebuffers(1, &fbo);
    return rc;
}

int main(int argc, char **argv) {
    const char *frag_path = (argc > 1) ? argv[1] : "test/out/snowy_330.frag";
    const char *png_1440 = (argc > 2) ? argv[2] : "test/out/preview_1440p.png";
    const char *png_1080 = (argc > 3) ? argv[3] : "test/out/preview_1080p.png";
    const char *png_early = (argc > 4) ? argv[4] : "test/out/preview_1440p_early.png";
    const char *png_rain_1440 = (argc > 5) ? argv[5] : "test/out/preview_1440p_rain.png";
    const char *png_rain_1080 = (argc > 6) ? argv[6] : "test/out/preview_1080p_rain.png";
    const char *png_drizzle_1440 = (argc > 7) ? argv[7] : "test/out/preview_1440p_drizzle.png";
    const char *png_drizzle_1080 = (argc > 8) ? argv[8] : "test/out/preview_1080p_drizzle.png";

    int rc = 1;
    Display *dpy = NULL;
    GLXFBConfig *fbc = NULL;
    GLXPbuffer pbuf = None;
    GLXContext ctx = NULL;
    int ctx_current = 0;
    char *frag_src = NULL;
    GLuint vs = 0, fs = 0, prog = 0, vao = 0;

    dpy = XOpenDisplay(NULL);
    if (!dpy) {
        fprintf(stderr, "Could not open X11 display\n");
        goto cleanup;
    }

    int fb_attribs[] = {
        GLX_RENDER_TYPE, GLX_RGBA_BIT,
        GLX_DRAWABLE_TYPE, GLX_PBUFFER_BIT | GLX_WINDOW_BIT,
        GLX_RED_SIZE, 8,
        GLX_GREEN_SIZE, 8,
        GLX_BLUE_SIZE, 8,
        GLX_ALPHA_SIZE, 8,
        None
    };

    int nfb = 0;
    fbc = glXChooseFBConfig(dpy, DefaultScreen(dpy), fb_attribs, &nfb);
    if (!fbc || nfb == 0) {
        fprintf(stderr, "glXChooseFBConfig failed\n");
        goto cleanup;
    }

    int pb_attribs[] = { GLX_PBUFFER_WIDTH, 16, GLX_PBUFFER_HEIGHT, 16, None };
    pbuf = glXCreatePbuffer(dpy, fbc[0], pb_attribs);
    if (pbuf == None) {
        fprintf(stderr, "glXCreatePbuffer failed\n");
        goto cleanup;
    }

    glXCreateContextAttribsARBProc createCtx =
        (glXCreateContextAttribsARBProc)glXGetProcAddressARB((const GLubyte *)"glXCreateContextAttribsARB");

    if (createCtx) {
        int ctx_attribs[] = {
            GLX_CONTEXT_MAJOR_VERSION_ARB, 3,
            GLX_CONTEXT_MINOR_VERSION_ARB, 3,
            GLX_CONTEXT_PROFILE_MASK_ARB, GLX_CONTEXT_CORE_PROFILE_BIT_ARB,
            None
        };
        ctx = createCtx(dpy, fbc[0], 0, True, ctx_attribs);
    }
    if (!ctx) {
        ctx = glXCreateNewContext(dpy, fbc[0], GLX_RGBA_TYPE, 0, True);
    }
    if (!ctx) {
        fprintf(stderr, "Failed to create GLX context\n");
        goto cleanup;
    }

    if (!glXMakeCurrent(dpy, pbuf, ctx)) {
        fprintf(stderr, "glXMakeCurrent failed\n");
        goto cleanup;
    }
    ctx_current = 1;

    const char *gl_renderer = (const char *)glGetString(GL_RENDERER);
    const char *gl_vendor = (const char *)glGetString(GL_VENDOR);
    const char *gl_version = (const char *)glGetString(GL_VERSION);
    printf("[GPU] Renderer: %s\n", gl_renderer ? gl_renderer : "(unknown)");
    printf("[GPU] Vendor:   %s\n", gl_vendor ? gl_vendor : "(unknown)");
    printf("[GPU] OpenGL:   %s\n", gl_version ? gl_version : "(unknown)");

    frag_src = read_entire_file(frag_path);
    if (!frag_src) {
        goto cleanup;
    }

    vs = compile_shader(GL_VERTEX_SHADER, VERT_SRC_330, "vertex");
    fs = compile_shader(GL_FRAGMENT_SHADER, frag_src, "snowy_fragment");
    free(frag_src);
    frag_src = NULL;
    if (!vs || !fs) {
        goto cleanup;
    }

    prog = glCreateProgram();
    if (!prog) {
        fprintf(stderr, "glCreateProgram failed\n");
        goto cleanup;
    }
    glAttachShader(prog, vs);
    glAttachShader(prog, fs);
    glLinkProgram(prog);
    GLint linked = 0;
    glGetProgramiv(prog, GL_LINK_STATUS, &linked);
    if (!linked) {
        char log[4096] = {0};
        glGetProgramInfoLog(prog, (GLsizei)(sizeof(log) - 1), NULL, log);
        fprintf(stderr, "Program link error:\n%s\n", log);
        goto cleanup;
    }
    glDeleteShader(vs); vs = 0;
    glDeleteShader(fs); fs = 0;

    glGenVertexArrays(1, &vao);

    /* Snow mode benchmarks & visual checks */
    int rc1440 = run_resolution_bench(prog, vao, 2560, 1440, 0.0f, 1.0f, 1400.0f / 1440.0f, 300, png_1440);
    int rcEarly = run_resolution_bench(prog, vao, 2560, 1440, 0.0f, 0.08f, 1400.0f / 1440.0f, 10, png_early);
    int rc1080 = run_resolution_bench(prog, vao, 1920, 1080, 0.0f, 1.0f, 1.0f, 300, png_1080);

    /* Rain mode benchmarks & panel-top splash checks */
    int rcRain1440 = run_resolution_bench(prog, vao, 2560, 1440, 1.0f, 0.0f, 1400.0f / 1440.0f, 300, png_rain_1440);
    int rcRain1080 = run_resolution_bench(prog, vao, 1920, 1080, 1.0f, 0.0f, 1.0f, 300, png_rain_1080);

    /* Atmospheric Drizzle & Mist benchmarks */
    int rcDrizzle1440 = run_resolution_bench(prog, vao, 2560, 1440, 2.0f, 0.0f, 1400.0f / 1440.0f, 300, png_drizzle_1440);
    int rcDrizzle1080 = run_resolution_bench(prog, vao, 1920, 1080, 2.0f, 0.0f, 1.0f, 300, png_drizzle_1080);

    rc = (rc1440 == 0 && rcEarly == 0 && rc1080 == 0 &&
          rcRain1440 == 0 && rcRain1080 == 0 &&
          rcDrizzle1440 == 0 && rcDrizzle1080 == 0) ? 0 : 1;

cleanup:
    free(frag_src);
    if (ctx_current) {
        if (vao) glDeleteVertexArrays(1, &vao);
        if (vs) glDeleteShader(vs);
        if (fs) glDeleteShader(fs);
        if (prog) glDeleteProgram(prog);
        glXMakeCurrent(dpy, None, NULL);
    }
    if (ctx && dpy) glXDestroyContext(dpy, ctx);
    if (pbuf != None && dpy) glXDestroyPbuffer(dpy, pbuf);
    if (fbc) XFree(fbc);
    if (dpy) XCloseDisplay(dpy);

    return rc;
}
