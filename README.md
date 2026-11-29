# ps5rtmpbridge

A headless PlayStation 5 Remote Play capture bridge. It connects to a PS5 on your LAN with Sony's Remote Play protocol (via [chiaki-ng](https://github.com/streetpea/chiaki-ng)'s libchiaki), takes the console's H.264/HEVC video and Opus audio **without decoding or rendering anything**, and pushes it to one or two RTMP servers, such as [datarhei Restreamer](https://github.com/datarhei/restreamer). Everything is controlled from a small web UI on port `8088`.

```
 PS5 ──Remote Play (UDP 9295-9297)──▶ ps5bridge ──NUT over FIFO──▶ FFmpeg ──RTMP──▶ Restreamer / YouTube / …
          (libchiaki, no decoder)     raw H.264/HEVC + PCM          copy video, Opus→AAC
                         ▲                                              ▲
                         └──────── Node.js supervisor + web UI ─────────┘
```

## How it works

chiaki-ng has no headless streaming mode: its `chiaki-cli` only does `discover` and `wakeup`, and the stream session lives in the Qt GUI. This repository therefore contains a small C program, `ps5bridge` ([`bridge/`](bridge)), that links libchiaki directly:

| Command | What it does |
| --- | --- |
| `ps5bridge discover` | UDP search on port 9302 (broadcast or a specific IP), prints consoles as JSON |
| `ps5bridge wakeup` | Wakes a paired PS5 from rest mode |
| `ps5bridge register` | Pairs with the PS5 using the PSN Account-ID and the 8-digit PIN; prints the registration keys |
| `ps5bridge stream` | Runs a Remote Play session and writes the stream to a named pipe |

In `stream` mode libchiaki's `video_sample_cb` hands over each Annex-B access unit exactly as the PS5 sent it. Audio arrives as Opus and is turned into 48 kHz PCM with libchiaki's own Opus decoder. Both are timestamped against one monotonic clock and muxed (libavformat, no re-encoding) into a NUT stream on a FIFO. FFmpeg reads that FIFO and does `-c:v copy` (or libx264 if you choose transcoding) plus AAC audio, then pushes FLV to RTMP.

The FIFO decouples the two halves. If the RTMP server drops, only FFmpeg restarts: the Remote Play session stays up, `ps5bridge` requests a fresh IDR frame and resumes at the next keyframe. If the PS5 drops, the supervisor restarts the session with exponential backoff, waking the console first if needed.

The backend ([`server/`](server)) is Node.js 22 + TypeScript (Fastify). It supervises both processes, keeps configuration in `/data/config.json`, and exposes a REST API plus Server-Sent Events for live status and logs. The UI ([`web/`](web)) is React + Vite + Tailwind.

## Deploy with Dockhand

