#!/bin/sh
# Shared by the macOS and Linux launchers. Keep the terminal open on errors.
fail() {
  printf '%s\n' "$1" >&2
  if [ -t 0 ]; then
    printf 'Press Enter to close. ' >&2
    read -r answer
  fi
  exit 1
}

CDPATH= cd -P -- "$(dirname -- "$0")" || fail 'Cannot open the webSMLM folder.'
if ! node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >/dev/null 2>&1; then
  fail 'The helper requires Node.js 22 or newer on PATH.
For the offline guide or an OpenAI-compatible server, open webSMLM.html instead.'
fi
node tools/assistant.mjs --open || fail 'Could not start the helper. Check the message above.'
