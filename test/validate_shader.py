#!/usr/bin/env python3
"""
Extracts SHADER_DECLARATIONS and SHADER_BODY verbatim from snowy@shor/shader.js,
validates metadata.json, CJS module exports, GLSL smoothstep edge ordering,
and compiles the shader across GLSL 1.20 (Cogl desktop), GLSL ES 1.00 (Cogl GLES),
and GLSL 3.30 Core via glslangValidator.
"""

import json
import os
import re
import shutil
import subprocess
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXT_DIR = os.path.join(REPO_ROOT, "snowy@shor")
OUT_DIR = os.path.join(REPO_ROOT, "test", "out")


def require(cond: bool, msg: str) -> None:
    if not cond:
        raise RuntimeError(msg)


def extract_js_string_array(js_text: str, var_name: str) -> str:
    pattern = rf"var\s+{re.escape(var_name)}\s*=\s*\[(.*?)\]\.join\('\\n'\);"
    match = re.search(pattern, js_text, re.DOTALL)
    require(match is not None, f"Could not find {var_name} array in shader.js")
    body = match.group(1)
    lines = []
    # Quote-aware regex so apostrophes inside trailing JS comments are not swallowed
    line_re = re.compile(r"^'((?:[^'\\]|\\.)*)'\s*,?(?:\s*//.*)?$")
    for raw_line in body.splitlines():
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        m = line_re.match(raw_line)
        require(m is not None, f"Unexpected shader line format: {raw_line}")
        lines.append(m.group(1).replace("\\'", "'").replace("\\\\", "\\"))
    return "\n".join(lines)


def check_smoothstep_edges(glsl_src: str) -> None:
    """Catch GLSL spec UB: smoothstep(edge0, edge1, x) where numeric edge0 >= edge1."""
    pat = re.compile(r"smoothstep\(\s*([+-]?[0-9]+(?:\.[0-9]+)?)\s*,\s*([+-]?[0-9]+(?:\.[0-9]+)?)\s*,")
    for m in pat.finditer(glsl_src):
        e0 = float(m.group(1))
        e1 = float(m.group(2))
        require(e0 < e1, f"GLSL UB: smoothstep({e0}, {e1}, ...) has edge0 >= edge1")

    # Also catch smoothstep(1.0, <ident>, ...) pattern specifically
    inv_pat = re.compile(r"smoothstep\(\s*1\.0\s*,\s*[a-zA-Z_]")
    require(inv_pat.search(glsl_src) is None, "GLSL UB: smoothstep(1.0, var, ...) likely has edge0 >= edge1")
    print("[PASS] GLSL smoothstep edge-order spec check passed")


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


