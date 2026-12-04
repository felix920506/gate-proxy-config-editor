<img src="assets/icon.svg" width="64" height="64" alt="">

# Gate Lite Config Editor

A web editor for the **lite mode** of [Gate](https://gate.minekube.com/guide/lite),
the Minecraft reverse proxy by Minekube. Live at
<https://felix920506.github.io/gate-proxy-config-editor/>.

The editor holds a **workspace** of one or more Gate proxies, each in its own tab.
You can link a route on one proxy to another proxy to describe a chain, and the
editor checks that the proxies agree (see [Chained proxies](#chained-proxies)).
Each proxy is one of:

- **Local**: edited in the browser, then copied or downloaded as `config.yml`.
- **Server**: managed by the small backend running next to that Gate, which
  writes its config file after you confirm the changes (see
  [Server mode](#server-mode)).

What the editor handles:

- Mapping domains to backends (wildcards like `*.example.com` work)
- Turning proxy protocol on or off for each route, and choosing whether Gate
  accepts proxy protocol from upstream proxies (and which ones it trusts)
- Route order (Gate uses the first route that matches)
- Checking input as you type: bad domains, bad `host:port`, duplicate hosts

## Server mode

```sh
npm install --omit=dev
GATE_EDITOR_PASSWORD='change-me' node server/main.js --config /path/to/gate/config.yml \
  --name edge --address 203.0.113.10:25565
# open http://127.0.0.1:8080 and sign in as "admin"
```

`--name` and `--address` are optional. They only pre-fill the proxy's name and
address when it joins a workspace; links are still made by hand.

Run the server as a user that can write the config file and its directory.
The server only writes the file; it doesn't signal Gate. Check whether your Gate
version reloads its config when the file changes. If it doesn't, restart Gate
after applying.

### How applying works

- **The editor is the source of truth.** On apply, the server builds the whole
  file from the routes shown in the editor and overwrites it. Comments and
  formatting in the old file are not kept. The confirmation screen shows this.
- **Unsupported files are refused.** The editor supports only these fields:
  `config.proxyProtocol`, `config.proxyProtocolTrustedProxies`, `config.lite.enabled`,
  and `config.lite.routes[].host` / `backend` / `proxyProtocol`.
  If the file has anything else (`config.bind`, `cachePingTTL`, `fallback`, other
  top-level keys, YAML errors), apply is disabled. The UI lists the offending
  paths. Edit the file by hand to remove them, then click **Reload**.
- **You confirm before anything is written.** **Review & apply** shows a summary
  of every change (routes added, removed, changed or reordered, and lite mode
  turned on or off), any warnings, and a full diff of the file. The file is only
  written after you click **Overwrite config file**.
- **Changes made elsewhere are caught.** Each read returns a `revision`, and the
  server refuses a write that is based on an old revision (HTTP 409).
- **The old file is kept.** The previous file is copied to `<config>.bak`, and the
  new one is swapped in atomically (temp file, then rename). Symlinks are
  followed. On a single-file Docker bind mount, where rename isn't possible, the
  file is rewritten in place instead.

### Options

| Flag | Env | Default |
|---|---|---|
| `-c, --config <path>` | `GATE_EDITOR_CONFIG` | `./config.yml` |
| `-n, --name <name>` | `GATE_EDITOR_NAME` | machine hostname |
| `-a, --address <host[:port]>` (repeatable) | `GATE_EDITOR_ADDRESSES` (comma-separated) | none |
| `-l, --listen <host:port>` | `GATE_EDITOR_LISTEN` | `127.0.0.1:8080` |
| `--cors-origin <url>` (repeatable) | `GATE_EDITOR_CORS_ORIGINS` (comma-separated) | none |
| `--tls-cert <path>` / `--tls-key <path>` | `GATE_EDITOR_TLS_CERT` / `GATE_EDITOR_TLS_KEY` | plain HTTP |
| `--no-ui` | | serve the UI too |
| `--no-backup` | | write `<config>.bak` |
| | `GATE_EDITOR_USER` | `admin` |
| | `GATE_EDITOR_PASSWORD` | **required** |

Authentication is HTTP Basic. After 10 failed attempts from one address in
5 minutes, that address is blocked until the window passes. Basic auth sends the
password with every request, so if the server is reachable beyond localhost, use
`--tls-cert`/`--tls-key` or put it behind an HTTPS reverse proxy.

To use the GitHub Pages UI with your server, start the server with
`--cors-origin https://felix920506.github.io`. Then click **Connect to server…**; the server joins the workspace as a proxy.
The server must use HTTPS, because browsers block calls from an HTTPS page to a
plain-HTTP server.

### API

All endpoints use JSON. Every endpoint except `/api/health` needs Basic auth.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Liveness and discovery: `{ ok, service, apiVersion }` |
| `GET` | `/api/config` | Current file: `{ proxy: { name, addresses }, path, exists, revision, text, supported, unsupported[], model, issues[] }`, plus an `ETag` header |
| `POST` | `/api/config/preview` | Dry run. Body `{ model, revision? }`. Returns `{ changes[], diff[], text, issues[], unsupported[], blockers[], stale, canApply }` |
| `PUT` | `/api/config` | Overwrite the file. Body `{ model, revision }`, or send the revision as an `If-Match` header. Returns `{ revision, previousRevision, changes[], text }` |

A model looks like this:
`{ "enabled": true, "acceptProxyProtocol": false, "trustedProxies": ["10.0.0.0/8"], "routes": [{ "host": "a.com" | ["a.com"], "backend": "10.0.0.2:25565" | [...], "proxyProtocol": false }] }`.
Only `routes` is required. `acceptProxyProtocol` maps to `config.proxyProtocol`.
`trustedProxies` maps to `config.proxyProtocolTrustedProxies`; an empty list
means Gate's default.
`hosts`/`backends` are accepted as alternative names. Unknown fields are rejected.

When the file doesn't exist yet, its revision is `"absent"`; a `PUT` with that
revision creates the file.

Errors look like `{ "error": { "code", "message", "details"? } }`:

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_request` | Malformed body or model |
| 401 | `unauthorized` | Missing or wrong credentials |
| 409 | `revision_mismatch` | The file changed on disk since you read it |
| 422 | `invalid_model` | The new config fails validation |
| 422 | `unsupported_config` | The file on disk has unsupported fields |
| 428 | `revision_required` | No revision was sent |
| 429 | `too_many_attempts` | Too many failed logins |

Example:

```sh
REV=$(curl -s -u admin:change-me localhost:8080/api/config | jq -r .revision)
curl -s -u admin:change-me -X PUT localhost:8080/api/config \
  -H 'Content-Type: application/json' \
  -d "{\"revision\":\"$REV\",\"model\":{\"routes\":[{\"host\":\"play.example.com\",\"backend\":\"10.0.0.2:25565\",\"proxyProtocol\":true}]}}"
```

## Chained proxies

You can put Gate proxies in a chain, for example an edge Gate that sends
`play.example.com` to a regional Gate, which sends it on to the game server.
Gate lite forwards the hostname the player connected with, so the regional Gate
routes the same hostname again.

1. Add a tab for each Gate with **+ New proxy** (or **Connect to server…** for a
   Gate managed by a backend). Give each a name.
2. Optionally fill in **Address other proxies use to reach it**, e.g.
   `10.0.0.5`. Without a port, the proxy's listen port is used: the port of
   `config.bind` in its imported file, or Gate's default 25565. Give a port
   explicitly (`203.0.113.10:4000`) when NAT, a firewall or port forwarding
   changes it. A server proxy takes this from `--address`.
3. On the upstream proxy, say where each backend leads. Under every route, each
   backend has a selector: **Game server (end of chain)** or **Proxy: eu**.
   **+ Send to another proxy…** adds a proxy's address as a new backend and
   links it in one step.

Links are yours to set. A backend that happens to equal another proxy's address
is only flagged as a suggestion, not linked automatically. Links are stored in
the workspace, never in `config.yml`.

**Chain overview.** With two or more proxies, this panel shows the path traffic
takes from each entry proxy (one that no other proxy links to). It also lists
problems with the chain:

| Problem | Level |
|---|---|
| A route sends proxy protocol, but the next Gate doesn't accept it | error |
| The next Gate has no route for a forwarded host | error (warning if a wildcard is only partly covered) |
| Lite mode is turned off on the next Gate | error |
| A routing loop, or a route linked to its own proxy | error |
| The next Gate accepts proxy protocol, but the route doesn't send it | warning |
| The upstream's address isn't in the next Gate's trusted proxies (Gate's default trusts only private networks) | warning |
| A linked backend isn't the address listed for that proxy | warning |
| A backend equals another proxy's address but isn't linked | warning |

Routes involved in a problem are flagged in the editor and on the tabs.
Clicking a problem jumps to the route where it occurs.

**Flattening.** **Flatten…** in the chain overview merges two chained proxies
into one. Pick the front proxy (kept) and a rear proxy it links to. Each front
route that leads into the rear proxy is replaced, in place, by the rear proxy's
routes for the hosts it forwards, in the rear's order, so the first matching
route is still the same one. The new routes keep the rear's backends, proxy
protocol setting, other route settings and links, so a chain behind the rear
proxy continues. The front keeps its own proxy-level settings. For example:

| | Routes |
|---|---|
| front | `direct.example.com → 10.9.9.9`, `* → rear` |
| rear | `h3.leafcreate.net → 172.20.1.53:25001`, `*.games.net → 172.20.1.60` |
| front, flattened | `direct.example.com → 10.9.9.9`, `h3.leafcreate.net → 172.20.1.53:25001`, `*.games.net → 172.20.1.60` |

The preview shows the routes before and after, plus anything that changes
behaviour:
- **Unrouted hosts:** hosts the rear proxy didn't route now fall through to the
  front's later routes instead of being disconnected.
- **Mixed routes:** a route that also sends players elsewhere can't be flattened
  and is left unchanged.
- **Direct connections:** the front proxy now connects to the rear's backends
  directly, so it must be able to reach them.

You can also remove the rear proxy from the workspace if nothing else still
uses it. Its own config is never changed. For a server front proxy, the result
is written only through **Review & apply**.

**Saving the workspace.** The workspace is kept in this browser's local storage.
**Save workspace** downloads it as JSON (proxies, routes, links and server URLs,
never passwords) and **Load workspace…** restores it, e.g. on another machine.
Server passwords are kept only for the browser tab session.

**Applying to servers.** **Review & apply** covers every server proxy you've
edited, all on one screen, including the chain checks. An error in the chain
blocks the apply. The files are then written one at a time, downstream proxies
first, so new routes exist before traffic is sent to them. Each write still
checks its own file revision. If one write fails, the files already written
stay written, and the dialog lists which ones were written, which failed, and
which weren't attempted. Because the files don't change at the same moment,
switching proxy protocol on a link can make connections fail briefly between
the two writes.

Local proxies are not written anywhere: download each one's `config.yml`
(named after the proxy when the workspace has several).

**Notes:**

- **Trust check:** this uses the upstream proxy's listed address. If it
  connects out from a different IP, treat that warning as a hint.
- **Separate servers:** to use the editor served by one backend with the
  others, start the others with `--cors-origin <that backend's URL>`.

## Local proxies

Open the Pages site, or serve the folder yourself (`python3 -m http.server`).
**Import config…** (in the top bar, or in a local proxy's settings) loads an
existing `config.yml` from a file or pasted text, either as a new proxy or into
the selected one. Only the `lite` section (and the proxy protocol settings) are
edited; every other setting in the file is kept.

## Project layout

```
index.html               page markup
src/gate-lite-config.js  core logic (no DOM, no hard dependencies)
src/gate-lite-chain.js   chained-proxy analysis (links, checks, traffic tree, apply order)
src/app.js               browser UI (workspace of local and server proxies)
src/style.css            styles (light and dark)
server/main.js           CLI entry point
server/handler.js        HTTP API, auth, CORS, static file serving
server/config-store.js   file revisions, write lock, atomic write and backup
test/                    node:test tests for the core and the server
```

`src/gate-lite-config.js` is a plain ES module and is shared by the browser UI and
the server. Pass it the [`yaml`](https://eemeli.org/yaml/) package for YAML input
and output. It provides:

- converting between config files and the model: `parseConfigYaml` / `renderConfigYaml`
- validation: `validateModel`
- strict checks: `findUnsupportedFields`, `modelFromInput`
- change summaries: `diffModels`, `diffLines`

`src/gate-lite-chain.js` analyses several proxies together. Links are stored on
each route as `route.targets` (`{ "host:port": proxyId }`); `setLink(route,
backend, proxyId)` and `linkedProxy(route, backend)` manage them. Pass
`analyzeChain([{ id, name, addresses, model }])` and it returns
`{ links, issues, tree, proxyForAddress }`. `downstreamFirst(ids, links)` gives
a safe order to apply changes in, and `flattenChain(front, rear)` merges a rear
proxy's routes into the front one (`{ model, replaced, notes, canFlatten }`).

## Tests

```sh
npm install
npm test
```
