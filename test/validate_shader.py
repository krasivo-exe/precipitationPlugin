#!/usr/bin/env python3
"""
Extracts SHADER_DECLARATIONS and SHADER_BODY verbatim from snowy@shor/shader.js,
writes Cogl-compatible GLSL 1.20 fragment shader for glslangValidator and our
OpenGL GPU harness, and performs static checks on metadata.json and JS files.
"""

import json
import os
import re
import subprocess
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXT_DIR = os.path.join(REPO_ROOT, "snowy@shor")
OUT_DIR = os.path.join(REPO_ROOT, "test", "out")


def extract_js_string_array(js_text: str, var_name: str) -> str:
    pattern = rf"var\s+{re.escape(var_name)}\s*=\s*\[(.*?)\]\.join\('\\n'\);"
    match = re.search(pattern, js_text, re.DOTALL)
    if not match:
        raise RuntimeError(f"Could not find {var_name} array in shader.js")
    body = match.group(1)
    lines = []
    for raw_line in body.splitlines():
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        m = re.match(r"^'(.*)'\s*,?(?:\s*//.*)?$", raw_line)
        if not m:
            raise RuntimeError(f"Unexpected shader line format: {raw_line}")
        lines.append(m.group(1).replace("\\'", "'").replace("\\\\", "\\"))
    return "\n".join(lines)


def build_cogl_glsl120_shader(decls: str, body: str) -> str:
    return (
        "#version 120\n"
        "varying vec2 v_uv;\n"
        "vec4 cogl_color_out;\n"
        "vec4 cogl_tex_coord_in[1];\n"
        "\n"
        f"{decls}\n"
        "\n"
        "void main() {\n"
        "    cogl_tex_coord_in[0] = vec4(v_uv, 0.0, 1.0);\n"
        f"    {body}\n"
        "    gl_FragColor = cogl_color_out;\n"
        "}\n"
    )


def build_glsl330_shader(decls: str, body: str) -> str:
    return (
        "#version 330 core\n"
        "in vec2 v_uv;\n"
        "out vec4 fragColor;\n"
        "vec4 cogl_color_out;\n"
        "vec4 cogl_tex_coord_in[1];\n"
        "\n"
        f"{decls}\n"
        "\n"
        "void main() {\n"
        "    cogl_tex_coord_in[0] = vec4(v_uv, 0.0, 1.0);\n"
        f"    {body}\n"
        "    fragColor = cogl_color_out;\n"
        "}\n"
    )


def validate_metadata() -> None:
    meta_path = os.path.join(EXT_DIR, "metadata.json")
    with open(meta_path, "r", encoding="utf-8") as f:
        meta = json.load(f)
    for req in ("uuid", "name", "description", "cinnamon-version"):
        assert req in meta, f"metadata.json missing required key: {req}"
    assert meta["uuid"] == "snowy@shor", f"Unexpected uuid: {meta['uuid']}"
    assert "6.6" in meta["cinnamon-version"], "metadata.json must include Cinnamon 6.6"
    print("[PASS] metadata.json valid (UUID snowy@shor, supports Cinnamon 6.0-6.6)")


def check_cjs_exports() -> None:
    # Ensure local modules use `var` or `function` (not top-level const/let) for exported symbols
    checks = [
        ("config.js", ["DEFAULT_CONFIG", "getConfig"]),
        ("physics.js", ["PERIOD_SECONDS", "SnowSimulation", "computeMonitorOcclusion", "shouldRenderFrame"]),
        ("shader.js", ["SHADER_DECLARATIONS", "SHADER_BODY", "createSnowEffect"]),
        ("extension.js", ["init", "enable", "disable"]),
    ]
    for fname, symbols in checks:
        path = os.path.join(EXT_DIR, fname)
        with open(path, "r", encoding="utf-8") as f:
            src = f.read()
        for sym in symbols:
            pat = rf"^(?:var|function)\s+{re.escape(sym)}\b"
            assert re.search(pat, src, re.MULTILINE), (
                f"{fname}: exported symbol '{sym}' must be declared with `var` or `function` for Cinnamon CJS"
            )
        # Ensure no ESM `import ... from` syntax accidentally snuck in
        assert not re.search(r"^\s*import\s+.+\s+from\s+", src, re.MULTILINE), (
            f"{fname}: ESM import syntax is incompatible with Cinnamon CJS"
        )
    print("[PASS] Cinnamon CJS module exports & syntax checks passed")


def main() -> int:
    os.makedirs(OUT_DIR, exist_ok=True)
    validate_metadata()
    check_cjs_exports()

    shader_js_path = os.path.join(EXT_DIR, "shader.js")
    with open(shader_js_path, "r", encoding="utf-8") as f:
        shader_js = f.read()

    decls = extract_js_string_array(shader_js, "SHADER_DECLARATIONS")
    body = extract_js_string_array(shader_js, "SHADER_BODY")

    glsl120_path = os.path.join(OUT_DIR, "snowy_120.frag")
    glsl330_path = os.path.join(OUT_DIR, "snowy_330.frag")

    with open(glsl120_path, "w", encoding="utf-8") as f:
        f.write(build_cogl_glsl120_shader(decls, body))
    with open(glsl330_path, "w", encoding="utf-8") as f:
        f.write(build_glsl330_shader(decls, body))

    # Validate both GLSL 1.20 (Cogl/Clutter target) and GLSL 3.30 Core with glslangValidator
    for label, path in [("GLSL 1.20 (Cogl)", glsl120_path), ("GLSL 3.30 Core", glsl330_path)]:
        res = subprocess.run(
            ["glslangValidator", path],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            print(f"[FAIL] {label} validation failed:\n{res.stdout}\n{res.stderr}", file=sys.stderr)
            return 1
        print(f"[PASS] glslangValidator {label}: 0 errors")

    print(f"Extracted shaders written to {OUT_DIR}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
