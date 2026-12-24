#!/bin/sh
set -eu
root=${RATTLE_ROOT:-/usr}
entry=${1:-main}
set --
for lib in core os access heap global alloc std; do
    set -- "$@" "$lib=$root/lib64/rattle/$lib.rti"
done
exec "$root/bin/rattle" build --unproved --crate-name chat --output "${CHAT_OUT:-chat}" \
    --library-crates core,os,access,heap,global,alloc,std "$@" "chat=src/$entry.rt,core,std"
