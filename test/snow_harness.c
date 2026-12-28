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
#include <string.h>
#include <math.h>
#include <time.h>

#include <X11/Xlib.h>
#include <GL/gl.h>
#include <GL/glext.h>
#include <GL/glx.h>
#include <cairo/cairo.h>

typedef GLXContext (*glXCreateContextAttribsARBProc)(Display*, GLXFBConfig, GLXContext, Bool, const int*);

static double now_seconds(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec * 1e-9;
}

static char *read_entire_file(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "Failed to open %s\n", path);
        return NULL;
    }
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *buf = (char *)malloc((size_t)sz + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    if (fread(buf, 1, (size_t)sz, f) != (size_t)sz) {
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
    glShaderSource(sh, 1, &src, NULL);
    glCompileShader(sh);
    GLint ok = 0;
    glGetShaderiv(sh, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[4096];
        glGetShaderInfoLog(sh, sizeof(log), NULL, log);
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

static void write_composited_png(const char *path, int w, int h, const unsigned char *rgba, float groundY) {
    cairo_surface_t *surf = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, w, h);
    unsigned char *dst = cairo_image_surface_get_data(surf);
    int stride = cairo_image_surface_get_stride(surf);

    for (int y = 0; y < h; y++) {
        /* OpenGL glReadPixels is bottom-up, while Cogl/screen is top-down */
        int gl_y = h - 1 - y;
        float ny = (float)y / (float)(h - 1);
        const unsigned char *src_row = rgba + (size_t)gl_y * (size_t)w * 4;
        unsigned char *dst_row = dst + (size_t)y * (size_t)stride;

        for (int x = 0; x < w; x++) {
            float nx = (float)x / (float)(w - 1);

            /* Nord winter night sky + subtle pine mountain silhouette wallpaper */
            float bg_r = 18.0f + 22.0f * (1.0f - ny) + 12.0f * expf(-((nx - 0.65f)*(nx - 0.65f) + (ny - 0.25f)*(ny - 0.25f)) * 7.0f);
            float bg_g = 24.0f + 28.0f * (1.0f - ny) + 18.0f * expf(-((nx - 0.65f)*(nx - 0.65f) + (ny - 0.25f)*(ny - 0.25f)) * 7.0f);
            float bg_b = 36.0f + 38.0f * (1.0f - ny) + 26.0f * expf(-((nx - 0.65f)*(nx - 0.65f) + (ny - 0.25f)*(ny - 0.25f)) * 7.0f);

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
            float sr = (float)src_row[x * 4 + 0];
            float sg = (float)src_row[x * 4 + 1];
            float sb = (float)src_row[x * 4 + 2];
            float sa = (float)src_row[x * 4 + 3] / 255.0f;

            float out_r = sr + bg_r * (1.0f - sa);
            float out_g = sg + bg_g * (1.0f - sa);
            float out_b = sb + bg_b * (1.0f - sa);

            if (out_r > 255.0f) out_r = 255.0f;
            if (out_g > 255.0f) out_g = 255.0f;
            if (out_b > 255.0f) out_b = 255.0f;

            /* Cairo ARGB32 on little-endian x86_64 is BGRA */
            dst_row[x * 4 + 0] = (unsigned char)out_b;
            dst_row[x * 4 + 1] = (unsigned char)out_g;
            dst_row[x * 4 + 2] = (unsigned char)out_r;
            dst_row[x * 4 + 3] = 255;
        }
    }

    cairo_surface_mark_dirty(surf);
    cairo_status_t st = cairo_surface_write_to_png(surf, path);
    if (st != CAIRO_STATUS_SUCCESS) {
        fprintf(stderr, "Failed writing PNG %s: %s\n", path, cairo_status_to_string(st));
    } else {
        printf("[SAVED] %s (%dx%d)\n", path, w, h);
    }
    cairo_surface_destroy(surf);
}

static int run_resolution_bench(
    GLuint prog,
    GLuint vao,
    int w,
    int h,
    float groundY,
    int frames,
    const char *png_out
) {
    GLuint fbo = 0, tex = 0;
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
        return 1;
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

    glUniform2f(loc_res, (float)w, (float)h);
    glUniform4f(loc_params, 1.0f, 1.0f, 0.90f, 0.85f);
    glUniform2f(loc_accum, 0.85f, groundY);
    glUniform3f(loc_tint, 0.95f, 0.97f, 1.00f);

    /* Warmup frames */
    for (int i = 0; i < 15; i++) {
        float t = 12.0f + i * (1.0f / 180.0f);
        glUniform1f(loc_time, t);
        glUniform1f(loc_wind_off, t * 0.22f);
        glUniform1f(loc_wind_tilt, 0.35f);
        glUniform2f(loc_mouse, 0.62f, 0.44f);
        glUniform2f(loc_mouse_vel, 1.1f, -0.35f);
        glDrawArrays(GL_TRIANGLES, 0, 3);
    }
    glFinish();

    /* Timed GPU benchmark */
    double t0 = now_seconds();
    for (int i = 0; i < frames; i++) {
        float t = 18.5f + i * (1.0f / 180.0f);
        glUniform1f(loc_time, t);
        glUniform1f(loc_wind_off, t * 0.22f);
        glUniform1f(loc_wind_tilt, 0.35f);
        glUniform2f(loc_mouse, 0.62f, 0.44f);
        glUniform2f(loc_mouse_vel, 1.1f, -0.35f);
        glDrawArrays(GL_TRIANGLES, 0, 3);
    }
    glFinish();
    double elapsed = now_seconds() - t0;
    double ms_per_frame = (elapsed * 1000.0) / (double)frames;
    double max_fps = (double)frames / elapsed;

    printf("[BENCH] %dx%d (%d frames): %.3f ms/frame  (~%.1f FPS GPU throughput)\n",
           w, h, frames, ms_per_frame, max_fps);

    /* Verify non-empty alpha coverage and valid premultiplied invariant */
    unsigned char *pixels = (unsigned char *)malloc((size_t)w * (size_t)h * 4);
    glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, pixels);

    long long nonzero_alpha = 0;
    long long premul_violations = 0;
    double alpha_sum = 0.0;
    size_t total_px = (size_t)w * (size_t)h;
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
        free(pixels);
        return 1;
    }
    if (coverage_pct < 0.5 || coverage_pct > 55.0) {
        fprintf(stderr, "WARNING: Unexpected snow coverage %.2f%%\n", coverage_pct);
    }

    if (png_out) {
        write_composited_png(png_out, w, h, pixels, groundY);
    }

    free(pixels);
    glDeleteTextures(1, &tex);
    glDeleteFramebuffers(1, &fbo);
    return 0;
}

