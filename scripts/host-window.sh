#!/bin/sh
# Daily rolling hosting window (Alex 2026-12-08). Pulls both repos, runs scripts/host-window.mjs (upload the next 14 days,
# move later/unscheduled videos to the vault, remove posted ones), then pushes basics-social-videos FIRST and this repo
# second, so every video_url.txt resolves before a post reads it. launchd/com.icubasics.hostwindow.plist runs it daily.
#   sh scripts/host-window.sh          # do it
#   sh scripts/host-window.sh --dry    # show what it would do, change nothing
set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
SOCIAL="$(cd "$(dirname "$0")/.." && pwd)"; VIDEOS="$(dirname "$SOCIAL")/basics-social-videos"
LOG="$HOME/Library/Logs/icubasics-hostwindow.log"; mkdir -p "$(dirname "$LOG")"
stamp() { date '+%Y-%m-%d %H:%M:%S %Z'; }
n=0; until curl -s -o /dev/null --max-time 5 https://api.github.com/ || [ $n -ge 12 ]; do n=$((n+1)); sleep 10; done
if [ "${1:-}" = "--dry" ]; then node "$SOCIAL/scripts/host-window.mjs" --dry; exit $?; fi
{
  echo "$(stamp) start"
  git -C "$VIDEOS" pull -q --rebase && git -C "$SOCIAL" pull -q --rebase || { echo "$(stamp) pull failed"; exit 1; }
  node "$SOCIAL/scripts/host-window.mjs" || { echo "$(stamp) host-window.mjs failed"; exit 1; }
  push() { git -C "$1" push -q || { git -C "$1" pull -q --rebase && git -C "$1" push -q; }; }
  git -C "$VIDEOS" add -A -- $(cd "$VIDEOS" && ls -d */ 2>/dev/null)
  if ! git -C "$VIDEOS" diff --cached --quiet; then
    git -C "$VIDEOS" commit -q -m "Rolling window $(date +%F): stage the next 14 days, remove posted videos" && push "$VIDEOS" || { echo "$(stamp) videos push failed"; exit 1; }
  fi
  git -C "$SOCIAL" add -A -- shorts shorts-pm features shorts-am
  if ! git -C "$SOCIAL" diff --cached --quiet; then
    git -C "$SOCIAL" commit -q -m "Rolling window $(date +%F): video_url.txt / video_src.txt" && push "$SOCIAL" || { echo "$(stamp) social push failed"; exit 1; }
  fi
  echo "$(stamp) done"
} >> "$LOG" 2>&1
