# Browser e2e (Playwright)

Real browser flows against a real Warrener server — by default the labhub lab server
(`http://192.0.2.103:3300`, see `test/lab/README.md`). Headless Chromium runs locally; nothing here
touches networking (the `wrn` CLI is only used for `wrn login` / admin commands over HTTP).

| Spec | Flow |
|---|---|
| `auth.setup.ts` | first-admin **setup page** on a fresh server, otherwise the **login page**; stores the session |
| `admin.spec.ts` | **create a network** (dialog, auto-allocated ranges) · **enrollment key dialog** (key shown once, enroll command, never listed again) · **approve a route** (a router enrolls via the agent API and advertises a subnet → pending card → *Approve*) · **policy editor** (tag → peer : tcp, *Create policy*) + **policy tester** (allowed by that policy / denied on another port) |
| `oauth-cli.spec.ts` | full **OAuth browser login of the CLI**: `wrn login --server …` with `BROWSER=capture-url.sh` hands over the authorize URL (PKCE S256, loopback redirect) → login page → consent → redirect to the CLI's `127.0.0.1` listener → CLI stores tokens (0600) → `wrn network ls` works → `wrn logout` |

Everything a test creates is removed again through the API.

## Run

```bash
test/lab/up.sh                          # lab server + provisioning (or point E2E_URL elsewhere)
(cd go && ../scripts/go build -o bin/wrn ./cmd/wrn)
npx playwright test -c test/e2e         # ~20 s
```

Settings (environment): `E2E_URL` (server), `E2E_EMAIL` / `E2E_PASSWORD` (default: the lab admin from
`test/lab/.state/admin-password`), `E2E_MACHINE_KEY` (a `wek_` key for the route test; default: the lab's),
`WRN` (CLI binary, default `go/bin/wrn`). The OAuth test uses a temporary `XDG_CONFIG_HOME`, so your own
`wrn login` is untouched.

To exercise the **setup page** too, start from an empty database:

```bash
SETUP=browser test/lab/up.sh                       # fresh lab, stops while the server waits for its first admin
npx playwright test -c test/e2e --project setup    # creates the admin in the setup page
RESUME=1 test/lab/up.sh                            # provisions the rest with that admin
npx playwright test -c test/e2e
```

Failures keep a trace and screenshot in `test/e2e/.results/` (`npx playwright show-trace …`).
