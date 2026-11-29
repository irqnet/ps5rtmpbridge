import { randomUUID } from "node:crypto";
import { promises as fs, mkdirSync } from "node:fs";
import path from "node:path";

export const DATA_DIR = process.env.DATA_DIR ?? "/data";
const CONFIG_PATH = path.join(DATA_DIR, "config.json");

export type Resolution = 360 | 540 | 720 | 1080;
export type Fps = 30 | 60;
export type Codec = "h264" | "hevc";
export type VideoMode = "copy" | "transcode";

export interface Registration {
  registKey: string; // hex of the 16 raw bytes
  rpKey: string; // hex, "morning"
  nickname: string;
  serverMac: string;
  registeredAt: string;
}

export interface RtmpTarget {
  id: string;
  name: string;
  enabled: boolean;
  url: string; // rtmp://host:1935/app
  streamKey: string; // appended as /<key>
  query: string; // appended as ?<query>
}

export interface AppConfig {
  version: 1;
  ps5: {
    host: string;
    name: string;
    psnAccountId: string; // Base64, 8 bytes
    loginPin: string; // optional 4-digit PS5 login passcode
    registration: Registration | null;
  };
  stream: {
    resolution: Resolution;
    fps: Fps;
    codec: Codec;
    bitrate: number; // kbps requested from the PS5
  };
  output: {
    videoMode: VideoMode;
    transcodeBitrate: number; // kbps
    transcodePreset: string;
    transcodeHeight: number; // 0 = keep source resolution
    audioBitrate: number; // kbps, AAC
    autoReconnect: boolean;
    autoWake: boolean;
    reconnectDelayMin: number; // seconds
    reconnectDelayMax: number; // seconds
    targets: RtmpTarget[];
  };
  /** Optional: datarhei Restreamer (Core v16 API) to read viewer counts from */
  restreamer: {
    enabled: boolean;
    url: string; // e.g. http://192.168.1.10:8080
    username: string;
    password: string;
    channelId: string; // empty = taken from the RTMP target URL (…/<channel-id>.stream)
  };
}

export function defaultConfig(): AppConfig {
  return {
    version: 1,
    ps5: { host: "", name: "", psnAccountId: "", loginPin: "", registration: null },
    stream: { resolution: 1080, fps: 60, codec: "h264", bitrate: 15000 },
    output: {
      videoMode: "copy",
      transcodeBitrate: 6000,
      transcodePreset: "veryfast",
      transcodeHeight: 0,
      audioBitrate: 128,
      autoReconnect: true,
      autoWake: true,
      reconnectDelayMin: 2,
      reconnectDelayMax: 60,
      targets: [
        { id: randomUUID(), name: "Primary", enabled: true, url: "rtmp://127.0.0.1:1935/live", streamKey: "", query: "" },
        { id: randomUUID(), name: "Secondary", enabled: false, url: "", streamKey: "", query: "" },
      ],
    },
    restreamer: { enabled: false, url: "", username: "", password: "", channelId: "" },
  };
}

const RESOLUTIONS: Resolution[] = [360, 540, 720, 1080];
const PRESETS = ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium"];

