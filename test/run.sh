#!/bin/bash
set -u
cd "$(dirname "$0")/.."
echo "== install socket.io-client =="
npm install --no-save --no-audit --no-fund socket.io-client 2>&1 | tail -2
rm -rf data

echo "== start server =="
PORT=3100 node server.js > /tmp/srv-a.log 2>&1 &
SRV=$!
sleep 3
curl -s -m 3 http://127.0.0.1:3100/healthz; echo

echo "== write phase =="
BASE=http://127.0.0.1:3100 node test/e2e.js write
WRITE_RC=$?
echo "write_rc=$WRITE_RC"

echo "== restart server =="
kill $SRV 2>/dev/null
sleep 1
PORT=3100 node server.js > /tmp/srv-b.log 2>&1 &
SRV2=$!
sleep 3

echo "== verify phase (after restart) =="
BASE=http://127.0.0.1:3100 node test/e2e.js verify
VERIFY_RC=$?
echo "verify_rc=$VERIFY_RC"

echo "== server log =="
tail -3 /tmp/srv-b.log
kill $SRV2 2>/dev/null
exit $(( WRITE_RC + VERIFY_RC ))
