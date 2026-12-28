#!/usr/bin/env bash
set -euo pipefail

UUID="snowy@shor"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SRC_DIR="${REPO_DIR}/${UUID}"
EXT_ROOT="${HOME}/.local/share/cinnamon/extensions"
DEST_DIR="${EXT_ROOT}/${UUID}"

MODE="symlink"
ENABLE_NOW=false

for arg in "$@"; do
    case "$arg" in
        --copy)   MODE="copy" ;;
        --link)   MODE="symlink" ;;
        --enable) ENABLE_NOW=true ;;
        -h|--help)
            echo "Usage: $0 [--link|--copy] [--enable]"
            echo "  --link    Symlink ${UUID} into ${EXT_ROOT} (default, great for development)"
            echo "  --copy    Copy ${UUID} into ${EXT_ROOT}"
            echo "  --enable  Add ${UUID} to Cinnamon's enabled-extensions via gsettings"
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

if command -v cinnamon >/dev/null 2>&1; then
    echo "Detected: $(cinnamon --version)"
else
    echo "Note: 'cinnamon' CLI not in PATH (run this script from your host terminal, not Flatpak)."
fi

mkdir -p "${EXT_ROOT}"

if [[ -L "${DEST_DIR}" || -d "${DEST_DIR}" ]]; then
    echo "Removing existing installation at ${DEST_DIR}..."
    rm -rf "${DEST_DIR}"
fi

if [[ "${MODE}" == "symlink" ]]; then
    ln -s "${SRC_DIR}" "${DEST_DIR}"
    echo "Symlinked ${SRC_DIR} -> ${DEST_DIR}"
else
    cp -a "${SRC_DIR}" "${DEST_DIR}"
    echo "Copied ${SRC_DIR} -> ${DEST_DIR}"
fi

if [[ "${ENABLE_NOW}" == true ]] && command -v gsettings >/dev/null 2>&1; then
    CURRENT="$(gsettings get org.cinnamon enabled-extensions)"
    if [[ "${CURRENT}" == *"'${UUID}'"* ]]; then
        echo "${UUID} is already in org.cinnamon enabled-extensions."
    elif [[ "${CURRENT}" == "@as []" || "${CURRENT}" == "[]" ]]; then
        gsettings set org.cinnamon enabled-extensions "['${UUID}']"
        echo "Enabled ${UUID} via gsettings."
    else
        UPDATED="${CURRENT%]}"
        UPDATED="${UPDATED}, '${UUID}']"
        gsettings set org.cinnamon enabled-extensions "${UPDATED}"
        echo "Enabled ${UUID} via gsettings."
    fi
fi

echo ""
echo "Installation complete!"
echo "Next steps on your desktop:"
echo "  1. Open System Settings -> Extensions and enable 'Snowy Desktop Wallpaper'"
echo "     (or run: ./scripts/install.sh --enable)"
echo "  2. If you updated files, reload Cinnamon via Alt+F2 -> type 'r' -> Enter"
echo "  3. Check logs if needed: grep -i 'snowy@shor' ~/.xsession-errors | tail -n 20"
