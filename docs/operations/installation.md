# Installation and operation

How Quiltor is started, installed and run: from source, as a Python package, as a desktop app, with Docker and through the CLI.

## Quick start

Without technical background: [installation and first writing tasks](../GETTING-STARTED.md).
The commands below describe running from source.

Requires **Python 3.12+**.

```bash
git clone https://github.com/Tim3399/quiltor.git
cd quiltor
python3 apps/web/server.py
```

On Windows, use `py -3.12 apps/web/server.py` to select the supported Python series explicitly.

Quiltor opens `http://localhost:8000` by default. Choose **New world** in the world selection to create your first project. Startup does not wait for AI setup or download a model. You can explicitly set up the optional assistant later in its sidebar.

Open the world, select or create a manuscript chapter, and start writing. Leave the optional
backup endpoint empty if you do not use one. Model download and assistant setup are not
required for this path. The shared search finds chapters and world elements; analysis can
later target the active chapter or an explicitly selected group of chapters.

CLI/Python packaging, local desktop builds, and Docker deployment are also implemented. See the platform status below for the distinction between build support and available release artifacts.

## Platform and distribution status

Build profiles describe implementation status, not a promise that an artifact exists for every release.

| Target                            | Current status                                                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Browser / self-hosted web         | Implemented Python HTTP host, committed web client, Docker/OCI build, optional OIDC                         |
| Python package                    | Implemented wheel/sdist and CLI; base package has no PDF renderer, with `browser-pdf` available as an extra |
| macOS direct, Apple Silicon       | Implemented local desktop and DMG build; hosted release job is currently inactive                           |
| Windows direct, x86_64            | Implemented local desktop and installer build; hosted release job is currently inactive                     |
| Linux AppImage                    | Distribution scaffold; no completed AppImage pipeline                                                       |
| macOS App Store / Microsoft Store | Distribution and metadata scaffolds; no completed store builds                                              |
| iOS / Android                     | Native host and distribution scaffolds; no completed mobile application                                     |

The macOS and Windows hosted jobs require separate activation markers under
[`distribution/release-targets/`](../../distribution/release-targets/). Both markers are currently absent.
The Python web host can run on Linux; that is separate from the unfinished native AppImage target.

A distribution profile on its own does not mean a published app. What counts are the [target matrix](../../distribution/README.md), the [release activation](../../distribution/release-targets/README.md) and the release artifacts that actually exist.

## Installation options

### Run directly from the repository

The built web client already lives in `dist/`. Node dependencies are not required for normal editing and local storage.

```bash
git clone https://github.com/Tim3399/quiltor.git
cd quiltor
python3 apps/web/server.py
```

Other start options:

```bash
python3 apps/web/server.py 8080            # custom port
python3 apps/web/server.py 8080 --no-open  # do not open a browser
python3 apps/web/server.py --print-token   # show this run's access token
```

### Python wheel / pip / pipx

The release pipeline builds a Python wheel and source distribution for GitHub Releases. Install the wheel attached to the release you choose; the repository does not currently configure publication to PyPI.

```bash
pip install quiltor-<version>-py3-none-any.whl
quiltor
```

The package requires Python 3.12 or newer. Its core dependencies include `typer` for the CLI and `PyJWT[crypto]` for OIDC verification.

The base wheel deliberately reports PDF export as unavailable instead of
silently downloading a browser runtime. For PDF export from the **installed
wheel**, install the verified extra (substitute the release URL and version):

```bash
python -m pip install "quiltor[browser-pdf] @ https://github.com/Tim3399/quiltor/releases/download/v<version>/quiltor-<version>-py3-none-any.whl"
```

