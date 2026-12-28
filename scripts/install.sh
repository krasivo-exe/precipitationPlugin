#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -eq 0 ]]; then
    echo "Error: Do not run this installer as root (Cinnamon extensions install into your user home)." >&2
    exit 1
fi

if [[ -z "${HOME:-}" || ! -d "${HOME}" ]]; then
    echo "Error: HOME directory is unset or invalid." >&2
    exit 1
fi

UUID="snowy@shor"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
SRC_DIR="${REPO_DIR}/${UUID}"
EXT_ROOT="${HOME}/.local/share/cinnamon/extensions"
DEST_DIR="${EXT_ROOT}/${UUID}"

# Default to safe isolated copy; pass --link explicitly for active development
MODE="copy"
ENABLE_NOW=false

for arg in "$@"; do
    case "$arg" in
        --copy)   MODE="copy" ;;
        --link)   MODE="symlink" ;;
        --enable) ENABLE_NOW=true ;;
        -h|--help)
            echo "Usage: $0 [--copy|--link] [--enable]"
            echo "  --copy    Copy ${UUID} into ${EXT_ROOT} (default, safest)"
            echo "  --link    Symlink ${UUID} into ${EXT_ROOT} (dev mode)"
            echo "  --enable  Add ${UUID} to Cinnamon's enabled-extensions via Gio.Settings"
            exit 0
            ;;
        *)
            echo "Unknown option: $arg" >&2
            exit 1
            ;;
    esac
done

if [[ ! -d "${SRC_DIR}" ]]; then
    echo "Error: Extension source directory not found: ${SRC_DIR}" >&2
    exit 1
fi

# Prevent accidental self-deletion if SRC_DIR and DEST_DIR resolve to the same path
if command -v realpath >/dev/null 2>&1; then
    SRC_REAL="$(realpath -m -- "${SRC_DIR}")"
    DEST_REAL="$(realpath -m -- "${DEST_DIR}")"
    if [[ "${SRC_REAL}" == "${DEST_REAL}" ]]; then
        echo "Error: Source and destination resolve to the same path (${SRC_REAL})." >&2
        exit 1
    fi
fi

if command -v cinnamon >/dev/null 2>&1; then
    CINN_VER="$(cinnamon --version 2>/dev/null || echo 'unknown')"
    echo "Detected: ${CINN_VER}"
else
    echo "Note: 'cinnamon' CLI not in PATH (run this script from your host terminal, not Flatpak)."
fi

mkdir -p -- "${EXT_ROOT}"

if [[ -L "${DEST_DIR}" ]]; then
    echo "Removing existing symlink at ${DEST_DIR}..."
    rm -f -- "${DEST_DIR}"
elif [[ -e "${DEST_DIR}" ]]; then
    echo "Removing existing installation at ${DEST_DIR}..."
    rm -rf -- "${DEST_DIR}"
fi

if [[ "${MODE}" == "symlink" ]]; then
    ln -s -- "${SRC_DIR}" "${DEST_DIR}"
    echo "Symlinked ${SRC_DIR} -> ${DEST_DIR} (dev mode)"
else
    cp -a -- "${SRC_DIR}" "${DEST_DIR}"
    chmod -R go-w -- "${DEST_DIR}"
    echo "Copied ${SRC_DIR} -> ${DEST_DIR}"
fi

if [[ "${ENABLE_NOW}" == true ]]; then
    if command -v python3 >/dev/null 2>&1; then
        python3 - "${UUID}" <<'PY' || echo "Warning: Could not enable via Gio.Settings (no D-Bus session or org.cinnamon schema). Enable via System Settings -> Extensions." >&2
import sys
from gi.repository import Gio

uuid = sys.argv[1]
source = Gio.SettingsSchemaSource.get_default()
if not source or not source.lookup("org.cinnamon", True):
    sys.exit(1)
settings = Gio.Settings.new("org.cinnamon")
items = list(settings.get_strv("enabled-extensions"))
if uuid in items:
    print(f"{uuid} is already in org.cinnamon enabled-extensions.")
else:
    items.append(uuid)
    settings.set_strv("enabled-extensions", items)
    Gio.Settings.sync()
    print(f"Enabled {uuid} via Gio.Settings.")
PY
    else
        echo "Warning: python3 not found; enable '${UUID}' manually in System Settings -> Extensions." >&2
    fi
fi

echo ""
echo "Installation complete!"
echo "Next steps on your desktop:"
echo "  1. Open System Settings -> Extensions and enable 'Snowy Desktop Wallpaper'"
echo "     (or run: ./scripts/install.sh --enable)"
echo "  2. If you updated files, reload Cinnamon via Alt+F2 -> type 'r' -> Enter"
echo "  3. Check logs if needed: grep -i 'snowy@shor' ~/.xsession-errors | tail -n 20"
