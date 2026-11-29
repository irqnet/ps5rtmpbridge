import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { BRIDGE_BIN, FFMPEG_BIN, discover, wakeup } from "./bridge.js";
import { AppConfig, configStore, isValidRtmpUrl, targetUrl } from "./config.js";
import { chiakiLevel, lineSplitter, logBus } from "./logbus.js";
import { ViewerStatus, emptyViewers } from "./restreamer.js";

export type PipelineState = "idle" | "waking" | "connecting" | "streaming" | "reconnecting" | "stopping" | "error";
export type Reachability = "unknown" | "ready" | "standby" | "unreachable";

export interface Status {
  state: PipelineState;
  error: string | null;
  since: number;
  console: {
    host: string;
    name: string;
    registered: boolean;
    reachability: Reachability;
    lastSeen: number | null;
    runningApp: string;
    systemVersion: string;
  };
  session: {
    active: boolean;
    connected: boolean;
    connectedSince: number | null;
    codec: string;
    width: number;
    height: number;
    fps: number;
    kbps: number;
    frames: number;
    framesLost: number;
    fecFailures: number;
  };
  output: {
    running: boolean;
    connected: boolean;
    connectedSince: number | null;
    fps: number;
    kbps: number;
    dropFrames: number;
    dupFrames: number;
    speed: number;
    restarts: number;
    targets: { name: string; url: string }[];
  };
  reconnect: { attempt: number; nextAt: number | null; reason: string | null };
  /** Why the PS5 last ended a Remote Play session (as reported by the console) */
  lastDisconnect: { at: number; reason: string; detail: string } | null;
  /** Viewers on the Restreamer channel (optional, see restreamer.ts) */
  viewers: ViewerStatus;
}

const FIFO_DIR = process.env.FIFO_DIR ?? "/tmp/ps5rtmpbridge";
const FIFO_PATH = path.join(FIFO_DIR, "av.nut");
const STABLE_RESET_MS = 60_000;
const WAKE_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 15_000;

/** Exit codes from bridge/src/stream.h */
const EXIT_USAGE = 2;
const EXIT_LOGIN_PIN = 12;

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function maskUrl(u: string): string {
  // hide stream keys / tokens in logs and status
  return u.replace(/(rtmps?:\/\/[^/]+\/[^/?]+\/)([^?]+)/i, (_, a, key) => a + (key.length > 4 ? key.slice(0, 2) + "…" : "…")).replace(/([?&][^=]*(?:token|key|pass|secret)[^=]*=)[^&]+/gi, "$1…");
}

function teeEscape(s: string): string {
  return s.replace(/[\\|[\]']/g, (c) => "\\" + c);
}

function killGracefully(child: ChildProcess | null, signal: NodeJS.Signals = "SIGTERM", graceMs = 5000): Promise<void> {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    const t = setTimeout(() => child.kill("SIGKILL"), graceMs);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    child.kill(signal);
  });
}

export function buildFfmpegArgs(cfg: AppConfig, input: string): string[] {
  const o = cfg.output;
  const targets = o.targets.filter((t) => t.enabled && isValidRtmpUrl(targetUrl(t)));
  const args = [
    "-hide_banner",
    "-nostdin",
    "-loglevel", "level+info",
    "-nostats",
    "-progress", "pipe:1",
    "-stats_period", "1",
    "-fflags", "+nobuffer",
    "-probesize", "2M",
    "-analyzeduration", "2M",
    "-thread_queue_size", "1024",
    "-f", "nut",
    "-i", input,
    "-map", "0:v:0",
    "-map", "0:a:0?",
  ];

  if (o.videoMode === "copy") {
    args.push("-c:v", "copy");
  } else {
    const b = o.transcodeBitrate;
    const gop = cfg.stream.fps * 2;
    args.push(
      "-c:v", "libx264",
      "-preset", o.transcodePreset,
      "-tune", "zerolatency",
      "-profile:v", "high",
      "-pix_fmt", "yuv420p",
      "-b:v", `${b}k`,
      "-maxrate", `${b}k`,
      "-bufsize", `${b * 2}k`,
      "-g", String(gop),
      "-keyint_min", String(cfg.stream.fps),
      "-sc_threshold", "0",
    );
    if (o.transcodeHeight > 0 && o.transcodeHeight < cfg.stream.resolution) {
      args.push("-vf", `scale=-2:${o.transcodeHeight}:flags=bicubic`);
    }
  }

  args.push(
    "-c:a", "aac",
    "-b:a", `${o.audioBitrate}k`,
    "-ar", "48000",
    "-ac", "2",
    "-af", "aresample=async=1000:first_pts=0",
  );

  if (targets.length === 1) {
    args.push("-f", "flv", "-flvflags", "no_duration_filesize", targetUrl(targets[0]));
  } else {
    // tee muxer: primary failure aborts (and triggers a reconnect), secondary failures are ignored
    const slaves = targets.map((t, i) => {
      const opts = `f=flv:flvflags=no_duration_filesize:onfail=${i === 0 ? "abort" : "ignore"}`;
      return `[${opts}]${teeEscape(targetUrl(t))}`;
    });
    args.push("-f", "tee", "-use_fifo", "1", slaves.join("|"));
  }
  return args;
}