The extra pins the PyPI-published Python library Playwright 1.61.0 and drives an
already installed Google Chrome or Microsoft Edge. It needs neither system
Node.js nor a separate Chromium
download. Without the extra or a supported browser, export remains disabled
with an explicit capability message.
The self-hosted OCI host is a separate artifact path: it uses the Playwright
1.61.1 npm/browser runtime from its digest-bound base image. Both pins are
recorded separately in `distribution/toolchains.json` and the release gate
checks them against the installed artifacts.
The wheel host resolves web assets and its bundled render script exclusively
from package resources; it does not fall back to an incidental source checkout.
Capability selection remains separate: without the extra it deterministically
uses the typed unavailable renderer.

### Development

A run directly from the **source checkout** instead uses the bundled JavaScript
renderer. Frontend development and this PDF path require Node.js, the project
dependencies and the verified Chromium:

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -e . ruff==0.16.4
npm ci
npx playwright install chromium
npm start
```

On Windows, create the environment with `py -3.12 -m venv .venv`, activate it with
`.\.venv\Scripts\Activate.ps1`, then run the same `python -m pip install` and npm commands.
The editable install provides dependencies used by the backend tests and the CLI/MCP entry points.

`npm start` brings up the API server on **8010** and Vite on **5173**, waits
until both answer, and stops both together on Ctrl+C. Vite proxies API requests to port 8010; without the server the page loads and only reports that it cannot reach it. The normal application and Docker port remains **8000**.

To run the halves separately:

```bash
npm run dev
```

Run alongside:

```bash
python3 apps/web/server.py 8010 --no-open
```

On Windows, use `py -3.12 apps/web/server.py 8010 --no-open`.
`QUILTOR_API_PORT` and `QUILTOR_DEV_PORT` override the development launcher ports;
`PLAYWRIGHT_BASE_URL` overrides the product test target.

### One data folder, one process

Quiltor expects one running process per data folder. Permanently deleting a world is safe against a
stop at any point (a crash, a closed window): the world stays in the trash with its text and the
next attempt finishes the job. With two processes on the same folder one window remains: a world
that the second process restores in the few milliseconds between the last check and the removal of
the database can still be removed. On Windows a file the second process holds open prevents this;
elsewhere nothing does. That setup is not supported.

## Desktop app

Quiltor can be built as a standalone macOS or Windows desktop application, with a native window and no separate Python installation required on the target machine. Direct build profiles currently target macOS arm64 and Windows x86_64.

To run the desktop host from source in a development environment:

```bash
python3.12 -m venv .venv-desktop
source .venv-desktop/bin/activate
python -m pip install -e ".[desktop]"
quiltor-desktop
```

On Windows use `py -3.12` to create the environment and
`.\.venv-desktop\Scripts\Activate.ps1` to activate it. For PDF export there, also run `python -m pip install -e ".[desktop,browser-pdf]"`.

Installer builds use a **separate clean environment** with the exact CPython and build tools from
[`distribution/toolchains.json`](../../distribution/toolchains.json), the hash-locked bootstrap,
and the target-specific requirements. Install those locks instead of an editable project;
the packaging scripts analyze `src/` directly:

```bash
python -m pip install --require-hashes -r distribution/python-build-bootstrap.lock
# macOS arm64:
python -m pip install --require-hashes --no-build-isolation -r distribution/desktop/macos/direct/requirements.lock
# Windows x86_64: use this target lock instead of the macOS lock.
python -m pip install --require-hashes --no-build-isolation -r distribution/desktop/windows/direct/requirements.lock
```

After `npm ci`, run the build command for the target operating system:

```bash
./distribution/desktop/macos/direct/build.sh
powershell -File distribution/desktop/windows/direct/build.ps1
```

Output:

```text
macOS   distribution/artifacts/macos-direct/Quiltor-<version>.dmg
Windows distribution/artifacts/windows-direct/Quiltor-Setup-<version>.exe
```

Local builds are unsigned by default. Windows requires Inno Setup for the installer;
without it the script produces the unpackaged application directory. Hosted macOS and
Windows release jobs are currently inactive until their release-target markers and signing
setup are provided.

The macOS build signs and notarizes automatically when these are configured:

```text
QUILTOR_SIGN_IDENTITY
QUILTOR_NOTARY_PROFILE
```

### What the window keeps

The desktop window keeps its local storage -- appearance, language, panel layout, the assistant's
history in the window -- between starts:

| System  | Where                                                                             |
| ------- | --------------------------------------------------------------------------------- |
| Windows | `%LOCALAPPDATA%\Quiltor\webview`                                                  |
| macOS   | the application's own WebKit data under `~/Library`; not a folder Quiltor chooses |
| Linux   | `~/.local/state/quiltor/webview`                                                  |

With `QUILTOR_HOME` set it is `<QUILTOR_HOME>/webview`. The folder is not part of Quiltor's backups
and exports, holds text unencrypted like any browser profile, and stays when Quiltor is uninstalled.
Do not put `QUILTOR_HOME` on a network share or into a synchronised folder: the web view does not
support shares, and what the window keeps would be copied along.

The same goes for the data folder itself. Two Quiltor processes on one data folder keep each
other from removing or restoring a world the other one uses through byte locks in
`<data>/lifecycle.lock`. Many network shares do not honour such locks, or not between machines;
where the system refuses them, Quiltor goes on without and logs `process_lock.unavailable` once.

Do not delete, move or rename `lifecycle.lock` or `lifecycle-moves.lock` while Quiltor runs. The
locks belong to the open file: a process that opens the name anew gets a lock of its own, and the
two no longer keep each other out. Quiltor itself never removes them.

The storage belongs to port 8843. If that port is taken -- a second Quiltor, another program -- the
window runs on another port and does not see what is kept for 8843, and nothing it keeps itself is
found by a later start, so it puts down no draft at all. What is kept for 8843 is not lost: it is
there again with the next start on 8843. Two Quiltor at the same time on macOS share one sign-in and
are not supported.

A window that stays empty may have a damaged folder: `QUILTOR_WINDOW_STORAGE=temporary` starts it
with one that is thrown away (Windows and Linux). Such folders are deleted when the window closes;
what a killed window leaves is deleted by a later start that needs one. Where files cannot be locked
(some network shares), a killed window's folder `quiltor-window-…` stays in the system's temporary
folder for good.

On Windows the window needs Microsoft's WebView2 runtime, which Windows 11 brings along. Where it is
missing, Quiltor says so at the start and offers the download page.

The book PDF of the desktop app is printed by the window's own web view: on Windows WebView2
(checked in CI), on macOS WKWebView. On Linux WebKitGTK prints; so far that is
checked only in a container with a virtual display. `QUILTOR_PDF_RENDERER=system_browser` uses an
installed Chrome instead.

PDF export uses the installed system browser or the platform-specific renderer rather than unnecessarily bundling a complete browser into every desktop build.

More details and the complete target matrix: [`distribution/README.md`](../../distribution/README.md)

## Docker and web demo

Quiltor can run as a small multi-user deployment behind a reverse proxy. In this mode an existing Keycloak instance authenticates users, and each signed-in person sees only their own worlds.

Quiltor ships **no Keycloak of its own**.

### Keycloak client for the web instance

Recommended settings:

- Client authentication: **on**
- Standard Flow: **on**
- Direct Access Grants: **off**
- Redirect URI: `https://<your-domain>/auth/callback`
- PKCE: `S256`

