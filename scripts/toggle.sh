#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -eq 0 ]]; then
    echo "Error: Do not run as root." >&2
    exit 1
fi

if [[ -z "${HOME:-}" || ! -d "${HOME}" ]]; then
    echo "Error: HOME directory is unset or invalid." >&2
    exit 1
fi

UUID="snowy@shor"
ACTION="toggle"

for arg in "$@"; do
    case "$arg" in
        --toggle)    ACTION="toggle" ;;
        --snow)      ACTION="snow" ;;
        --rain)      ACTION="rain" ;;
        --drizzle)   ACTION="drizzle" ;;
        --off)       ACTION="off" ;;
        --cycle)     ACTION="cycle" ;;
        --extension) ACTION="extension" ;;
        -h|--help)
            echo "Usage: $0 [--toggle|--snow|--rain|--drizzle|--off|--cycle|--extension]"
            echo "  --toggle     Toggle weather on/off live (default)"
            echo "  --snow       Switch live to Snow mode"
            echo "  --rain       Switch live to Rain mode"
            echo "  --drizzle    Switch live to Drizzle & Mist mode"
            echo "  --off        Pause weather live"
            echo "  --cycle      Cycle Snow -> Rain -> Drizzle -> Off live"
            echo "  --extension  Enable or disable the Cinnamon extension itself"
            exit 0
            ;;
        *)
            echo "Unknown option: $arg" >&2
            exit 1
            ;;
    esac
done

if ! command -v python3 >/dev/null 2>&1; then
    echo "Error: python3 is required for scripts/toggle.sh" >&2
    exit 1
fi

python3 - "${UUID}" "${ACTION}" "${HOME}" <<'PY'
import json
import os
import sys
import tempfile

uuid, action, home = sys.argv[1], sys.argv[2], sys.argv[3]


def toggle_extension_enabled(force_enable=False):
    from gi.repository import Gio
    source = Gio.SettingsSchemaSource.get_default()
    if not source or not source.lookup("org.cinnamon", True):
        raise RuntimeError("org.cinnamon GSettings schema not found")
    settings = Gio.Settings.new("org.cinnamon")
    items = list(settings.get_strv("enabled-extensions"))
    if force_enable:
        if uuid not in items:
            items.append(uuid)
            settings.set_strv("enabled-extensions", items)
            Gio.Settings.sync()
        return True
    if uuid in items:
        items = [x for x in items if x != uuid]
        settings.set_strv("enabled-extensions", items)
        Gio.Settings.sync()
        return False
    items.append(uuid)
    settings.set_strv("enabled-extensions", items)
    Gio.Settings.sync()
    return True


if action == "extension":
    now_on = toggle_extension_enabled(force_enable=False)
    print(f"{uuid}: extension {'ENABLED' if now_on else 'DISABLED'}")
    sys.exit(0)

# Live update Cinnamon's ExtensionSettings JSON (ExtensionSettings monitors this file via Gio.FileMonitor)
spice_cfg = os.path.join(home, ".config", "cinnamon", "spices", uuid, f"{uuid}.json")
if not os.path.isfile(spice_cfg):
    # Extension hasn't created its config yet; fall back to toggling the extension itself
    now_on = toggle_extension_enabled(force_enable=(action in ("snow", "rain", "drizzle")))
    print(f"{uuid}: config not yet initialized; extension {'ENABLED' if now_on else 'DISABLED'}")
    sys.exit(0)

with open(spice_cfg, "r", encoding="utf-8") as f:
    data = json.load(f)


def get_val(key, default):
    entry = data.get(key)
    if isinstance(entry, dict) and "value" in entry:
        return entry["value"]
    return default


def set_val(key, value):
    if key in data and isinstance(data[key], dict):
        data[key]["value"] = value
    else:
        data[key] = {"value": value}


cur_enabled = bool(get_val("weather-enabled", True))
cur_mode = str(get_val("weather-mode", "snow"))

if action == "toggle":
    next_enabled = not cur_enabled
    next_mode = cur_mode
elif action == "snow":
    next_enabled = True
    next_mode = "snow"
elif action == "rain":
    next_enabled = True
    next_mode = "rain"
elif action == "drizzle":
    next_enabled = True
    next_mode = "drizzle"
elif action == "off":
    next_enabled = False
    next_mode = cur_mode
elif action == "cycle":
    if not cur_enabled:
        next_enabled, next_mode = True, "snow"
    elif cur_mode == "snow":
        next_enabled, next_mode = True, "rain"
    elif cur_mode == "rain":
        next_enabled, next_mode = True, "drizzle"
    else:
        next_enabled, next_mode = False, cur_mode
else:
    raise RuntimeError(f"Unexpected action: {action}")

set_val("weather-mode", next_mode)
set_val("weather-enabled", next_enabled)

# Atomic write so Gio.FileMonitor never observes a partial JSON file
cfg_dir = os.path.dirname(spice_cfg)
fd, tmp_path = tempfile.mkstemp(prefix=".snowy-cfg-", dir=cfg_dir)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as tf:
        json.dump(data, tf, indent=4)
        tf.write("\n")
    os.replace(tmp_path, spice_cfg)
finally:
    if os.path.exists(tmp_path):
        os.unlink(tmp_path)

if next_enabled:
    try:
        toggle_extension_enabled(force_enable=True)
    except Exception:
        pass
    print(f"{uuid}: ON ({next_mode})")
else:
    print(f"{uuid}: OFF")
PY
