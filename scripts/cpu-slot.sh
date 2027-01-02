#!/bin/sh
# Run a heavy TypeScript compiler command in a machine-wide slot.
#
#   sh scripts/cpu-slot.sh <slot> <command> [args...]
#
# Every worktree on a host shares one lock per slot under /tmp, so at most one
# command per slot runs at a time; the rest wait in line instead of fighting for
# CPU and memory (each tsgo/tsc run takes about a core and 1-4 GB). Package
# scripts use two slots, "typecheck" and "build", so one of each can overlap.
#
# Wrap only leaf compiler invocations, never a script that calls another wrapped
# script: flock is not reentrant across processes, so nesting deadlocks.
# Hosts without flock (macOS) run the command unqueued.
set -eu

slot="$1"
shift

if ! command -v flock >/dev/null 2>&1; then
  exec "$@"
fi

lock="/tmp/paseo-cpu-slot-$slot.lock"
if ! flock -n "$lock" true; then
  echo "cpu-slot: waiting for the '$slot' slot, another run holds $lock" >&2
fi

# flock stays the command's parent and holds the lock. The command cannot hold it
# itself: tsgo's launcher becomes the compiler through process.execve, and Node
# closes inherited descriptors there, so the slot was free while tsgo ran.
# A signal that stops only flock has to stop the command too; otherwise it runs
# on without the lock.
if setpriv --pdeathsig TERM true 2>/dev/null; then
  set -- setpriv --pdeathsig TERM "$@"
fi
exec flock "$lock" "$@"
