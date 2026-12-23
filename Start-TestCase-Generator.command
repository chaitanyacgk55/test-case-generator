#!/bin/bash
# Tester release, macOS: starts the SAP Cloud ALM Test Case Generator on this Mac and opens it in the
# browser. It listens on 127.0.0.1 only, on the first free port from 8080. Close this window to stop
# it. The model settings come from .env beside this file: the first start makes it from .env.example
# and opens it in TextEdit. The application is in testcase-generator/ beside this file; Node.js for
# Apple silicon and Intel Macs is in package/node. Options are passed on, e.g.
#   ./Start-TestCase-Generator.command --no-browser
# Start-TestCase-Generator.bat beside it does the same on Windows. Keep this file's LF line endings:
# bash would read a carriage return as part of each command.

HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$HERE/testcase-generator"

finish() {
  echo
  read -r -p "Press Return to close this window. " _
  exit "${1:-1}"
}

printf '\n  SAP Cloud ALM Test Case Generator\n  =================================\n\n'

if [ ! -f "$APP/tcgen.mjs" ]; then
  echo "[ERROR] Unpack the whole zip first: double-click it in Finder, then run"
  echo "        $(basename "$0") from the folder it makes."
  finish 1
fi

# macOS marks what comes out of a downloaded zip as quarantined. Once you have allowed this script,
# it lifts the mark from the rest of the release, so the bundled Node.js and Open-VS-Code.command
# run without asking again.
xattr -dr com.apple.quarantine "$HERE" 2>/dev/null
# A copy that did not come straight from the zip (unpacked on Windows, or downloaded as a folder from
# OneDrive or Teams) has lost the zip's permissions: put them back on the launchers and Node.js.
chmod +x "$HERE"/*.command "$HERE"/package/*.command "$HERE"/package/node/mac-*/node 2>/dev/null

# The release carries Node.js for Apple silicon and Intel Macs; the Mac's own is used only without it.
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then ARCH=arm64; else ARCH=x64; fi
if [ -x "$HERE/package/node/mac-$ARCH/node" ]; then PATH="$HERE/package/node/mac-$ARCH:$PATH"; fi
export PATH
if ! command -v node >/dev/null 2>&1 || ! node --version >/dev/null 2>&1; then
  echo "[ERROR] Node.js was not found: package/node/mac-$ARCH/node is missing or cannot run."
  echo "        Copy the zip itself to this Mac, double-click it in Finder and run this from the"
  echo "        folder it makes."
  finish 1
fi

# Finder hides files whose names start with a dot, so the first start makes .env for you.
if [ ! -f "$HERE/.env" ]; then
  if ! cp "$HERE/.env.example" "$HERE/.env"; then
    echo "[ERROR] Could not copy .env.example to .env in $HERE"
    finish 1
  fi
  echo "Created .env from .env.example. It opens in TextEdit now:"
  echo "  1. set the model settings your project team gave you (type the values without quotation marks);"
  echo "  2. save it (Cmd+S) and close TextEdit;"
  echo "  3. double-click $(basename "$0") again."
  echo "Never send your .env to anyone."
  open -e "$HERE/.env"
  finish 0
fi

cd "$APP" || finish 1
node tcgen.mjs "$@"
echo
echo "The Test Case Generator has stopped."
finish 1
