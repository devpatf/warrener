#!/usr/bin/env bash
# Runs the Gradle wrapper inside an Android SDK container (JDK 17, platform 36), so the host needs no JDK or SDK.
#   android/scripts/gradle.sh :core:test
#   android/scripts/gradle.sh assembleRelease -PwarrenerVersion=0.3.0
# ANDROID_IMAGE overrides the toolchain image (default: built from android/toolchain.Dockerfile).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE="${ANDROID_IMAGE:-warrener/android-sdk:latest}"
if ! sudo docker image inspect "$IMAGE" >/dev/null 2>&1; then
  sudo docker build -t "$IMAGE" -f "$ROOT/toolchain.Dockerfile" "$ROOT"
fi
sudo docker run --rm --cpus "${CPUS:-4}" -u "$(id -u):$(id -g)" \
  -e HOME=/tmp -e GRADLE_USER_HOME=/cache/gradle \
  ${ANDROID_KEYSTORE:+-e ANDROID_KEYSTORE=/keystore.jks -v "$ANDROID_KEYSTORE:/keystore.jks:ro"} \
  ${ANDROID_KEYSTORE_PASSWORD:+-e ANDROID_KEYSTORE_PASSWORD} ${ANDROID_KEY_ALIAS:+-e ANDROID_KEY_ALIAS} \
  ${ANDROID_KEY_PASSWORD:+-e ANDROID_KEY_PASSWORD} \
  -v warrener-android-cache:/cache -v "$ROOT:/src" -w /src \
  "$IMAGE" ./gradlew --no-daemon --console=plain "$@"
