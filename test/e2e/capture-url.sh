#!/bin/sh
# Stand-in for a browser: `BROWSER=test/e2e/capture-url.sh wrn login` hands us the authorize URL.
printf '%s\n' "$1" > "${WRN_E2E_URL_FILE:?}"