int main(int argc, char **argv) {
    const char *frag_path = (argc > 1) ? argv[1] : "test/out/snowy_330.frag";
    const char *png_1440 = (argc > 2) ? argv[2] : "test/out/preview_1440p.png";
    const char *png_1080 = (argc > 3) ? argv[3] : "test/out/preview_1080p.png";

    Display *dpy = XOpenDisplay(NULL);
    if (!dpy) {
        fprintf(stderr, "Could not open X11 display\n");
        return 1;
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
    GLXFBConfig *fbc = glXChooseFBConfig(dpy, DefaultScreen(dpy), fb_attribs, &nfb);
    if (!fbc || nfb == 0) {
        fprintf(stderr, "glXChooseFBConfig failed\n");
        return 1;
    }

    int pb_attribs[] = { GLX_PBUFFER_WIDTH, 16, GLX_PBUFFER_HEIGHT, 16, None };
    GLXPbuffer pbuf = glXCreatePbuffer(dpy, fbc[0], pb_attribs);

    glXCreateContextAttribsARBProc createCtx =
        (glXCreateContextAttribsARBProc)glXGetProcAddressARB((const GLubyte *)"glXCreateContextAttribsARB");

    GLXContext ctx = NULL;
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
        return 1;
    }

    if (!glXMakeCurrent(dpy, pbuf, ctx)) {
        fprintf(stderr, "glXMakeCurrent failed\n");
        return 1;
    }

    printf("[GPU] Renderer: %s\n", (const char *)glGetString(GL_RENDERER));
    printf("[GPU] Vendor:   %s\n", (const char *)glGetString(GL_VENDOR));
    printf("[GPU] OpenGL:   %s\n", (const char *)glGetString(GL_VERSION));

    char *frag_src = read_entire_file(frag_path);
    if (!frag_src) {
        return 1;
    }

    GLuint vs = compile_shader(GL_VERTEX_SHADER, VERT_SRC_330, "vertex");
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, frag_src, "snowy_fragment");
    free(frag_src);
    if (!vs || !fs) {
        return 1;
    }

    GLuint prog = glCreateProgram();
    glAttachShader(prog, vs);
    glAttachShader(prog, fs);
    glLinkProgram(prog);
    GLint linked = 0;
    glGetProgramiv(prog, GL_LINK_STATUS, &linked);
    if (!linked) {
        char log[4096];
        glGetProgramInfoLog(prog, sizeof(log), NULL, log);
        fprintf(stderr, "Program link error:\n%s\n", log);
        return 1;
    }
    glDeleteShader(vs);
    glDeleteShader(fs);

    GLuint vao = 0;
    glGenVertexArrays(1, &vao);

    int rc = 0;
    /* Primary monitor: 2560x1440 with 40px Cinnamon bottom panel (groundY = 1400/1440 = 0.9722) */
    rc |= run_resolution_bench(prog, vao, 2560, 1440, 1400.0f / 1440.0f, 300, png_1440);
    /* Secondary monitor: 1920x1080 with no bottom panel (groundY = 1.0) */
    rc |= run_resolution_bench(prog, vao, 1920, 1080, 1.0f, 300, png_1080);

    glDeleteVertexArrays(1, &vao);
    glDeleteProgram(prog);
    glXMakeCurrent(dpy, None, NULL);
    glXDestroyContext(dpy, ctx);
    glXDestroyPbuffer(dpy, pbuf);
    XFree(fbc);
    XCloseDisplay(dpy);

    return rc;
}
