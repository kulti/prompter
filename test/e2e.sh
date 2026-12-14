#!/bin/sh
# End-to-end test: headless Chrome with a WAV file as the microphone.
# Usage: test/e2e.sh speech.wav outdir [seconds]
P=$(cd "$(dirname "$0")/.." && pwd); WAV=$1; OUT=$2; SECS=${3:-60}
mkdir -p "$OUT"; rm -f "$OUT/e2e.log"
python3 "$P/test/server.py" 8765 "$OUT/e2e.log" & SRV=$!
sleep 1
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --no-first-run --no-sandbox --user-data-dir="$OUT/chrome-prof" \
  --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-audio-capture="$WAV%noloop" \
  --autoplay-policy=no-user-gesture-required --enable-logging=stderr --v=0 "http://127.0.0.1:8765/?autotest" > "$OUT/chrome.out" 2>&1 & CH=$!
sleep "$SECS"; kill $CH $SRV; wait 2>/dev/null
tail -1 "$OUT/e2e.log"