1. In Dockhand, create a new stack from Git: repository `https://github.com/irqnet/ps5rtmpbridge`, branch `main`, compose file `docker-compose.yml`.
2. Optionally set `APP_PASSWORD` (see [Security](#security)).
3. Deploy. Dockhand builds `ps5rtmpbridge:local` from the `Dockerfile`. The first build compiles libchiaki and takes a few minutes; later builds reuse the cached layers.
4. Open `http://<docker-host>:8088`.

**Updating:** redeploy the stack in Dockhand. `pull_policy: build` in `docker-compose.yml` makes every deploy rebuild the image from the current Git state. The footer of the web UI shows when the running UI was built, so you can check that the update arrived. If an older checkout of the stack lacks `pull_policy: build`, rebuild once by hand (`docker compose up -d --build`, or remove the `ps5rtmpbridge:local` image and deploy again).

The same works with plain Docker: `docker compose up -d --build`.

The stack uses `network_mode: host`. That is what makes broadcast discovery work and lets the bridge push to a Restreamer on the same machine at `rtmp://127.0.0.1:1935`. A bridge-network variant (with the Remote Play ports) is commented out in `docker-compose.yml`. In that mode, enter the PS5 IP manually.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8088` | Web UI and API port |
| `TZ` | `Europe/Berlin` | Time zone for logs |
| `APP_PASSWORD` | empty | Require this password to use the UI/API |
| `AUTH_TRUST_HEADER` | empty | Trust requests carrying this header, e.g. `Cf-Access-Authenticated-User-Email` |
| `API_TOKEN` | empty | Accept `Authorization: Bearer <token>` on the API, e.g. for [Home Assistant](#home-assistant) |
| `DATA_DIR` | `/data` | Where `config.json` lives |

## Pair the PS5

1. **PS5 network.** Give the console a fixed IP. If it lives in another VLAN, allow UDP 9295-9297 and 9302 and TCP 9295 between the Docker host and the PS5.
2. **Remote Play.** On the PS5: *Settings → System → Remote Play → Enable Remote Play*. For waking from rest mode, also enable *Settings → System → Power Saving → Features Available in Rest Mode → Stay Connected to the Internet* and *Enable Turning On PS5 from Network*.
3. **Find it.** In the UI, open **PS5** and click *Scan the local network*, or type the IP address.
4. **PSN Account-ID.** The account ID of the PSN user on the console, as Base64 (12 characters ending in `=`). The easiest way to get it is chiaki-ng on a desktop: open the console registration and use its PSN login (*Get Account ID*), or run `scripts/psn-account-id.py` from the chiaki-ng repository. If you only have the decimal account number, paste that: the UI converts it.
5. **PIN.** On the PS5: *Settings → System → Remote Play → Pair Device*. Enter the 8-digit code within a few minutes and click *Pair PS5*.

The resulting registration keys are stored in `/data/config.json` and never sent to the browser.

If your PS5 user has a 4-digit login passcode, enter it under *PS5 login passcode*; Remote Play asks for it at connect time.

## Connect to datarhei Restreamer

1. In Restreamer, enable its RTMP server (*System → RTMP*), then add a channel and choose the *RTMP server* video source. Restreamer shows the push address for that channel, including any token.
2. In the bridge, open **Output** and paste that address as the primary server URL. You can paste the full address into *Server URL*, or split off the stream key and `?token=…` into their own fields. The bridge joins them as `<url>/<key>?<query>`.
3. With host networking on the same machine, use `127.0.0.1` as the host, e.g. `rtmp://127.0.0.1:1935/…`.
4. Back on **Stream**, click *Start stream*. The signal chain shows each hop: console, Remote Play, FFmpeg, RTMP.

A second RTMP server is optional. Both are fed by FFmpeg's `tee` muxer: if the primary drops, the output restarts and reconnects; if the secondary drops, the primary keeps going.

### Viewer count (optional)

The bridge can show how many people are watching your Restreamer channel, on the dashboard and as a Home Assistant sensor. Open **Output → Viewer count from Restreamer**, switch it on and enter:

- the address you open the Restreamer UI with, e.g. `http://192.168.1.10:8080` (without `/ui`),
- the Restreamer login (username and password). The bridge logs in to the Core API (`/api/login`) and renews the token itself.

*Test connection* checks the login and lists your channels. By default the bridge watches the channel whose id is in the RTMP push address (`…/<channel-id>.stream`); you can pick another channel instead.

The count follows the Restreamer UI: active HLS, RTMP and SRT sessions on that channel that are currently receiving data (`GET /api/v3/session/active`). Restreamer's own processes and the bridge's push are not counted. The value is read every 10 seconds. Without this setting nothing changes.

### Video and audio choices

- **Pass through** (default) forwards the PS5's video untouched: near-zero CPU, no added latency. Use H.264 on the PS5 side for this.
- **Transcode to H.264** re-encodes with libx264 (`-tune zerolatency`), for lowering bitrate or resolution, or turning HEVC into H.264.
- **HEVC pass-through** only works with Enhanced-RTMP servers. Classic RTMP (and most Restreamer setups) need H.264.
- Audio is always AAC (128-256 kbit/s), since RTMP doesn't carry Opus.

## Install on your phone

The UI is a Progressive Web App: on a phone it has a bottom tab bar and the stream controls (start/stop, wake, restart) sit in a bar within thumb reach. To install it as an app with its own icon:

- **Android (Chrome, Edge, Samsung Internet):** open the bridge and tap *Install app* in the header, or use the browser menu, *Install app* / *Add to Home screen*.
- **iPhone/iPad (Safari):** tap *Share*, then *Add to Home Screen*.

Browsers only allow installing over **HTTPS** (or `http://localhost`). A plain `http://192.168.x.x:8088` still works in the browser, but won't offer installation. Put the bridge behind HTTPS, for example:

- a Cloudflare Tunnel (`https://ps5.example.com` → `http://<docker-host>:8088`), ideally with Cloudflare Access in front and `AUTH_TRUST_HEADER=Cf-Access-Authenticated-User-Email`;
- or a reverse proxy with a certificate (Caddy, Traefik, Nginx Proxy Manager…). The live status uses Server-Sent Events on `/api/events`, so disable response buffering for that path if your proxy buffers (Nginx: `proxy_buffering off;`).

The installed app only caches its own shell; status, logs and controls always come live from the bridge.

## Security

The UI can pair consoles and holds your Remote Play keys, so don't expose it unprotected.

- `APP_PASSWORD` enables a login page with a signed, HttpOnly session cookie (30 days). Changing the password signs everybody out.
- `AUTH_TRUST_HEADER` trusts an identity header added by an authenticating proxy (Cloudflare Access/Tunnel, Authelia, oauth2-proxy, …). Only use it when port 8088 is reachable exclusively through that proxy, because anyone who can reach the port directly could set the header.
- `API_TOKEN` lets machine clients (such as Home Assistant) call the API with `Authorization: Bearer <token>`. It turns authentication on, so set it together with `APP_PASSWORD` or `AUTH_TRUST_HEADER`; on its own it locks the browser UI out. Generate one with `openssl rand -hex 32`.
- With none of them set, there is no authentication. Keep it on a trusted LAN.
- `/api/health` is always public so Docker/Dockhand can check it.

## Things to know

- **The console must be awake and logged in.** With *Wake the PS5 before connecting* on, the bridge wakes it from rest mode and waits up to 90 s for it to boot.
- **Only one Remote Play client at a time.** If you connect with the PS Remote Play app or chiaki-ng elsewhere, the bridge's session ends (it will retry with backoff).
- **Use a separate PSN account for the bridge.** A Remote Play session belongs to the PSN user it was paired with. If you pair the bridge with the same account you play on, turning on the DualSense at the console and logging in as that user can make the PS5 end the bridge's session. Add a second user to the PS5 (a free PSN account is enough), enable Remote Play for it, and pair the bridge with *that* account's Account-ID, generating the pairing PIN while that user is logged in on the PS5. You then play as yourself while the bridge watches as the second user. Turning on *Hide Remote Play Connection Status Pop-Up* under *Settings → System → Remote Play* keeps the "Remote Play connected" banner off your screen.
- **If the console still ends the session**, the bridge logs the exact reason the PS5 gave ("PS5 ended the Remote Play session: …") and retries every few seconds (at most every 15 s) instead of backing off to the full reconnect delay.
- **Protected content.** The PS5 blanks Remote Play for some apps and cut-scenes, the same as in the official app.
- **Rate and latency.** The video is whatever the PS5's encoder sends. Remote Play adapts quality to network conditions; a wired connection for both PS5 and Docker host gives the most stable picture.

## Home Assistant

`custom_components/ps5rtmpbridge` is a Home Assistant integration (HACS compatible) that shows the bridge as a device.

**Install.** In HACS, open *⋮ → Custom repositories*, add `https://github.com/irqnet/ps5rtmpbridge` with type *Integration*, download *PS5 RTMP Bridge* and restart Home Assistant. Without HACS, copy `custom_components/ps5rtmpbridge` into your Home Assistant `config/custom_components/` folder and restart.

**Set up.** *Settings → Devices & services → Add integration → PS5 RTMP Bridge*, then enter the Docker host's IP and port `8088`. If the bridge has authentication, enter the `API_TOKEN` (recommended) or the `APP_PASSWORD`. If the credentials change later, Home Assistant asks you to re-authenticate. The update interval (default 10 s) is under *Configure*.

| Entity | |
| --- | --- |
| Switch *Stream* | Starts / stops the pipeline. On while waking, connecting, streaming or reconnecting |
| Button *Wake PS5*, *Restart stream*, *Restart RTMP output* | Same as the buttons in the web UI |
| Sensor *State* | `idle`, `waking`, `connecting`, `streaming`, `reconnecting`, `stopping`, `error` (error and reconnect details as attributes) |
| Sensor *PS5* | `ready`, `standby` (rest mode), `unreachable`, `unknown` |
| Sensor *Viewers* | Viewers of the Restreamer channel (channel, per-protocol counts and bandwidth as attributes; unknown when the viewer count is not set up) |
| Sensors | Running app, RTMP bitrate and frame rate, Remote Play bitrate and frame rate, resolution, dropped / lost frames, *Streaming since*, *Remote Play connected since* |
| Binary sensors | *RTMP* and *Remote Play* connectivity, *Problem* (state is `error`) |
| Diagnostic | Codec, output restarts, reconnect attempt, paired, PS5 system version (disabled by default) |

Example: start streaming when the PS5 wakes up. Entity IDs follow the device name, which is the PS5 nickname from pairing (here the fallback `PS5 RTMP Bridge`).

```yaml
triggers:
  - trigger: state
    entity_id: sensor.ps5_rtmp_bridge_ps5
    to: ready
actions:
  - action: switch.turn_on
    target:
      entity_id: switch.ps5_rtmp_bridge_stream
```

Tests: `pip install pytest-homeassistant-custom-component && pytest`.

## API

All endpoints are under `/api` and require authentication when enabled (session cookie, trusted header, or `Authorization: Bearer <API_TOKEN>`).

| Method | Path | |
| --- | --- | --- |
| GET | `/health` | Health and pipeline state (public) |
| GET | `/status` | Full status (console, session, output, reconnect, viewers) |
| GET | `/events` | SSE stream: `status` and `log` events |
| GET/DELETE | `/logs?since=<id>` | Log backlog / clear |
| GET/PUT | `/config` | Read / update configuration (partial updates allowed) |
| POST | `/discover` | `{ host? }` scan broadcast or a specific IP |
| POST/DELETE | `/register` | `{ host, accountId, pin }` pair / remove pairing |
| POST | `/wake` | Wake the console and wait until it's ready |
| POST | `/stream/start`, `/stream/stop`, `/stream/restart` | Pipeline control |
| POST | `/stream/restart-output` | Restart only FFmpeg, keep the Remote Play session |
| POST | `/restreamer/test` | `{ url?, username?, password? }` check the Restreamer login and list its channels |

## Development

```sh
# shim (needs a chiaki-ng checkout with submodules and the -dev packages from the Dockerfile)
git clone --recurse-submodules --branch v1.10.1 https://github.com/streetpea/chiaki-ng
cmake -S bridge -B build -G Ninja -DCHIAKI_SOURCE_DIR=$PWD/chiaki-ng && cmake --build build --target ps5bridge

# backend
cd server && npm install && DATA_DIR=./data PS5BRIDGE_BIN=../build/ps5bridge npm run dev

# frontend (proxies /api to :8088)
cd web && npm install && npm run dev
```

`ps5bridge mux-test INPUT.h264 FIFO` feeds an H.264 file (encoded with `-bsf:v h264_metadata=aud=insert`) plus a test tone through the same muxer, which lets you test the FFmpeg/RTMP side without a console.

## License

`ps5bridge` links libchiaki, which is licensed under the GNU AGPL v3, so this project is distributed under the **AGPL-3.0** as well (see [LICENSE](LICENSE)). PlayStation, PS5 and Remote Play are trademarks of Sony Interactive Entertainment; this project is not affiliated with Sony.
