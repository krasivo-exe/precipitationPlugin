#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -eq 0 ]]; then
    echo "Error: Do not run this uninstaller as root." >&2
    exit 1
fi

if [[ -z "${HOME:-}" || ! -d "${HOME}" ]]; then
    echo "Error: HOME directory is unset or invalid." >&2
    exit 1
fi

UUID="snowy@shor"
DEST_DIR="${HOME}/.local/share/cinnamon/extensions/${UUID}"

if command -v python3 >/dev/null 2>&1; then
    python3 - "${UUID}" <<'PY' || echo "Note: Skipped org.cinnamon Gio.Settings update (no active D-Bus session or schema)." >&2
import sys
from gi.repository import Gio

uuid = sys.argv[1]
source = Gio.SettingsSchemaSource.get_default()
if not source or not source.lookup("org.cinnamon", True):
    sys.exit(1)
settings = Gio.Settings.new("org.cinnamon")
items = list(settings.get_strv("enabled-extensions"))
new_items = [x for x in items if x != uuid]
if new_items != items:
    settings.set_strv("enabled-extensions", new_items)
    Gio.Settings.sync()
    print(f"Removed {uuid} from org.cinnamon enabled-extensions.")
PY
fi

if [[ -L "${DEST_DIR}" ]]; then
    rm -f -- "${DEST_DIR}"
    echo "Removed symlink ${DEST_DIR}."
elif [[ -e "${DEST_DIR}" ]]; then
    rm -rf -- "${DEST_DIR}"
    echo "Removed ${DEST_DIR}."
else
    echo "Nothing installed at ${DEST_DIR}."
fi

echo "Done. Reload Cinnamon (Alt+F2 -> r -> Enter) if needed."
