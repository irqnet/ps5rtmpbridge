import { ChildProcess, spawn } from "node:child_process";
import { FFMPEG_BIN } from "./bridge.js";
import { AppConfig, Platform, RtmpTarget, targetUrl } from "./config.js";
import { lineSplitter, logBus } from "./logbus.js";

/*
 * Multistreaming.
 *
 * One "encoder" FFmpeg reads the Remote Play stream from the FIFO, converts audio to AAC
 * (and video too, when transcoding is on) and writes MPEG-TS to a pipe. The server fans
 * that byte stream out to one small FFmpeg per RTMP target, which only remuxes to FLV
 * (or re-encodes, when the target has its own quality settings) and pushes it.
 *
 * Each target therefore connects, fails and reconnects on its own: Instagram ending its
 * live session does not interrupt Twitch or YouTube, and a target that comes back later
 * joins at the next keyframe (the PS5 is asked for one).
 */

export type TargetState = "off" | "connecting" | "live" | "retrying" | "failed";

export interface TargetStatus {
  id: string;
  name: string;
  platform: Platform;
  url: string; // masked
  state: TargetState;
  since: number | null; // live since
  kbps: number;
  restarts: number;
  error: string | null;
  nextAt: number | null;
}

const TS_PACKET = 188;
const MAX_QUEUED_BYTES = 32 * 1024 * 1024; // a target that falls this far behind is restarted
const LIVE_TIMEOUT_MS = 5000; // no progress for this long: not live any more
const STALL_TIMEOUT_MS = 40_000; // running without ever making progress: give up and retry
const STABLE_RESET_MS = 60_000;
const MAX_KEYFRAME_WAITS = 5;
/** Decoder noise from probing before the first keyframe arrived: expected when joining mid-stream. */
const JOIN_NOISE = /decode_slice_header error|non-existing PPS|no frame!|sps_id \d+ out of range|missing picture in access unit/i;
/** FFmpeg gave up probing because no keyframe (with SPS/PPS) came in time. */
const NO_KEYFRAME = /dimensions not set|unspecified size|could not find codec parameters/i;

export function maskUrl(u: string): string {
  // hide stream keys / tokens in logs and status
  return u
    .replace(/(rtmps?:\/\/[^/]+\/[^/?]+\/)([^?]+)/i, (_, a, key) => a + (key.length > 4 ? key.slice(0, 2) + "…" : "…"))
    .replace(/([?&][^=]*(?:token|key|pass|secret)[^=]*=)[^&]+/gi, "$1…");
}

