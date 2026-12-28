#!/usr/bin/env bash
set -euo pipefail

UUID="snowy@shor"
DEST_DIR="${HOME}/.local/share/cinnamon/extensions/${UUID}"

if command -v gsettings >/dev/null 2>&1; then
    CURRENT="$(gsettings get org.cinnamon enabled-extensions)"
    if [[ "${CURRENT}" == *"'${UUID}'"* ]]; then
        UPDATED="$(python3 -c "
import ast, sys
items = ast.literal_eval(sys.argv[1]) if sys.argv[1] != '@as []' else []
items = [x for x in items if x != sys.argv[2]]
print(items)
" "${CURRENT}" "${UUID}")"
        gsettings set org.cinnamon enabled-extensions "${UPDATED}"
        echo "Removed ${UUID} from org.cinnamon enabled-extensions."
    fi
fi

if [[ -L "${DEST_DIR}" || -d "${DEST_DIR}" ]]; then
    rm -rf "${DEST_DIR}"
    echo "Removed ${DEST_DIR}."
else
    echo "Nothing installed at ${DEST_DIR}."
fi

echo "Done. Reload Cinnamon (Alt+F2 -> r -> Enter) if needed."