Realm, roles and session:

- Realm `quiltor` with the client scope `quiltor-roles`. The scope puts the realm roles into the flat `roles` claim of the ID token; only that claim counts, Quiltor reads neither `realm_access` nor `resource_access`.
- Only accounts with the role `premium` (set with `QUILTOR_PREMIUM_ROLE`) may use the AI assistant. Without it the server answers `403 assistant.premium_required`, and the interface shows a notice.
- Roles are read again at every token refresh; a role granted or withdrawn takes effect without signing in again. They are read from the ID token in the refresh response: if Keycloak sends no ID token with the refresh, the previous roles stay, and a withdrawal only takes effect at the next sign-in. With the `openid` scope Keycloak includes the ID token by default; the mapper of the `quiltor-roles` scope needs "Add to ID token".
- The realm decides how long a session lasts (idle and maximum). When Keycloak ends the session, Quiltor answers `401` at the next refresh. Unsaved text stays in the editor and as a draft on the device until the author signs in again in a new tab.

Environment variables:

| Variable                                | Purpose                                                                                                                |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `QUILTOR_OIDC_ISSUER`                   | Realm issuer, e.g. `https://kc.example.com/realms/quiltor`                                                             |
| `QUILTOR_OIDC_CLIENT_ID`                | Client ID                                                                                                              |
| `QUILTOR_OIDC_CLIENT_SECRET`            | Client secret                                                                                                          |
| `QUILTOR_OIDC_TRUSTED_ENDPOINT_ORIGINS` | Further origins, comma-separated, the discovery document of the realm may point to; without it only that of the issuer |
| `QUILTOR_PUBLIC_URL`                    | Public Quiltor URL                                                                                                     |
| `QUILTOR_COOKIE_SECURE`                 | `auto` / `0` / `1`                                                                                                     |
| `QUILTOR_HOST`                          | Bind address                                                                                                           |
| `QUILTOR_MASTER_TOKEN`                  | Only relevant without OIDC                                                                                             |
| `QUILTOR_DATA_DIR`                      | Data directory inside the container                                                                                    |
| `QUILTOR_PREMIUM_ROLE`                  | Role for the AI assistant; default `premium`                                                                           |
| `QUILTOR_ASSISTANT_MAX_OPEN_JOBS`       | Open assistant jobs per account (1–100); default `3`                                                                   |
| `QUILTOR_AI_TIMEOUT`                    | Seconds one request to the AI may take, at least 30; default `600`                                                     |

