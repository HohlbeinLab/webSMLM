#!/bin/sh
# Finder runs this in Terminal, often without the user's Homebrew PATH.
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
exec /bin/sh "$(dirname -- "$0")/Start webSMLM AI.sh"