export class Pipeline extends EventEmitter {
  private desired = false;
  private generation = 0;
  private shim: ChildProcess | null = null;
  private ffmpeg: ChildProcess | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private ffmpegRetryTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private emitTimer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private ffmpegAttempt = 0;
  private lastOutTimeUs = 0;
  private lastOutTimeAt = 0;
  private busy: Promise<void> = Promise.resolve();
  private outputRestartRequested = false;

  status: Status = {
    state: "idle",
    error: null,
    since: Date.now(),
    console: { host: "", name: "", registered: false, reachability: "unknown", lastSeen: null, runningApp: "", systemVersion: "" },
    session: { active: false, connected: false, connectedSince: null, codec: "", width: 0, height: 0, fps: 0, kbps: 0, frames: 0, framesLost: 0, fecFailures: 0 },
    output: { running: false, connected: false, connectedSince: null, fps: 0, kbps: 0, dropFrames: 0, dupFrames: 0, speed: 0, restarts: 0, targets: [] },
    reconnect: { attempt: 0, nextAt: null, reason: null },
    lastDisconnect: null,
    viewers: emptyViewers(),
  };

  init(): void {
    this.refreshConsoleInfo();
    this.pollTimer = setInterval(() => void this.poll(), POLL_INTERVAL_MS);
    setTimeout(() => void this.poll(), 1000);
    // output watchdog: flag RTMP output as disconnected when ffmpeg stops making progress
    setInterval(() => {
      if (this.status.output.connected && Date.now() - this.lastOutTimeAt > 5000) {
        this.status.output.connected = false;
        this.status.output.connectedSince = null;
        this.changed();
      }
    }, 1000);
  }

  /* ------------------------------------------------------------------ */
  /* status helpers                                                      */
  /* ------------------------------------------------------------------ */