def build_cogl_gles100_shader(decls: str, body: str) -> str:
    return (
        "#version 100\n"
        "precision highp float;\n"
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
    for req in ("uuid", "name", "description", "version", "cinnamon-version"):
        require(req in meta, f"metadata.json missing required key: {req}")
    require(meta["uuid"] == "snowy@shor", f"Unexpected uuid: {meta['uuid']}")
    versions = meta["cinnamon-version"]
    require("6.2" in versions and "6.6" in versions, "metadata.json must support Cinnamon 6.2-6.6")
    require("6.0" not in versions, "metadata.json should require >= 6.2 for leak-free Cinnamon.GLSLEffect")
    print(f"[PASS] metadata.json valid (UUID snowy@shor, v{meta['version']}, Cinnamon {', '.join(versions)})")


def check_cjs_exports() -> None:
    checks = [
        ("config.js", ["DEFAULT_CONFIG", "parseColorTint", "getConfig"]),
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
            require(
                re.search(pat, src, re.MULTILINE) is not None,
                f"{fname}: exported symbol '{sym}' must use `var` or `function` for Cinnamon CJS",
            )
        require(
            re.search(r"^\s*import\s+.+\s+from\s+", src, re.MULTILINE) is None,
            f"{fname}: ESM import syntax is incompatible with Cinnamon CJS",
        )
        require(
            "imports.searchPath.unshift" not in src,
            f"{fname}: must not prepend to global imports.searchPath",
        )
    print("[PASS] Cinnamon CJS module exports & static safety checks passed")


def validate_settings_schema() -> None:
    schema_path = os.path.join(EXT_DIR, "settings-schema.json")
    require(os.path.isfile(schema_path), "settings-schema.json is missing")
    with open(schema_path, "r", encoding="utf-8") as f:
        schema = json.load(f)

    layout = schema.get("layout")
    require(isinstance(layout, dict) and layout.get("type") == "layout", "settings-schema.json missing layout")
    pages = layout.get("pages", [])
    require(len(pages) >= 1, "settings-schema.json layout must have at least one page")

    valid_types = {"switch", "combobox", "scale", "colorchooser", "keybinding", "spinbutton", "entry", "header", "label"}
    referenced_keys = set()
    for page_id in pages:
        page = layout.get(page_id)
        require(isinstance(page, dict) and page.get("type") == "page", f"Invalid layout page: {page_id}")
        for sec_id in page.get("sections", []):
            sec = layout.get(sec_id)
            require(isinstance(sec, dict) and sec.get("type") == "section", f"Invalid layout section: {sec_id}")
            for k in sec.get("keys", []):
                require(k in schema, f"Layout section '{sec_id}' references missing key '{k}'")
                referenced_keys.add(k)
                entry = schema[k]
                require(entry.get("type") in valid_types, f"Key '{k}' has invalid widget type: {entry.get('type')}")
                require("default" in entry, f"Key '{k}' is missing a default value")
                if entry["type"] == "combobox":
                    opts = entry.get("options", {})
                    require(entry["default"] in opts.values(), f"Combobox '{k}' default not in options")
                if entry["type"] == "scale":
                    require(entry["min"] <= entry["default"] <= entry["max"], f"Scale '{k}' default out of [min, max]")
                if "dependency" in entry:
                    dep = entry["dependency"].lstrip("!").split("=")[0]
                    require(dep in schema, f"Key '{k}' depends on unknown key '{dep}'")

    for k in schema:
        if k != "layout":
            require(k in referenced_keys, f"Orphan key '{k}' in settings-schema.json not referenced in layout")

    print(f"[PASS] settings-schema.json valid ({len(pages)} pages, {len(referenced_keys)} bound controls)")


def main() -> int:
    os.makedirs(OUT_DIR, exist_ok=True)
    validate_metadata()
    validate_settings_schema()
    check_cjs_exports()

    validator = shutil.which("glslangValidator")
    require(validator is not None, "glslangValidator not found in PATH")

    shader_js_path = os.path.join(EXT_DIR, "shader.js")
    with open(shader_js_path, "r", encoding="utf-8") as f:
        shader_js = f.read()

    decls = extract_js_string_array(shader_js, "SHADER_DECLARATIONS")
    body = extract_js_string_array(shader_js, "SHADER_BODY")
    check_smoothstep_edges(decls + "\n" + body)

    targets = [
        ("GLSL 1.20 (Cogl Desktop)", os.path.join(OUT_DIR, "snowy_120.frag"), build_cogl_glsl120_shader(decls, body)),
        ("GLSL ES 1.00 (Cogl GLES)", os.path.join(OUT_DIR, "snowy_es100.frag"), build_cogl_gles100_shader(decls, body)),
        ("GLSL 3.30 Core",           os.path.join(OUT_DIR, "snowy_330.frag"), build_glsl330_shader(decls, body)),
    ]

    for label, path, src in targets:
        with open(path, "w", encoding="utf-8") as f:
            f.write(src)
        res = subprocess.run(
            [validator, path],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if res.returncode != 0:
            print(f"[FAIL] {label} validation failed:\n{res.stdout}\n{res.stderr}", file=sys.stderr)
            return 1
        print(f"[PASS] glslangValidator {label}: 0 errors")

    print(f"Extracted shaders written to {OUT_DIR}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"[FAIL] {exc}", file=sys.stderr)
        sys.exit(1)
