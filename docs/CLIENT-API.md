# The API Pistomp-Mobile needs

A write-up for TreeFall: what a second front end (the phone app) needs from the platform, what it does today to get it, and a proposal for a versioned client API with an extension interface in mod-ui.

## The problem

Pistomp-Mobile is another interface to the same rig, like the LCD. Today it gets what it needs three ways:

1. **MOD-UI's HTTP and WebSocket endpoints.** They were built for MOD's own web UI, are undocumented as a client API, and behave differently on MOD Desktop and pi-Stomp.
2. **pi-Stomp side channels.** It reads `~/data/last.json` through nginx and uses the `pi_stomp_set` HTTP patch.
3. **Three helper services plus nginx that it installs itself.** The audio service handles ALSA and a passive JACK meter, the Wi-Fi service handles NetworkManager and power, and the screens service stores screen packs.

Any of these can break on an OS update, and a reflash wipes the helpers. Every new client (foot controller, TouchOSC bridge, a web dashboard) would have to rediscover the same tricks.

**Goal:** one documented, versioned API in mod-ui that every client uses — the phone app, pi-stomp's LCD, and future ones — plus a way to install add-ons that survives upgrades.

## What it uses today

| Need | How Pistomp-Mobile does it today | Trouble |
|---|---|---|
| List / load pedalboards | `GET /pedalboard/list`, `GET /reset/` then `/pedalboard/load_bundle/` | Without the reset, plugins stack up. The reset is destructive, so a mistaken call wipes the live graph |
| Which board is loaded | `GET /pedalboard/current`, falling back to `~/data/last.json` (served by our nginx) | No push event; it polls |
| Board contents | `GET /pedalboard/info/?bundlepath=` plus `GET /effect/get?uri=` per plugin (colour/category), connections for signal order, MIDI CCs from info | Info is **disk** state; the client merges it with live WebSocket echoes to get real values |
| Change a knob / bypass | WebSocket `param_set /graph/<inst>/<sym> <v>`, `:bypass` for stomps; HTTP fallbacks `pi_stomp_set` (pi-Stomp patch) and `paramhmi_set` | Two message formats come back (`/graph/x sym v` and `/graph/x/sym v`). The client suppresses its own bypass echoes |
| Live updates | WebSocket `param_set`; answers `ping`/`pong` and echoes `data_ready` | Text protocol, no versioning |
| Snapshots | `GET /snapshot/list`, `/snapshot/load?id=`, `POST /snapshot/save` | Pistomp-Mobile can't see the **current** snapshot or learn when the LCD or a footswitch changes it |
| Save | `POST /pedalboard/save` (form: `title`, `asNew`) | — |
| Mixer (input gain, output, DAC EQ) | Own service on top of pi-stomp's `audiocard` + `alsactl store` | Needs pi-stomp's internals and root to persist |
| Level meters | Own passive JACK client (`pistomp-mobile-vu`) | A second JACK client, same issue as the tuner |
| Wi-Fi mode / networks, shutdown, reboot | Own root service (NetworkManager, systemctl) | Duplicates the pi-Stomp System menu |
| Custom screens storage | Own service, `/home/pistomp/data/screens/` | — |

## Proposed client API (mod-ui, v1)

Principles: versioned under `/api/v1`, a capabilities endpoint so clients don't guess the platform, **live state as the source of truth**, one JSON event stream, same-origin by default.

### Discovery

```
GET /api/v1/info
→ { "apiVersion": 1, "modUi": "3.0-16", "platform": "pi-stomp", "hardware": "v3",
    "capabilities": ["snapshots", "mixer", "levels", "tuner", "transport", "system.power", "system.network"] }
```