  private changed(immediate = false): void {
    if (immediate) {
      if (this.emitTimer) clearTimeout(this.emitTimer);
      this.emitTimer = null;
      this.emit("status", this.status);
      return;
    }
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emit("status", this.status);
    }, 250);
  }

  private setState(state: PipelineState, error: string | null = null): void {
    if (this.status.state !== state || this.status.error !== error) {
      this.status.state = state;
      this.status.error = error;
      this.status.since = Date.now();
      if (error) logBus.app("error", error);
      this.changed(true);
    }
  }

  setViewers(v: ViewerStatus, notify = true): void {
    this.status.viewers = v;
    if (notify) this.changed();
  }

  refreshConsoleInfo(): void {
    const c = configStore.get();
    this.status.console.host = c.ps5.host;
    this.status.console.name = c.ps5.registration?.nickname || c.ps5.name;
    this.status.console.registered = !!c.ps5.registration;
    this.status.output.targets = c.output.targets
      .filter((t) => t.enabled && t.url)
      .map((t) => ({ name: t.name, url: maskUrl(targetUrl(t)) }));
    this.changed();
  }

  private async poll(): Promise<void> {
    const host = configStore.get().ps5.host;
    if (!host || this.status.state === "waking") return;
    await this.probe(host);
  }

  /** @return reachability after probing */
  async probe(host: string, timeoutSec = 1.5): Promise<Reachability> {
    try {
      const hosts = await discover(host, timeoutSec, true);
      const h = hosts.find((x) => x.host === host) ?? hosts[0];
      if (!h) {
        // While streaming, a missing discovery reply is not meaningful
        if (!this.status.session.connected) this.status.console.reachability = "unreachable";
      } else {
        this.status.console.reachability = h.state === "unknown" ? "unknown" : h.state;
        this.status.console.lastSeen = Date.now();
        this.status.console.runningApp = h.running_app || "";
        this.status.console.systemVersion = h.system_version || "";
        if (!configStore.get().ps5.name && h.name) {
          await configStore.update({ ps5: { name: h.name } });
          this.refreshConsoleInfo();
        }
      }
    } catch (e: any) {
      this.status.console.reachability = "unknown";
    }
    this.changed();
    return this.status.console.reachability;
  }

  /* ------------------------------------------------------------------ */
  /* public controls                                                     */
  /* ------------------------------------------------------------------ */

  private serialize(fn: () => Promise<void>): Promise<void> {
    const next = this.busy.then(fn, fn);
    this.busy = next.catch(() => {});
    return next;
  }

  start(): Promise<void> {
    return this.serialize(async () => {
      if (this.desired && this.status.state !== "error" && this.status.state !== "idle") return;
      const err = this.validate(configStore.get());
      if (err) {
        this.setState("error", err);
        throw new Error(err);
      }
      this.desired = true;
      this.attempt = 0;
      this.ffmpegAttempt = 0;
      this.status.output.restarts = 0;
      void this.runSession();
    });
  }

  stop(): Promise<void> {
    return this.serialize(async () => {
      this.desired = false;
      this.generation++;
      this.clearTimers();
      if (this.shim || this.ffmpeg) this.setState("stopping");
      await this.killAll();
      this.status.reconnect = { attempt: 0, nextAt: null, reason: null };
      this.setState("idle");
    });
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async wake(): Promise<Reachability> {
    const c = configStore.get();
    if (!c.ps5.host) throw new Error("No PS5 host configured");
    if (!c.ps5.registration) throw new Error("PS5 is not paired yet");
    logBus.app("info", `Sending wakeup packet to ${c.ps5.host}`);
    await wakeup(c.ps5.host, c.ps5.registration.registKey);
    return this.waitReady(c.ps5.host, WAKE_TIMEOUT_MS, this.generation, false);
  }

  /** Restart FFmpeg only (RTMP side), keeping the Remote Play session. */
  restartOutput(): void {
    if (!this.shim) return;
    logBus.app("info", "Restarting FFmpeg output (Remote Play session stays connected)");
    this.outputRestartRequested = true;
    void killGracefully(this.ffmpeg, "SIGTERM", 3000);
  }

  isActive(): boolean {
    return this.desired;
  }

  validate(c: AppConfig): string | null {
    if (!c.ps5.host) return "No PS5 host configured";
    if (!c.ps5.registration) return "PS5 is not paired yet. Run the pairing wizard first.";
    const targets = c.output.targets.filter((t) => t.enabled);
    if (!targets.length) return "No RTMP output enabled";
    for (const t of targets) {
      if (!isValidRtmpUrl(targetUrl(t))) return `Invalid RTMP URL for "${t.name}"`;
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* session lifecycle                                                   */
  /* ------------------------------------------------------------------ */

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.ffmpegRetryTimer) clearTimeout(this.ffmpegRetryTimer);
    this.retryTimer = this.ffmpegRetryTimer = null;
  }

  private async killAll(): Promise<void> {
    const shim = this.shim, ff = this.ffmpeg;
    await Promise.all([killGracefully(shim, "SIGTERM", 6000), killGracefully(ff, "SIGTERM", 3000)]);
    this.shim = null;
    this.ffmpeg = null;
    this.resetSessionStats();
  }

  private resetSessionStats(): void {
    Object.assign(this.status.session, { active: false, connected: false, connectedSince: null, fps: 0, kbps: 0 });
    Object.assign(this.status.output, { running: false, connected: false, connectedSince: null, fps: 0, kbps: 0, speed: 0 });
    this.changed();
  }

  private backoffMs(attempt: number, capSec?: number): number {
    const o = configStore.get().output;
    const max = capSec ? Math.min(capSec, o.reconnectDelayMax) : o.reconnectDelayMax;
    return Math.min(max, o.reconnectDelayMin * 2 ** attempt) * 1000;
  }

  private scheduleRetry(reason: string, capSec?: number): void {
    const o = configStore.get().output;
    if (!this.desired) return;
    if (!o.autoReconnect) {
      this.desired = false;
      this.setState("error", `${reason} (auto-reconnect is off)`);
      return;
    }
    const delay = this.backoffMs(this.attempt, capSec);
    this.attempt++;
    this.status.reconnect = { attempt: this.attempt, nextAt: Date.now() + delay, reason };
    logBus.app("warn", `${reason}. Reconnecting in ${Math.round(delay / 1000)} s (attempt ${this.attempt})`);
    this.setState("reconnecting", null);
    const gen = this.generation;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.desired && gen === this.generation) void this.runSession();
    }, delay);
  }

  /** Wait until the console reports "ready". Sends wakeup packets while it is in standby. */
  private async waitReady(host: string, timeoutMs: number, gen: number, setWaking = true): Promise<Reachability> {
    const c = configStore.get();
    const deadline = Date.now() + timeoutMs;
    let lastWake = 0;
    let state: Reachability = await this.probe(host);
    while (state !== "ready" && Date.now() < deadline) {
      if (gen !== this.generation) return state;
      if (setWaking) this.setState("waking");
      if (c.ps5.registration && Date.now() - lastWake > 10_000) {
        lastWake = Date.now();
        try {
          await wakeup(host, c.ps5.registration.registKey);
          logBus.app("info", `Wakeup packet sent to ${host}, waiting for the console to boot`);
        } catch (e: any) {
          logBus.app("warn", `Wakeup failed: ${e.message}`);
        }
      }
      await sleep(3000);
      state = await this.probe(host, 2);
    }
    return state;
  }

  private async runSession(): Promise<void> {
    const gen = ++this.generation;
    const cfg = configStore.get();
    const err = this.validate(cfg);
    if (err) {
      this.desired = false;
      this.setState("error", err);
      return;
    }
    const host = cfg.ps5.host;
    const reg = cfg.ps5.registration!;
    this.refreshConsoleInfo();

    if (cfg.output.autoWake) {
      const state = await this.waitReady(host, WAKE_TIMEOUT_MS, gen);
      if (gen !== this.generation || !this.desired) return;
      if (state !== "ready") {
        this.scheduleRetry(state === "standby" ? "Console did not wake up from rest mode" : "Console is not reachable");
        return;
      }
    }

    this.setState("connecting");
    try {
      mkdirSync(FIFO_DIR, { recursive: true });
      if (existsSync(FIFO_PATH)) unlinkSync(FIFO_PATH);
      const r = spawnSync("mkfifo", ["-m", "600", FIFO_PATH]);
      if (r.status !== 0) throw new Error(r.stderr?.toString() || "mkfifo failed");
    } catch (e: any) {
      this.desired = false;
      this.setState("error", `Cannot create FIFO: ${e.message}`);
      return;
    }

    const args = [
      "stream",
      "--host", host,
      "--regist-key", reg.registKey,
      "--rp-key", reg.rpKey,
      "--output", FIFO_PATH,
      "--resolution", String(cfg.stream.resolution),
      "--fps", String(cfg.stream.fps),
      "--bitrate", String(cfg.stream.bitrate),
      "--codec", cfg.stream.codec,
    ];
    if (cfg.ps5.loginPin) args.push("--login-pin", cfg.ps5.loginPin);
    logBus.app(
      "info",
      `Starting Remote Play session: ${host}, ${cfg.stream.resolution}p${cfg.stream.fps}, ${cfg.stream.bitrate} kbps, ${cfg.stream.codec.toUpperCase()}`,
    );

    const shim = spawn(BRIDGE_BIN, args, { stdio: ["ignore", "ignore", "pipe"] });
    this.shim = shim;
    this.status.session = { ...this.status.session, active: true, connected: false, connectedSince: null, frames: 0, framesLost: 0, fecFailures: 0 };
    this.changed();

    shim.stderr!.on(
      "data",
      lineSplitter((line) => {
        if (gen !== this.generation) return;
        if (line.startsWith("@@")) {
          try {
            this.onShimMessage(JSON.parse(line.slice(2)));
          } catch {
            /* ignore malformed */
          }
          return;
        }
        logBus.push("chiaki", chiakiLevel(line), line);
      }),
    );
    shim.on("error", (e) => logBus.app("error", `ps5bridge failed to start: ${e.message}`));
    shim.on("exit", (code, signal) => {
      if (this.shim === shim) this.shim = null;
      if (gen !== this.generation) return;
      logBus.app(code === 0 ? "info" : "warn", `Remote Play session ended (exit ${code ?? signal})`);
      void killGracefully(this.ffmpeg, "SIGTERM", 3000);
      if (this.ffmpegRetryTimer) clearTimeout(this.ffmpegRetryTimer);
      this.resetSessionStats();
      if (!this.desired) {
        this.setState("idle");
        return;
      }
      if (code === EXIT_LOGIN_PIN) {
        this.desired = false;
        this.setState("error", "The PS5 asks for a login passcode. Set it under PS5 settings.");
        return;
      }
      if (code === EXIT_USAGE) {
        this.desired = false;
        this.setState("error", "ps5bridge rejected its arguments (check pairing data)");
        return;
      }
      const ld = this.status.lastDisconnect;
      const consoleEnded = code === 11 && ld && Date.now() - ld.at < 15_000;
      const reason =
        code === 10
          ? ld && Date.now() - ld.at < 15_000 ? `Could not connect to the PS5 (${ld.detail || ld.reason})` : "Could not connect to the PS5"
          : code === 13
            ? "No video from the PS5"
            : consoleEnded
              ? `The PS5 ended Remote Play (${ld!.detail || ld!.reason})`
              : "Remote Play session ended";
      // When the console itself ended the session (e.g. someone picked up a controller on
      // the PS5), keep retrying at a steady pace instead of backing off to the maximum.
      this.scheduleRetry(reason, consoleEnded || code === 10 ? 15 : undefined);
    });

    this.startFfmpeg(gen);
  }

  private onShimMessage(msg: any): void {
    if (msg.type === "stats") {
      const s = this.status.session;
      s.fps = Math.round(msg.fps ?? 0);
      s.kbps = Math.round(msg.kbps ?? 0);
      s.frames = msg.frames ?? 0;
      s.framesLost = msg.frames_lost ?? 0;
      s.fecFailures = msg.fec_failures ?? 0;
      // reset backoff once the whole chain was stable for a while
      if (s.connectedSince && Date.now() - s.connectedSince > STABLE_RESET_MS && this.status.output.connected) {
        if (this.attempt || this.ffmpegAttempt) {
          this.attempt = 0;
          this.ffmpegAttempt = 0;
          this.status.reconnect = { attempt: 0, nextAt: null, reason: null };
        }
      }
      this.changed();
      return;
    }
    switch (msg.event) {
      case "connecting":
        this.status.session.codec = msg.codec;
        this.status.session.width = msg.width;
        this.status.session.height = msg.height;
        break;
      case "connected":
        this.status.session.connected = true;
        this.status.session.connectedSince = Date.now();
        this.status.console.reachability = "ready";
        this.status.console.lastSeen = Date.now();
        this.status.reconnect.nextAt = null;
        this.setState("streaming");
        break;
      case "nickname":
        if (msg.nickname) this.status.console.name = msg.nickname;
        break;
      case "output_open":
        logBus.app("info", "FFmpeg attached to the Remote Play stream");
        break;
      case "quit":
        if (msg.reason_name !== "Stopped") {
          this.status.lastDisconnect = { at: Date.now(), reason: String(msg.reason_name ?? ""), detail: String(msg.detail ?? "") };
          logBus.app("warn", `PS5 ended the Remote Play session: ${msg.reason_name}${msg.detail ? ` ("${msg.detail}")` : ""}`);
        }
        break;
      case "login_pin_required":
        break;
    }
    this.changed();
  }

  private startFfmpeg(gen: number): void {
    const cfg = configStore.get();
    if (cfg.stream.codec === "hevc" && cfg.output.videoMode === "copy") {
      logBus.app("warn", "HEVC stream copy needs an Enhanced-RTMP capable server. Use H.264 or transcoding if the target rejects it.");
    }
    const args = buildFfmpegArgs(cfg, FIFO_PATH);
    logBus.app("info", `Starting FFmpeg → ${this.status.output.targets.map((t) => t.url).join(", ")}`);
    const ff = spawn(FFMPEG_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.ffmpeg = ff;
    this.status.output.running = true;
    this.lastOutTimeUs = 0;
    this.changed();

    let block: Record<string, string> = {};
    ff.stdout!.on(
      "data",
      lineSplitter((line) => {
        const i = line.indexOf("=");
        if (i < 0) return;
        const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
        block[k] = v;
        if (k === "progress") {
          this.onFfmpegProgress(block);
          block = {};
        }
      }),
    );
    ff.stderr!.on(
      "data",
      lineSplitter((line) => {
        const m = /\[(trace|debug|verbose|info|warning|error|fatal|panic)\]\s?/.exec(line);
        const lvl = m?.[1] ?? "info";
        const level = lvl === "error" || lvl === "fatal" || lvl === "panic" ? "error" : lvl === "warning" ? "warn" : "info";
        logBus.push("ffmpeg", level, maskUrl(m ? line.replace(m[0], "") : line));
      }),
    );
    ff.on("error", (e) => logBus.app("error", `FFmpeg failed to start: ${e.message}`));
    ff.on("exit", (code, signal) => {
      if (this.ffmpeg === ff) this.ffmpeg = null;
      this.status.output.running = false;
      this.status.output.connected = false;
      this.status.output.connectedSince = null;
      this.changed();
      if (gen !== this.generation || !this.desired || !this.shim) return;
      // Remote Play session is still alive: only restart the RTMP side
      const o = configStore.get().output;
      const requested = this.outputRestartRequested;
      this.outputRestartRequested = false;
      if (!o.autoReconnect && !requested) {
        logBus.app("error", `FFmpeg exited (${code ?? signal}) and auto-reconnect is off`);
        void this.stop().then(() => this.setState("error", "RTMP output failed (auto-reconnect is off)"));
        return;
      }
      const delay = requested ? 500 : this.backoffMs(this.ffmpegAttempt++);
      this.status.output.restarts++;
      this.status.reconnect = { attempt: this.ffmpegAttempt, nextAt: Date.now() + delay, reason: "RTMP output dropped" };
      logBus.app("warn", `FFmpeg exited (${code ?? signal}). Restarting output in ${(delay / 1000).toFixed(1)} s`);
      this.ffmpegRetryTimer = setTimeout(() => {
        this.ffmpegRetryTimer = null;
        if (gen === this.generation && this.desired && this.shim) this.startFfmpeg(gen);
      }, delay);
    });
  }

  private onFfmpegProgress(b: Record<string, string>): void {
    const o = this.status.output;
    // FFmpeg only reports fps for encoded video; with stream copy it matches the input rate
    o.fps = b.fps !== undefined ? Math.round(parseFloat(b.fps) || 0) : this.status.session.fps;
    const br = parseFloat(b.bitrate);
    o.kbps = Number.isFinite(br) ? Math.round(br) : 0;
    o.dropFrames = parseInt(b.drop_frames) || 0;
    o.dupFrames = parseInt(b.dup_frames) || 0;
    o.speed = parseFloat(b.speed) || 0;
    const outTime = parseInt(b.out_time_us ?? b.out_time_ms) || 0;
    if (outTime > this.lastOutTimeUs) {
      this.lastOutTimeUs = outTime;
      this.lastOutTimeAt = Date.now();
      if (!o.connected) {
        o.connected = true;
        o.connectedSince = Date.now();
        this.status.reconnect.nextAt = null;
        logBus.app("info", "RTMP output is live");
      }
    }
    this.changed();
  }
}

export const pipeline = new Pipeline();