### Usage limits of the server engine (from 3.27)

`QUILTOR_ASSISTANT_LIMITS_FILE` names a JSON file with the limits, blocks and prices of the
server engine on a hosted Quiltor: a day and a month limit per account with a small overrun
allowance for a running job, an admission and a hard limit for the whole host, blocked
accounts and accounts with their own limits, and the price of each model in micro-dollars
per million tokens (1 $ = 1000000 micro-dollars). `assistant-limits.example.json` next to
`docker-compose.yml` is a start: 0.50 $ a day and 5 $ a month per account, 0.05 $ overrun,
new jobs refused from 170 $ a month on the host and running ones stopped at 180 $, the
period starting on the 4th (UTC), and the bundled local model at price 0. The format is
described in `contracts/operations/assistant-limits/v1.md`.

- Quiltor checks the file's modification time before each check and reads it again when it
  changed: a new limit, block or price applies without a restart. A read that failed, for
  example for a missing permission, is tried again at every check.
- **Unset:** nothing is limited. Calls of the server engine are recorded at cost 0, and the
  log says `assistant.limits_unset` once at start.
- **Set, but missing or invalid at start:** the server engine is refused for every hosted
  account until the file is valid; the browser engine still works. The log says
  `assistant.limits_unavailable` with the path, the first wrong field and the number of
  errors.
- **Invalid or missing after a valid read:** the previous limits, blocks and prices stay.
  The log says `assistant.limits_invalid` once per change of the file. A file with one
  error is refused whole, so a typo never lifts a limit. A key written twice, such as a
  second entry for the same account, is an error too.
- Change `host` only when a period starts: the host limits count only the calls recorded
  under the current label, so a new one starts the host budget at 0 again. The usage report
  warns when cost of the running period stands under another label.
- A model without a price entry is refused. Money is written without a decimal point.
- In Docker, mount the folder of the file (for example `./config:/config:ro`), not the file
  itself: an editor that replaces the file would leave a single-file mount on the old one.

### Usage report (from 3.27)

Every call of the server engine is recorded per account in `assistant-usage.sqlite3` in the
data folder. The report shows the top accounts of the running period by cost, today's total
(UTC day), the period's total per model with its tokens, and each account's share of its
month limit; accounts above 50 % are marked with `*`. It opens the file read-only and can run
while the server is serving:

