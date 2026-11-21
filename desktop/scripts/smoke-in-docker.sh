#!/usr/bin/env bash
# Smoke test of the REAL Warrener Desktop binary (Wails + WebKitGTK) against the fake daemon,
# inside the toolchain container under Xvfb — no host networking or GUI involved.
# Prerequisite: desktop/scripts/build-in-docker.sh (needs build/bin/warrener-desktop).
# Writes screenshots to desktop/build/smoke/.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IMAGE="${IMAGE:-warrener/desktop-build:latest}"

"$ROOT/scripts/with-go-lock" timeout 600 sudo docker run --rm --cpus 4 \
  -v warrener-desktop-cache:/cache -v "$ROOT:/src" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "$IMAGE" bash -euo pipefail -c '
    apt-get update -qq >/dev/null
    apt-get install -y -qq --no-install-recommends xvfb xauth dbus dbus-x11 imagemagick x11-apps xdotool \
      libgl1-mesa-dri >/dev/null 2>&1
    cd /src/desktop
    go build -o /tmp/fakedaemon ./tools/fakedaemon
    out=/src/desktop/build/smoke; mkdir -p "$out"
    # bubblewrap cannot create namespaces inside an unprivileged container: disable the WebKit sandbox for this test only
    export HOME=/tmp/home GSK_RENDERER=cairo LIBGL_ALWAYS_SOFTWARE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 GTK_A11Y=none
    export WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1
    mkdir -p $HOME/.config/warrener
    echo "{\"serverUrl\":\"https://warrener.example.org\",\"networkId\":\"n-home\"}" > $HOME/.config/warrener/desktop.json

    run() { # name state [click]
      /tmp/fakedaemon -socket /tmp/wrn.sock -state "$2" >/tmp/fake-$1.log 2>&1 &
      fpid=$!
      sleep 0.5
      xvfb-run -a -s "-screen 0 420x600x24" dbus-run-session -- bash -c "
        WARRENER_SOCKET=/tmp/wrn.sock ./build/bin/warrener-desktop >/tmp/app-$1.log 2>&1 &
        app=\$!
        for i in \$(seq 1 40); do xdotool search --name \"^Warrener\$\" >/dev/null 2>&1 && break; sleep 0.5; done
        echo \"window after \$((i / 2)) s\"
        sleep 4   # let the webview render and the watch stream deliver
        if [ -n \"${3:-}\" ]; then
          xdotool mousemove 210 168 click 1 || true
          sleep 3
        fi
        xwd -root -silent > /tmp/shot.xwd && convert xwd:/tmp/shot.xwd $out/$1.png
        kill \$app; sleep 1; kill -9 \$app 2>/dev/null || true
      "
      kill $fpid || true
      echo "--- app log ($1)"; tail -n 15 /tmp/app-$1.log || true
    }
    run connected connected
    run click-connect logged_out click
    chown -R "$HOST_UID:$HOST_GID" "$out"
  '
ls -la "$ROOT/desktop/build/smoke"
