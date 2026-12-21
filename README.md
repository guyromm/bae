# Bae: Browser App Engine

<p align="center"><img src="docs/bae-logo.png" alt="Bae: Browser App Engine" width="480"></p>

Bae is a browser extension that runs **apps** on your own data, inside your own browser.

An app is a small package with its own version history. It works with one website you already use, such as your bank,
your messages or a marketplace, and turns what that site shows you into tables you own. You can then search them,
chart them, join them with other apps' tables, or export them. The data stays in a local SQLite database in the browser.
It goes to other people only if you join a trust group and the app's tables are marked as shared.

What the engine provides to apps:

- **Local storage**: SQLite (WASM) on the browser's private file system, with schema migrations, snapshots and backups.
- **Capture**: the responses a site sends to your browser while you use it, recorded as they arrive. Apps read these
  through SQL views; nothing parses the page's HTML.
- **Dashboards**: each app's own screens, in a sandboxed frame, plus an engine Home that shows every installed app
  and what it did today.
- **Privacy controls**: an app can declare itself private. Its tables are then readable only by itself and by apps
  you approve, its logins are kept apart from every app's SQL, and none of its data is shared.
- **Distribution**: apps arrive and update peer to peer (WebRTC). Each app shows who wrote it (commits verified
  against GitHub signing keys), which sites it works on, and what, if anything, it shares. Data is exchanged only
  with peers in your trust group.

## How it fits together

- **Service worker** (`src/background/`): records responses (CDP `Network.*`) and relays database messages.
- **Offscreen document** (`src/offscreen/`): hosts the SQLite worker, the P2P node and a compute sandbox (MV3 does
  not allow DOM or WASM in the service worker).
- **SQLite worker** (`src/worker/`): `@sqlite.org/sqlite-wasm` on OPFS. It owns the single connection, runs
  scheduled jobs (snapshots, backups) and the schema migrations.
- **Apps** (`apps/<slug>/`, each its own git repo): a manifest, schema (`*.TABLE.sql`, `*.VIEW.sql`, migrations),
  an optional in-page helper that navigates the site the way you would, a dashboard and a snapshot map. Apps are
  stored in the database's own git store and can be updated from peers. They are not part of this repository.
- **Dashboard** (`src/dashboard-host/`): a Svelte shell; app dashboards run in a sandboxed iframe.
- **P2P** (WebRTC via trystero, WebTorrent for bulk data): peers exchange app code and, inside a trust group only,
  data. Data rooms need a shared trust-group secret, so an install without one shares no data with anyone.

The raw capture table `r` is the source of truth; every app table is derived from it and can be rebuilt.

## Build and install

Requirements: Node.js 20+ and a Chromium-based browser (Chrome for Testing works well for development).

```sh
npm ci
npm run build          # writes the unpacked extension to dist/
```

Load `dist/` once at `chrome://extensions` (Developer mode → Load unpacked). After that, every build writes
`dist/build-stamp.txt` and the extension reloads itself.

When the extension is running with a live database, build with `./build.sh` instead of `npm run build`: it stops
the browser first so SQLite releases its OPFS handles, then starts it again. A bare rebuild under a running browser
can leave the database worker unable to reopen its files.

## Running a development instance

The dev tooling (`tmux.sh`, `tools/`) runs the browser, monitors and helpers as tmux workers:

```sh
cp instance.example.env .env                         # per-host settings; every key is optional
cp dev-instance.example.json .dev-instance.json      # trust and credentials; never commit it
source ./tmux.sh && start chrome
```

`.env` and `.dev-instance.json` are gitignored and must stay that way. `tools/db.mjs` runs SQL against the live
database over CDP, for observation and debugging.

## Installing an app from its repository

Apps normally arrive over P2P and wait, switched off, for you to enable them on the Apps page. To install one from its
git repository instead (to develop it, or before any peer has it):

```sh
git clone <app repository> apps/<slug>
./app <slug> push        # stores the repo in the extension's database and registers the app, switched off
```

Then enable it on the Apps page: that creates its tables and starts it. `./app <slug> push` again after each commit
installs the new revision; `./app <slug> status` shows what is installed. The extension must be running, because
`./app` talks to its database over CDP like `tools/db.mjs`.

Further reading: `docs/APP-AUTHORING.md` (writing an app), `docs/APP-COLLECTOR-RULES.md` (an app's in-page helper),
`docs/APP-SCHEMA-MIGRATIONS.md` (schema changes ship an up + down migration), `docs/P2P-SEED-SERVING.md` and
`docs/P2P-RANGE-SEEDS.md` (how data moves between peers).

## Responsible use

Bae records what sites send to your browser while you are logged in to them. You are responsible for complying with
those sites' terms and with the privacy law that applies to the data your apps keep. Keep shared data inside your own
trust group.

## License

Apache License 2.0, see [LICENSE](LICENSE).