```bash
docker compose exec quiltor python3 -m quiltor.hosts.cli.usage_report
```

Outside Docker the same report is `quiltor usage report`. Options: `--top N` (default 10),
`--data DIR` (default: the data folder of the server in the same environment) and `--limits FILE` (default:
`QUILTOR_ASSISTANT_LIMITS_FILE`). Amounts are dollars; open calls count with their hold.

- Exit 0: the report. Without a limits file it says that no month limit applies.
- Exit 1, `No usage ledger at …`: no call of the server engine has been recorded yet.
- Exit 2, `Limits file … is missing`, `… cannot be read: …`, `… is larger than …` or
  `… is not valid: <field>: …`: fix the file first; a server that starts with it refuses the
  server engine.

**Restore.** The ledger is part of the data folder. Restoring the data folder from an older
backup winds the ledger back to that backup: every call since then is forgotten, and each
account and the host get that share of their limits back. Until the period ends, only the
spend limits at the provider bound the overspend. Where you can, keep the current
`assistant-usage.sqlite3` when you restore the rest (with the container stopped).

### Reverse proxy and limits per account (from 3.26)

| Variable                                 | Purpose                                                                                                                      |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `QUILTOR_TRUSTED_PROXIES`                | IP addresses of the reverse proxies in front of Quiltor, comma-separated; default: none                                      |
| `QUILTOR_MAX_WORLDS_PER_ACCOUNT`         | Worlds per account, trash included; default `50`                                                                             |
| `QUILTOR_MAX_PREVIEWS_PER_ACCOUNT`       | Unchanged example worlds open at once per account; default `5` (from 3.27)                                                   |
| `QUILTOR_MAX_PDF_RENDERS`                | Book PDFs rendered at once, one per account; default `1` (from 3.27)                                                         |
| `QUILTOR_MIN_FREE_BYTES`                 | Free disk below which nothing new is taken, no map or kept version either (saving goes on); default 512 MiB (from 3.27)      |
| `QUILTOR_MAX_WORLD_BYTES_PER_ACCOUNT`    | Storage of all worlds of one account in bytes; default 2 GiB                                                                 |
| `QUILTOR_MAX_PERIODIC_BYTES_PER_ACCOUNT` | Allowance of one account's automatic versions, beside the limit above, in bytes; default a quarter of it; `0` turns them off |
| `QUILTOR_GRAMMAR_MAX_CONCURRENT`         | Grammar checks per account at once; default `2`. A style run counts as one check and sends two requests at once              |
| `QUILTOR_GRAMMAR_MAX_PER_MINUTE`         | Grammar checks per account and minute; default `30`                                                                          |
| `QUILTOR_MAX_HANDLER_THREADS`            | Request threads of the web server; default `128`                                                                             |
| `QUILTOR_ASSISTANT_CLIENT_JOBS`          | Assistant jobs with the in-browser AI at once; default `8`, at most `16` makes sense                                         |

- **Every deployment behind a proxy needs `QUILTOR_TRUSTED_PROXIES`.** Quiltor believes
  `X-Forwarded-For` only from these addresses. Without it every request counts as one from
  the proxy, and the limit on sign-in attempts per client address does not work. Networks and
  names are not allowed. The bundled Caddy has a changing address in the Docker network; give
  the container a fixed one or set your proxy's address.
- **What the server limits itself:** from 64 request threads on, one account holds at most a
  quarter of them, but at least 24, API and files together, and all requests without an account
  together at most three quarters less that share (of 128: 32 and 64). Below 64 threads nothing
  is shared out. Signing in, the session answer and the health check have a count of 8 beside the
  share for requests without an account. It holds at most 2 per client address only with
  `QUILTOR_TRUSTED_PROXIES` set; without it one client can take all 8. Of large request bodies
  (over 256 KiB), the bytes that have arrived may take 80 MiB per account and 128 MiB in all, and
  the JSON bodies of one account that are in work at once no more than 16 MiB. What goes beyond
  that gets `503` with `Retry-After`, and the connection is closed. Comparisons of versions that
  are made and not yet read may take 40 MiB per account and 80 MiB in all; a further one gets
  `503`.