export function killGracefully(child: ChildProcess | null, signal: NodeJS.Signals = "SIGTERM", graceMs = 5000): Promise<void> {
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

const COMMON_ARGS = ["-hide_banner", "-nostdin", "-loglevel", "level+info", "-nostats", "-progress", "pipe:1", "-stats_period", "1"];

function x264Args(cfg: AppConfig, bitrate: number, height: number, sourceHeight: number): string[] {
  const gop = cfg.stream.fps * 2; // keyframe every 2 s, as Twitch and YouTube expect
  const args = [
    "-c:v", "libx264",
    "-preset", cfg.output.transcodePreset,
    "-tune", "zerolatency",
    "-profile:v", "high",
    "-pix_fmt", "yuv420p",
    "-b:v", `${bitrate}k`,
    "-maxrate", `${bitrate}k`,
    "-bufsize", `${bitrate * 2}k`,
    "-g", String(gop),
    "-keyint_min", String(cfg.stream.fps),
    "-sc_threshold", "0",
  ];
  if (height > 0 && height < sourceHeight) args.push("-vf", `scale=-2:${height}:flags=bicubic`);
  return args;
}

/** Encoder: FIFO (NUT) → MPEG-TS on fd 3. */
export function buildEncoderArgs(cfg: AppConfig, input: string): string[] {
  const o = cfg.output;
  const args = [
    ...COMMON_ARGS,
    "-fflags", "+nobuffer",
    "-probesize", "2M",
    "-analyzeduration", "2M",
    "-thread_queue_size", "1024",
    "-f", "nut",
    "-i", input,
    "-map", "0:v:0",
    "-map", "0:a:0?",
  ];
  if (o.videoMode === "copy") args.push("-c:v", "copy");
  else args.push(...x264Args(cfg, o.transcodeBitrate, o.transcodeHeight, cfg.stream.resolution));
  args.push(
    "-c:a", "aac",
    "-b:a", `${o.audioBitrate}k`,
    "-ar", "48000",
    "-ac", "2",
    "-af", "aresample=async=1000:first_pts=0",
    "-f", "mpegts",
    "-muxdelay", "0",
    "-muxpreload", "0",
    "-flush_packets", "1",
    "pipe:3",
  );
  return args;
}

/** Height of the video the encoder produces. */
function encodedHeight(cfg: AppConfig): number {
  const o = cfg.output;
  if (o.videoMode === "transcode" && o.transcodeHeight > 0) return Math.min(o.transcodeHeight, cfg.stream.resolution);
  return cfg.stream.resolution;
}

/** Target: MPEG-TS on stdin → FLV over RTMP/RTMPS. */
export function buildTargetArgs(cfg: AppConfig, t: RtmpTarget): string[] {
  const args = [
    ...COMMON_ARGS,
    "-fflags", "+nobuffer+discardcorrupt",
    // a target that joins mid-stream has to wait for the next keyframe to learn the video size
    "-probesize", "32M",
    "-analyzeduration", "3M",
    "-f", "mpegts",
    "-i", "pipe:0",
    "-map", "0:v:0",
    "-map", "0:a:0?",
  ];
  if (t.transcode.enabled) args.push(...x264Args(cfg, t.transcode.bitrate, t.transcode.height, encodedHeight(cfg)));
  else args.push("-c:v", "copy");
  args.push("-c:a", "copy", "-f", "flv", "-flvflags", "no_duration_filesize", targetUrl(t));
  return args;
}

export interface RunnerHost {
  config(): AppConfig;
  changed(): void;
  /** Ask the PS5 for a keyframe so a (re)joining target can start right away. */
  requestKeyframe(): void;
  /** A target failed and auto-reconnect is off. */
  gaveUp(runner: TargetRunner, reason: string): void;
  countRestart(): void;
}

export class TargetRunner {
  proc: ChildProcess | null = null;
  status: TargetStatus;
  private active = false;
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private synced = false;
  private startedAt = 0;
  private lastOutTimeUs = 0;
  private lastOutAt = 0;
  private quickRestart = false;
  private lastError: string | null = null;
  private keyframeWaits = 0;

  constructor(
    public target: RtmpTarget,
    private host: RunnerHost,
  ) {
    this.status = TargetRunner.idleStatus(target);
  }

  static idleStatus(t: RtmpTarget): TargetStatus {
    return { id: t.id, name: t.name, platform: t.platform, url: maskUrl(targetUrl(t)), state: "off", since: null, kbps: 0, restarts: 0, error: null, nextAt: null };
  }

  get label(): string {
    return this.target.name;
  }

  start(): void {
    this.active = true;
    this.spawn();
  }

  private spawn(): void {
    if (!this.active) return;
    const cfg = this.host.config();
    // pick up edits saved since (e.g. a new Instagram stream key)
    const fresh = cfg.output.targets.find((t) => t.id === this.target.id);
    if (fresh) {
      this.target = fresh;
      Object.assign(this.status, { name: fresh.name, platform: fresh.platform, url: maskUrl(targetUrl(fresh)) });
    }
    const p = spawn(FFMPEG_BIN, buildTargetArgs(cfg, this.target), { stdio: ["pipe", "pipe", "pipe"] });
    this.proc = p;
    this.synced = false;
    this.startedAt = Date.now();
    this.lastOutTimeUs = 0;
    this.lastOutAt = 0;
    this.lastError = null;
    Object.assign(this.status, { state: "connecting", since: null, kbps: 0, nextAt: null });
    this.host.changed();
    logBus.app("info", `${this.label}: connecting to ${maskUrl(targetUrl(this.target))}`);

    p.stdin!.on("error", () => {}); // EPIPE when the process exits; handled by "exit"
    let block: Record<string, string> = {};
    p.stdout!.on(
      "data",
      lineSplitter((line) => {
        const i = line.indexOf("=");
        if (i < 0) return;
        block[line.slice(0, i).trim()] = line.slice(i + 1).trim();
        if (line.startsWith("progress=")) {
          this.onProgress(block);
          block = {};
        }
      }),
    );
    p.stderr!.on(
      "data",
      lineSplitter((line) => {
        const m = /\[(trace|debug|verbose|info|warning|error|fatal|panic)\]\s?/.exec(line);
        const lvl = m?.[1] ?? "info";
        const msg = maskUrl(m ? line.replace(m[0], "") : line);
        const joining = this.status.state !== "live";
        if (joining && JOIN_NOISE.test(line)) return; // expected until the first keyframe arrives
        const noKeyframe = joining && (NO_KEYFRAME.test(msg) || (!!this.lastError && NO_KEYFRAME.test(this.lastError)));
        const level =
          noKeyframe ? "info"
          : lvl === "error" || lvl === "fatal" || lvl === "panic" ? "error" : lvl === "warning" ? "warn" : "info";
        if ((level === "error" || noKeyframe) && !(this.lastError && NO_KEYFRAME.test(this.lastError))) this.lastError = msg.replace(/^\[[^\]]+\]\s*/, "");
        logBus.push("ffmpeg", level, `[${this.label}] ${msg}`);
      }),
    );
    p.on("error", (e) => logBus.app("error", `${this.label}: FFmpeg failed to start: ${e.message}`));
    p.on("exit", (code, signal) => this.onExit(p, code, signal));
  }

  private onProgress(b: Record<string, string>): void {
    const s = this.status;
    const br = parseFloat(b.bitrate);
    s.kbps = Number.isFinite(br) ? Math.round(br) : 0;
    const outTime = parseInt(b.out_time_us ?? b.out_time_ms) || 0;
    if (outTime > this.lastOutTimeUs) {
      this.lastOutTimeUs = outTime;
      this.lastOutAt = Date.now();
      if (s.state !== "live") {
        s.state = "live";
        s.since = Date.now();
        s.error = null;
        this.keyframeWaits = 0;
        logBus.app("info", `${this.label} is live`);
      }
    }
    if (s.since && Date.now() - s.since > STABLE_RESET_MS) this.attempt = 0;
    this.host.changed();
  }

  /** Feed MPEG-TS bytes; `offset` is the stream position of the chunk's first byte. */
  write(chunk: Buffer, offset: number): void {
    const p = this.proc;
    if (!p || !p.stdin || p.stdin.destroyed || p.exitCode !== null) return;
    if (!this.synced) {
      // join on a TS packet boundary
      const skip = (TS_PACKET - (offset % TS_PACKET)) % TS_PACKET;
      if (skip >= chunk.length) return;
      chunk = chunk.subarray(skip);
      this.synced = true;
    }
    if (p.stdin.writableLength > MAX_QUEUED_BYTES) {
      this.lastError = "Upload too slow for this target";
      logBus.app("warn", `${this.label}: falling behind (upload too slow?), reconnecting`);
      void killGracefully(p, "SIGTERM", 2000);
      return;
    }
    p.stdin.write(chunk);
  }

  /** Watchdog, called once a second. */
  tick(now: number): void {
    const s = this.status;
    if (!this.proc) return;
    if (s.state === "live" && now - this.lastOutAt > LIVE_TIMEOUT_MS) {
      s.state = "connecting";
      s.since = null;
      s.kbps = 0;
      this.host.changed();
    }
    const ref = this.lastOutAt || this.startedAt;
    if (now - ref > STALL_TIMEOUT_MS) {
      this.lastError = this.lastOutAt ? "Stopped sending" : "Could not start streaming";
      logBus.app("warn", `${this.label}: no progress for ${Math.round(STALL_TIMEOUT_MS / 1000)} s, reconnecting`);
      this.startedAt = now; // don't fire again while it shuts down
      void killGracefully(this.proc, "SIGTERM", 3000);
    }
  }

  private onExit(p: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.proc === p) this.proc = null;
    const s = this.status;
    Object.assign(s, { since: null, kbps: 0 });
    if (!this.active) {
      Object.assign(s, { state: "off", error: null, nextAt: null });
      this.host.changed();
      return;
    }
    const cfg = this.host.config().output;
    // Joined between keyframes and the PS5's fresh one didn't arrive in time: just try again.
    if (this.lastError && NO_KEYFRAME.test(this.lastError) && this.keyframeWaits < MAX_KEYFRAME_WAITS) {
      this.keyframeWaits++;
      logBus.app("info", `${this.label}: waiting for a keyframe, retrying`);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (!this.active) return;
        this.spawn();
        this.host.requestKeyframe();
      }, 300);
      return;
    }
    if (this.lastError && NO_KEYFRAME.test(this.lastError)) this.lastError = "No keyframe in the video (try transcoding)";
    this.keyframeWaits = 0;
    const reason = this.lastError ?? `FFmpeg exited (${code ?? signal})`;
    const quick = this.quickRestart;
    this.quickRestart = false;
    if (!cfg.autoReconnect && !quick) {
      this.active = false;
      Object.assign(s, { state: "failed", error: reason, nextAt: null });
      logBus.app("error", `${this.label}: ${reason} (auto-reconnect is off)`);
      this.host.changed();
      this.host.gaveUp(this, reason);
      return;
    }
    const delay = quick ? 500 : Math.min(cfg.reconnectDelayMax, cfg.reconnectDelayMin * 2 ** this.attempt++) * 1000;
    s.restarts++;
    this.host.countRestart();
    Object.assign(s, { state: "retrying", error: quick ? null : reason, nextAt: Date.now() + delay });
    if (!quick) logBus.app("warn", `${this.label}: ${reason}. Reconnecting in ${(delay / 1000).toFixed(1)} s`);
    this.host.changed();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.active) return;
      this.spawn();
      this.host.requestKeyframe();
    }, delay);
  }

  /** Reconnect this target now (e.g. after pasting a new Instagram stream key). */
  restart(): void {
    if (!this.active) {
      this.active = true;
      this.attempt = 0;
      this.spawn();
      this.host.requestKeyframe();
      return;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.spawn();
      this.host.requestKeyframe();
      return;
    }
    this.quickRestart = true;
    void killGracefully(this.proc, "SIGTERM", 3000);
  }

  isUp(): boolean {
    return this.active;
  }

  async stop(): Promise<void> {
    this.active = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    await killGracefully(this.proc, "SIGTERM", 3000);
    Object.assign(this.status, { state: "off", since: null, kbps: 0, nextAt: null });
  }
}
