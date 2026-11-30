<img src="assets/icon.svg" width="64" height="64" alt="">

# Gate Lite Config Editor

A static, single-page web editor for the **lite mode** of
[Gate](https://gate.minekube.com/guide/lite), the Minecraft reverse proxy by Minekube.

- Map domains (wildcards like `*.example.com` work) to backend servers
- Turn proxy protocol on or off for each route
- Change the route order (Gate uses the first route that matches)
- Checks your input as you type: bad domains, bad `host:port` values, duplicate hosts
- Open or paste an existing `config.yml`. The editor replaces only `config.lite.enabled`
  and `config.lite.routes`. All other settings and comments stay as they were, and so
  do other route keys such as `cachePingTTL` and `fallback`.
- Copy or download the result as `config.yml`. Your draft is saved in the browser.

## Project layout

```
index.html               page markup
src/gate-lite-config.js  core logic (no DOM, no hard dependencies)
src/app.js               browser UI that connects the core to the DOM
src/style.css            styles (light and dark)
test/                    node:test tests for the core
```

### Core module

`src/gate-lite-config.js` is a plain ES module. Any other front end (a CLI, a VS Code
extension, Electron, a bot) can reuse it. To work with YAML, pass in the
[`yaml`](https://eemeli.org/yaml/) package:

```js
import * as YAML from 'yaml';
import { parseConfigYaml, renderConfigYaml, validateModel, createRoute } from './src/gate-lite-config.js';

const text = fs.readFileSync('config.yml', 'utf8');
const model = parseConfigYaml(text, YAML);          // { enabled, routes: [{ hosts, backends, proxyProtocol, extra }] }
model.routes.push(createRoute({ host: 'new.example.com', backend: '10.0.0.5:25565', proxyProtocol: true }));
console.log(validateModel(model));                  // [{ level, routeIndex, field, message }]
fs.writeFileSync('config.yml', renderConfigYaml(model, YAML, text));
```

If you don't want YAML, use the plain-object functions instead: `modelFromConfig` and
`applyModelToConfig`.

## Run locally

ES modules don't load from `file://`, so serve the folder with any static server:

```sh
python3 -m http.server 8000   # then open http://localhost:8000
```

The browser loads `yaml` from jsDelivr, pinned to version 2.6.1.

## Deploy to GitHub Pages

Push to GitHub. Then go to **Settings → Pages**, choose **Deploy from a branch**, and pick
`main` with the `/ (root)` folder. There's no build step.

## Tests

```sh
npm install
npm test
```
