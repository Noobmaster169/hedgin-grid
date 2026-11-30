#!/usr/bin/env bash
# Keeps the bot running (npm run supervise). Runs `node dist/main.js` from the repo root, its output appended to
# data/service.log, and starts it again when it exits on its own, except:
#   0  it was asked to stop (SIGTERM / SIGINT)                       -> the supervisor stops
#   2  refused: configuration, vault access, or another process      -> the supervisor stops
#      holds the vault's lock (a restart cannot fix these)
# Anything else (1: a crash or the lost lock; 3: the database unreachable at startup; a kill) is started again
# after 5 s, then 10, 20, 40 and at most 60 s; the wait goes back to 5 s once a run lasted 10 minutes.
# SIGTERM or SIGINT to the supervisor is passed to the bot (which leaves its orders on the book), and the
# supervisor exits once the bot has. One line goes to data/service.log each time it starts the bot, and why.
# Its own pid is written to data/supervise.pid: stop it with  kill -TERM "$(cat data/supervise.pid)".
# BOT_CMD overrides the command (for trying the supervisor without the bot).
set -u
cd "$(dirname "$0")/.." || exit 1
mkdir -p data
LOG=data/service.log
echo $$ > data/supervise.pid
BOT_CMD=${BOT_CMD:-node dist/main.js}
# the bot gets a process group of its own: a Ctrl-C at the terminal reaches it once, through the supervisor
set -m

note() {
  local line
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) [supervise] $*"
  echo "$line" >> "$LOG"
  echo "$line"
}

child=""
stopping=0
forward() {
  stopping=1
  if [ -n "$child" ] && kill -0 "$child" 2>/dev/null; then kill -TERM "$child" 2>/dev/null; fi
}
trap forward TERM INT

delay=5
why="first start"
while :; do
  started=$(date +%s)
  $BOT_CMD >> "$LOG" 2>&1 < /dev/null &
  child=$!
  note "started the bot (pid $child): $why"
  while :; do
    wait "$child"
    code=$?
    # a signal to the supervisor interrupts `wait` while the bot is still shutting down: wait for it again
    kill -0 "$child" 2>/dev/null || break
  done
  child=""
  ran=$(( $(date +%s) - started ))
  if [ "$stopping" = 1 ]; then
    note "the bot exited (code $code) after the supervisor was asked to stop; supervisor stopped"
    exit 0
  fi
  case "$code" in
    0) note "the bot exited 0 (asked to stop): not starting it again"; exit 0 ;;
    2) note "the bot exited 2 (refused: its configuration, the vault's access, or another process holds the vault; see the lines above): not starting it again"; exit 2 ;;
    1) reason="it failed or lost the vault's lock (exit 1)" ;;
    3) reason="the database could not be reached (exit 3)" ;;
    *) reason="it ended with code $code" ;;
  esac
  [ "$ran" -ge 600 ] && delay=5
  why="the last run ended after ${ran} s: ${reason}"
  note "${why}; starting it again in ${delay} s"
  sleep "$delay" &
  child=$!
  wait "$child"
  child=""
  if [ "$stopping" = 1 ]; then
    note "asked to stop while waiting to start the bot again; supervisor stopped"
    exit 0
  fi
  delay=$(( delay * 2 ))
  [ "$delay" -gt 60 ] && delay=60
done