- **What belongs to the proxy in front:** one client without an account can hold the whole share
  for requests without one and so take the page away from other readers who are not signed in.
  Limits per client address on connections and requests belong in the proxy.
- **`QUILTOR_ASSISTANT_CLIENT_JOBS` above 16:** the server has 16 slots for the relay of the
  in-browser AI. More jobs at once get `503` at the relay, ask again and go round in circles.

The limits per account apply to a hosted instance only. For every world of the account,
including those in the trash, they count the world database, its automatic backups, the
mirror folders and the saved versions (`data/history`). Once an account is at the limit,
Quiltor refuses creating, importing, saving, "Save version", map images and restoring with
`403 world.quota`. Unsaved text stays on the device as a draft. Reading and deleting stay
allowed. Only one thing makes room: delete a world and empty the trash ("Delete permanently" in the trash). A deleted world still
counts while it sits in the trash; emptying the trash removes it for good, and with it its
backups, mirror folders and all of its saved versions. Single old versions cannot be removed by
hand. What only automatic versions hold does not count towards the limit: they have an allowance
of their own beside it, so an account can take up the limit plus that allowance on disk.

Also hosted only: with less free disk than `QUILTOR_MIN_FREE_BYTES`, Quiltor answers a new
world, a new assistant job, a map image and keeping a version with `503 server.storage_low`.
Saving goes on. Previews of the example world count towards an account's storage; they count
as worlds once they become the account's own.

### Content Security Policy (from 3.26)

Every page carries a Content Security Policy and `X-Frame-Options: DENY`. `QUILTOR_CSP`
picks the mode:

| Deployment                                | Default   | Way out                                                |
| ----------------------------------------- | --------- | ------------------------------------------------------ |
| Hosted (with Keycloak)                    | `enforce` | `QUILTOR_CSP=report-only`, `QUILTOR_CSP_CONNECT_EXTRA` |
| Web without Keycloak (local, self-hosted) | `enforce` | `QUILTOR_CSP=report-only`, `QUILTOR_CSP_CONNECT_EXTRA` |
| Desktop app (from 3.27)                   | `enforce` | `QUILTOR_CSP=report-only`, `QUILTOR_CSP_CONNECT_EXTRA` |

- `enforce` blocks what the policy does not allow. `report-only` only reports it in the
  browser console: a way out while you report a problem, not a setting to keep. `off` sends
  no policy.
- `QUILTOR_CSP_CONNECT_EXTRA` adds origins to `connect-src`, separated by spaces, exact
  `https://` origins only, without path or wildcard.
- **Hugging Face changes its download hosts from time to time.** When the in-browser
  assistant stops loading its model and the console shows a CSP error, add the blocked
  origin from the console to `QUILTOR_CSP_CONNECT_EXTRA`.
- **The desktop app's window has no console**, so it cannot show a blocked address. If the policy
  blocks something there, start the app with `QUILTOR_CSP=report-only` until a new version solves
  the problem. On macOS, `open -a Quiltor --env QUILTOR_CSP=report-only` in the Terminal does it
  for one start. On Windows, add the variable to the environment variables of your account,
  restart Quiltor, and delete the variable again after the update.
- Whatever the mode, Quiltor cannot be embedded in another site's page.

Start:

```bash
cp .env.example .env
docker compose up -d
```

If `.env` has no value for `QUILTOR_OIDC_ISSUER`, `QUILTOR_OIDC_CLIENT_ID`,
`QUILTOR_OIDC_CLIENT_SECRET` or `QUILTOR_PUBLIC_URL`, Quiltor does not start. `docker compose up -d`
itself then reports no error; `docker compose logs quiltor` names the missing values.

