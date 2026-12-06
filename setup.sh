#!/bin/bash
# Download ECDICT and build the lookup database (about 62 MB) where the plugin expects it.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
dest="${XDG_DATA_HOME:-$HOME/.local/share}/omarchy-force-lookup"
mkdir -p "$dest"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
curl -L --fail -o "$tmp/ecdict.csv" https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv
python3 "$here/build_dict.py" "$tmp/ecdict.csv" "$dest/dict.sqlite"
echo "Dictionary ready: $dest/dict.sqlite"