### State and control (REST)

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/pedalboards` | bundle, title, broken |
| GET | `/api/v1/pedalboards/current` | **Live** state: bundle, title, dirty, bpm, snapshot `{index, name}`, plugins `[{instance, uri, label, color, category, bypassed, ports: [{symbol, value, min, max, unit, midiCC}]}]`, connections |
| POST | `/api/v1/pedalboards/load` | `{bundle}` — one atomic call, no client-side reset |
| POST | `/api/v1/pedalboards/current/save` | `{title?, asNew?}` |
| GET | `/api/v1/snapshots` | list + current index |
| POST | `/api/v1/snapshots/load` · `/save` · `/save-as` | `{index}` / — / `{name}` |
| POST | `/api/v1/plugins/{instance}/params` | `{symbol: value, …}` |
| POST | `/api/v1/plugins/{instance}/bypass` | `{bypassed}` |
| GET/POST | `/api/v1/transport` | bpm, rolling |
| GET/POST | `/api/v1/mixer` | controls with real dB ranges; writes persist (debounced) |

### Events (WebSocket `/api/v1/events`, JSON)

On connect the server sends `hello` with the full current state, then deltas:

| Event | Payload |
|---|---|
| `pedalboard.loading` / `pedalboard.loaded` | `{bundle, title}` |
| `snapshot.changed` | `{index, name}` |
| `param.changed` | `{instance, symbol, value, source}` — source `ui`, `lcd`, `midi`, `client` (no echo guessing) |
| `bypass.changed` | `{instance, bypassed, source}` |
| `pedalboard.dirty` | `{dirty}` |
| `transport.changed` | `{bpm, rolling}` |
| `mixer.changed` | `{control, valueDb}` |
| `levels` | `{inL, inR, outL, outR}` ~20 Hz, **only while subscribed** |
| `tuner` | `{hz, note, cents}` only while subscribed — the tuner living in MOD, as you suggested |

Clients opt in to the high-rate streams: `{"subscribe": ["levels", "tuner"]}`. The LCD could consume the same events.

### Extension interface

An extension is a folder with a manifest, installed as a package (from the pistomp apt repo) or into a user folder:

```json
{
  "name": "pistomp-mobile",
  "version": "1.3.0",
  "apiVersion": 1,
  "static": "dist/",
  "routes": "api.py",
  "permissions": ["system.power", "system.network", "mixer"]
}
```

| An extension can | So that |
|---|---|
| Serve a static web app at `/ext/<name>/` (or its own port) | No separate nginx; same origin as the API |
| Register routes under `/api/v1/ext/<name>/` | Add-on features (e.g. screen-pack storage) without their own service |
| Subscribe to events | Same live state as every other client |
| Store data in `/home/pistomp/data/extensions/<name>/` | Survives upgrades (and reflashes, if `data/` is kept) |
| Declare permissions | Power, network and mixer actions are explicit and auditable instead of a root helper |
| Fail in isolation | A broken extension is disabled and logged; mod-ui keeps running |

### Extensions in the pi-Stomp updater

Extensions get **their own section in the pi-Stomp updater**, separate from OS packages:

- **Listing:** installed extensions appear with their version, source and changelog. Each can be updated, rolled back to the previous version, disabled or removed on its own.
- **Sources:** each extension declares where its updates come from. That can be an apt suite or repo (TreeFall's GitHub Pages repo already supports suites), or a simple index JSON with release URLs, so third-party developers can publish without going through TreeFall.
- **Compatibility:** the updater only offers a version whose `apiVersion` the installed mod-ui supports, and holds an extension back, with a note, when an OS update would break it.
- **Data:** updates never touch `/home/pistomp/data/extensions/<name>/`.
- **Reflash recovery:** the updater keeps `data/extensions/installed.json` (name, source, version). After a reflash it offers to reinstall everything on that list, which fixes "a new image wipes Pistomp-Mobile".

## What Pistomp-Mobile could then drop

| Today | With the API |
|---|---|
| nginx site on :8080 proxying MOD | Static app served as an extension |
| Polling `last.json`, `/pedalboard/current` | `pedalboard.loaded`, `snapshot.changed` events |
| Merging disk info with WebSocket echoes, bypass echo suppression | `GET …/current` + `source` on events |
| `pi_stomp_set` / `paramhmi_set` fallbacks, the `/reset/` dance | `params`, `bypass`, `load` endpoints |
| `jack_vu_meter.py` second JACK client | `levels` events |
| `pistomp-audio-api` | `/api/v1/mixer` |
| `pistomp-wifi-api` (root) | `system.*` capabilities, or extension routes with permissions |
| `pistomp-screens-api` | Extension routes + storage |

## Suggested order

1. **Read-only first:** `info`, live `pedalboards/current`, the JSON event stream with pedalboard, snapshot and param events. This is the biggest win and doesn't risk the audio path.
2. **Writes:** params, bypass, snapshots, load, save.
3. **Levels + tuner in MOD**, subscription-based.
4. **Extension manifest**, static hosting, routes, storage, and an **Extensions section in the updater** (per-extension updates, compatibility check, reinstall after reflash).
5. **Mixer and system**, possibly as pi-stomp-provided extensions.

## Open questions

- Should the API live in mod-ui itself, or a small service beside it that mod-ui feeds?
- Is it OK for events to carry a `source` field? That needs changes where the LCD and MIDI write params.
- Is there a preferred auth model if clients ever connect from outside the hotspot/LAN?
- Which pieces should be extensions shipped by pi-stomp (system, mixer) and which belong in mod-ui core?
- For updater sources: one TreeFall-curated apt suite for extensions, per-developer repos, or both?
