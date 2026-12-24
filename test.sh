#!/bin/sh
set -eu
cd "$(dirname "$0")"
node -e 'if (!globalThis.WebSocket) throw Error("Node.js 22.4 or newer required")'
export CHAT_TEST_PROJECT="rattle-test-$$"
export PORT_A=0 PORT_B=0
compose() { docker compose -p "$CHAT_TEST_PROJECT" "$@"; }
cleanup() { compose down --volumes --rmi local; }
trap cleanup EXIT
trap 'exit 1' INT TERM
compose up -d --build
a=$(compose port chat-a 8080)
b=$(compose port chat-b 8080)
PORT_A=${a##*:} PORT_B=${b##*:} node --test --test-timeout=30000 tests/chat.test.mjs || {
    compose logs --tail 40
    exit 1
}