When you update to Quiltor 3.27, rebuild the image: `docker compose up -d --build`. An older image
does not check these values; without them it starts, but answers every page with status 403.

To start only the backup server, without Quiltor and with only the `QUILTOR_BACKUP_*` values in
`.env`:

```bash
docker compose --profile with-backup up -d backup
```

`docker compose logs backup` names what it is missing.

The Compose service is normally bound locally; point your existing reverse proxy at Quiltor. Example Caddy and nginx configurations live under [`distribution/web/self-hosted/proxy/`](../../distribution/web/self-hosted/proxy/).

Optionally let the stack run Caddy itself:

```bash
docker compose --profile with-caddy up -d
```

Caddy then terminates TLS and forwards internally to `quiltor:8000`.

Without Compose, use the [`Dockerfile`](../../Dockerfile) directly.

For book-PDF export, the Docker image contains only the Chromium Headless Shell
matching its Playwright runtime. Firefox, WebKit, full Chromium, and development
tooling, including Playwright's separate ffmpeg payload, are deliberately
excluded from the runtime image. The extracted browser tree is also verified
against its committed SHA-256 during the build.

Book-PDF export starts Chromium **with** its sandbox, because the page is another
user's book. If the host refuses the user namespaces the sandbox needs
(`No usable sandbox`), the server answers `pdf.sandbox_unavailable` and the client
tells the author in German. This happens, for example, on Ubuntu 24.04 without a
container: it sets `kernel.apparmor_restrict_unprivileged_userns=1`, and programs
without their own AppArmor profile get no user namespaces. The ways out are
deliberately the operator's call; try them in this order, narrowest first:

1. **A container with the bundled seccomp profile.**
   [`distribution/containers/seccomp-chromium.json`](../../distribution/containers/seccomp-chromium.json)
   allows the namespaces Chromium needs, and `docker-compose.yml` already uses it.
   With `docker run`, pass
   `--security-opt seccomp=distribution/containers/seccomp-chromium.json`.
2. **An AppArmor profile for the PDF sidecar's Chromium only.** It lets that one program
   use `userns` while everything else stays restricted. The path is that of Playwright's
   Chromium Headless Shell; `~/.cache/ms-playwright/` shows it. Example
   `/etc/apparmor.d/quiltor-chromium` (adjust the path and replace
   `<service-user>` with the user name of the account that runs Quiltor):

   ```text
   abi <abi/4.0>,
   include <tunables/global>

   profile quiltor-chromium /home/<service-user>/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell flags=(unconfined) {
     userns,

     include if exists <local/quiltor-chromium>
   }
   ```

   The path is the x64 one. On arm64 Playwright puts the shell at
   `chromium_headless_shell-*/chrome-linux/headless_shell`; use that path there. When in
   doubt, copy the real path from the error message or from `~/.cache/ms-playwright/`.

   Load it with `sudo apparmor_parser -r /etc/apparmor.d/quiltor-chromium`; it survives
   reboots. A new Chromium version changes only the number in the directory name
   `chromium_headless_shell-…`, which the `*` covers.

   So far only the path from Playwright is confirmed. The profile has not yet been tried on
   a real Ubuntu 24.04 x64; that proof follows (T-303). If the profile does not take effect
   and the export still ends with `pdf.sandbox_unavailable`, `QUILTOR_PDF_SANDBOX=off`
   (option 3) is the reliable fallback, with the warning given there.

3. **`QUILTOR_PDF_SANDBOX=off` as the last resort.** That starts Chromium without its
   sandbox. A page the renderer loads can then escape the process through a Chromium
   bug. The server writes the warning `pdf.sandbox_disabled` to the log at **every
   start**.