function clampInt(v: unknown, min: number, max: number, def: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? parseInt(v, 10) : NaN;
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function str(v: unknown, def = "", max = 2048): string {
  return typeof v === "string" ? v.trim().slice(0, max) : def;
}

function bool(v: unknown, def: boolean): boolean {
  return typeof v === "boolean" ? v : def;
}

/** Merge an untrusted (partial) object into a valid config. */
export function sanitize(input: any, base: AppConfig): AppConfig {
  const c = structuredClone(base);
  if (!input || typeof input !== "object") return c;

  if (input.ps5 && typeof input.ps5 === "object") {
    const p = input.ps5;
    if ("host" in p) c.ps5.host = str(p.host, "", 255);
    if ("name" in p) c.ps5.name = str(p.name, "", 64);
    if ("psnAccountId" in p) c.ps5.psnAccountId = str(p.psnAccountId, "", 64);
    if ("loginPin" in p && p.loginPin !== "****") c.ps5.loginPin = str(p.loginPin, "", 8).replace(/\D/g, "");
    if ("registration" in p) {
      const r = p.registration;
      c.ps5.registration =
        r && typeof r === "object" && /^[0-9a-f]{32}$/i.test(r.registKey) && /^[0-9a-f]{32}$/i.test(r.rpKey)
          ? {
              registKey: r.registKey.toLowerCase(),
              rpKey: r.rpKey.toLowerCase(),
              nickname: str(r.nickname, "", 64),
              serverMac: str(r.serverMac, "", 32),
              registeredAt: str(r.registeredAt, new Date().toISOString(), 64),
            }
          : null;
    }
  }

  if (input.stream && typeof input.stream === "object") {
    const s = input.stream;
    if ("resolution" in s) {
      const r = clampInt(s.resolution, 360, 1080, c.stream.resolution) as Resolution;
      c.stream.resolution = RESOLUTIONS.includes(r) ? r : 1080;
    }
    if ("fps" in s) c.stream.fps = clampInt(s.fps, 30, 60, 60) >= 45 ? 60 : 30;
    if ("codec" in s) c.stream.codec = s.codec === "hevc" ? "hevc" : "h264";
    if ("bitrate" in s) c.stream.bitrate = clampInt(s.bitrate, 1000, 100000, c.stream.bitrate);
  }

  if (input.output && typeof input.output === "object") {
    const o = input.output;
    if ("videoMode" in o) c.output.videoMode = o.videoMode === "transcode" ? "transcode" : "copy";
    if ("transcodeBitrate" in o) c.output.transcodeBitrate = clampInt(o.transcodeBitrate, 500, 50000, 6000);
    if ("transcodePreset" in o) c.output.transcodePreset = PRESETS.includes(o.transcodePreset) ? o.transcodePreset : "veryfast";
    if ("transcodeHeight" in o) {
      const h = clampInt(o.transcodeHeight, 0, 1080, 0);
      c.output.transcodeHeight = [0, 360, 540, 720, 1080].includes(h) ? h : 0;
    }
    if ("audioBitrate" in o) c.output.audioBitrate = [96, 128, 160, 192, 256].includes(Number(o.audioBitrate)) ? Number(o.audioBitrate) : 128;
    if ("autoReconnect" in o) c.output.autoReconnect = bool(o.autoReconnect, true);
    if ("autoWake" in o) c.output.autoWake = bool(o.autoWake, true);
    if ("reconnectDelayMin" in o) c.output.reconnectDelayMin = clampInt(o.reconnectDelayMin, 1, 300, 2);
    if ("reconnectDelayMax" in o) c.output.reconnectDelayMax = clampInt(o.reconnectDelayMax, 1, 3600, 60);
    if (c.output.reconnectDelayMax < c.output.reconnectDelayMin) c.output.reconnectDelayMax = c.output.reconnectDelayMin;
    if (Array.isArray(o.targets)) {
      c.output.targets = o.targets.slice(0, 2).map((t: any, i: number) => ({
        id: str(t?.id, "", 64) || randomUUID(),
        name: str(t?.name, i === 0 ? "Primary" : "Secondary", 64),
        enabled: bool(t?.enabled, i === 0),
        url: str(t?.url, "", 1024),
        streamKey: str(t?.streamKey, "", 512),
        query: str(t?.query, "", 1024).replace(/^\?/, ""),
      }));
    }
  }
  if (input.restreamer && typeof input.restreamer === "object") {
    const r = input.restreamer;
    if ("enabled" in r) c.restreamer.enabled = bool(r.enabled, false);
    if ("url" in r) c.restreamer.url = str(r.url, "", 512).replace(/\/+$/, "").replace(/\/(api|ui)$/i, "");
    if ("username" in r) c.restreamer.username = str(r.username, "", 128);
    if ("password" in r && r.password !== "****") c.restreamer.password = typeof r.password === "string" ? r.password.slice(0, 256) : "";
    if ("channelId" in r) c.restreamer.channelId = str(r.channelId, "", 64).toLowerCase();
  }
  return c;
}

/** Full RTMP URL: <url>[/<streamKey>][?<query>] */
export function targetUrl(t: RtmpTarget): string {
  let u = t.url.replace(/\/+$/, "");
  if (t.streamKey) u += "/" + t.streamKey.replace(/^\/+/, "");
  if (t.query) u += (u.includes("?") ? "&" : "?") + t.query;
  return u;
}

export function isValidRtmpUrl(u: string): boolean {
  return /^rtmps?:\/\/[^\s/]+(:\d+)?(\/\S*)?$/i.test(u);
}

class ConfigStore {
  private config: AppConfig = defaultConfig();
  private writeChain: Promise<void> = Promise.resolve();

  async load(): Promise<void> {
    mkdirSync(DATA_DIR, { recursive: true });
    try {
      const raw = await fs.readFile(CONFIG_PATH, "utf8");
      this.config = sanitize(JSON.parse(raw), defaultConfig());
    } catch (e: any) {
      if (e?.code !== "ENOENT") console.error(`[config] failed to read ${CONFIG_PATH}: ${e.message}; using defaults`);
      this.config = defaultConfig();
      await this.persist();
    }
  }

  get(): AppConfig {
    return this.config;
  }

  async update(partial: unknown): Promise<AppConfig> {
    this.config = sanitize(partial, this.config);
    await this.persist();
    return this.config;
  }

  async set(next: AppConfig): Promise<void> {
    this.config = next;
    await this.persist();
  }

  private persist(): Promise<void> {
    const data = JSON.stringify(this.config, null, 2);
    this.writeChain = this.writeChain.then(async () => {
      const tmp = CONFIG_PATH + ".tmp";
      await fs.writeFile(tmp, data, { mode: 0o600 });
      await fs.rename(tmp, CONFIG_PATH);
    });
    return this.writeChain;
  }
}

export const configStore = new ConfigStore();

/** Config as sent to the browser: registration secrets are not exposed. */
export function publicConfig(c: AppConfig) {
  const { registration, ...ps5 } = c.ps5;
  return {
    ...c,
    ps5: {
      ...ps5,
      loginPin: ps5.loginPin ? "****" : "",
      registration: registration
        ? { nickname: registration.nickname, serverMac: registration.serverMac, registeredAt: registration.registeredAt }
        : null,
    },
    restreamer: { ...c.restreamer, password: c.restreamer.password ? "****" : "" },
  };
}