You can also set `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, but it
lifts the restriction **for every program on the machine**, not only Quiltor. CI does
that on its throwaway runners; on a server that does more, option 2 is the better choice.

There is no silent fallback to "no sandbox". Every failed export logs a
`pdf.render_failed` event with a category (`sandbox_unavailable`,
`browser_launch_failed`, `timeout`, `page_error`, `unknown`) and the exit code, never
the renderer's own text, which can contain the render URL and its token.
`quiltor config` lists `QUILTOR_PDF_SANDBOX`; `quiltor run` follows it too when it exports a PDF
with an installed Chrome or Edge.

Sessions live in process memory. Restarting the container therefore signs web users out.

Where the server log lives, how to find an error ID in it and how to set the log level and log file is described in [`docs/operations/logging.md`](logging.md).

### Two Quiltor processes on one data folder

Two Quiltor processes on the same data folder are not supported; if in doubt, end all of them
and start one. That includes the desktop app beside a server and a new container that starts
while the old one still runs. A second start destroys no running jobs and takes no port in use,
but saving, restoring and deleting at the same time is not protected everywhere between two
processes.

- **If one crashes while another runs, its AI jobs stay behind** until a Quiltor starts again; a
  start beside the living one frees them too. Until then they block: a running job of the server
  AI stops the server AI of **all** accounts, and cancelling it does not free it. A running job of
  the in-browser AI blocks only its own account, for a little over two hours at most. The message
  that the other job ends on its own after a few minutes is not true in this case. A server AI job
  freed this way runs once more; if that process crashes as well, the job fails. An orderly end
  counts as a retry too, even when Quiltor runs alone: quit it twice during the same server AI
  job and the job fails (`runtime_unavailable`).
- **If you always start the new Quiltor before ending the old one** (rolling update): the next
  start frees a job left behind; without a restart it stays.
- **An older version beside it** does not know this rule. When it starts, it aborts running jobs.
- Quiltor recognises the others by lock files in `data/.quiltor-processes`. On a drive without
  file locks the rule does not apply: every start aborts the running jobs there. Do not delete
  the folder while a Quiltor runs.
- **What interrupted imports and backups leave behind** is removed in the background by a
  Quiltor that was alone on the data folder when it started, once it is older than 24 hours. The
  log then says `storage.staging_swept` with the count. Beside another Quiltor, on a drive
  without file locks or in linked subfolders of the data folder it removes nothing.
- **A map image that nothing uses any more** is removed when its world is opened, after 30 days at
  the earliest. It stays as long as a place, the trash, a saved version or an automatic backup in
  the rotation refers to it. If one version or backup cannot be read, Quiltor removes nothing in
  that world. The 30 days start again when you restore a version or a backup, or settle a
  synchronization conflict with the other device's copy. They go on when synchronizing only takes
  over the newer state of another device.
- If a start waits too long for another one, the log says `startup.lock_timeout`. It then goes
  on, but later starts do not see it.

### Prebuilt container images

A version bump in `VERSION` on `main` triggers the release pipeline. Its configured image tags are:

```text
ghcr.io/tim3399/quiltor:<version>
ghcr.io/tim3399/quiltor:latest
```

Use the release assets and completed workflow runs to check which version is available.

## CLI

The `quiltor` CLI is available in pip/pipx installations.

Default location for data, runtime, and model:

```text
~/.quiltor/
```

Override with:

```text
QUILTOR_HOME
```

Models can be kept elsewhere, for example to share them with other tools:

```text
QUILTOR_MODELS_DIR
```

The folder must exist (Quiltor does not create it) and contains `gguf/*.gguf` for llama.cpp
and `mlx/<model>/` with `config.json` for MLX. Without the variable everything stays under
`QUILTOR_HOME/models`. The runtime and llama-server always stay under `QUILTOR_HOME`;
existing models are not moved.

Important commands:

```bash
quiltor install
quiltor
quiltor run 8080
quiltor run --print-token

quiltor config set <KEY> <VALUE>
quiltor config get <KEY>
quiltor config list
quiltor config unset <KEY>
quiltor config path

quiltor --version
```

`quiltor install` guides the local setup. Keycloak is optional by default; German writing tools and the local assistant can be installed during setup.

For Docker, environment variables remain the primary configuration path.
