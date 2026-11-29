import { AppConfig, configStore, targetUrl } from "./config.js";
import { logBus } from "./logbus.js";

/*
 * Optional viewer count from datarhei Restreamer (Core v16, /api/v3).
 *
 * Counting follows the Restreamer UI (restreamer-ui src/utils/restreamer.js, CurrentSessions):
 * active sessions of the hls, rtmp and srt collectors whose reference contains the
 * channel id and that currently transmit data. (The UI checks startsWith; "contains" also
 * covers references with a leading path such as /memfs/<id>.m3u8.) Restreamer's own ingest/egress processes
 * run through the ffmpeg collector or from localhost and are not counted.
 */

const COLLECTORS = ["hls", "rtmp", "srt"] as const;
const POLL_MS = 10_000;
const POLL_ERROR_MS = 30_000;
const NAME_REFRESH_MS = 5 * 60_000;
const TIMEOUT_MS = 6000;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export interface ViewerStatus {
  enabled: boolean;
  ok: boolean;
  error: string | null;
  channelId: string;
  channelName: string;
  count: number | null;
  byProtocol: Record<string, number>;
  bandwidthKbit: number;
  updatedAt: number | null;
}

export const emptyViewers = (enabled = false): ViewerStatus => ({
  enabled,
  ok: false,
  error: null,
  channelId: "",
  channelName: "",
  count: null,
  byProtocol: {},
  bandwidthKbit: 0,
  updatedAt: null,
});

export interface RestreamerSettings {
  url: string;
  username: string;
  password: string;
}

export interface Session {
  reference?: string;
  bandwidth_tx_kbit?: number;
}

export class RestreamerError extends Error {}

/** The Restreamer channel the bridge pushes to: configured id, else the UUID in the first enabled RTMP target. */
export function resolveChannelId(cfg: AppConfig): string {
  if (cfg.restreamer.channelId) return cfg.restreamer.channelId;
  for (const t of cfg.output.targets) {
    if (!t.enabled) continue;
    const m = UUID_RE.exec(targetUrl(t));
    if (m) return m[0].toLowerCase();
  }
  return "";
}

/** Count viewers of one channel from a /api/v3/session/active response. */
export function countViewers(active: Record<string, Session[] | undefined>, channelId: string) {
  const byProtocol: Record<string, number> = {};
  let count = 0;
  let bandwidthKbit = 0;
  for (const c of COLLECTORS) {
    let n = 0;
    for (const s of active?.[c] ?? []) {
      if (!(s.reference ?? "").toLowerCase().includes(channelId)) continue;
      const tx = Number(s.bandwidth_tx_kbit) || 0;
      if (tx <= 0) continue; // idle connections (e.g. a stalled player) are not viewers
      n++;
      bandwidthKbit += tx;
    }
    byProtocol[c] = n;
    count += n;
  }
  return { count, byProtocol, bandwidthKbit: Math.round(bandwidthKbit) };
}

export class RestreamerClient {
  private token: string | null = null;

  constructor(private s: RestreamerSettings) {}

  private async login(): Promise<void> {
    const res = await this.fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: this.s.username, password: this.s.password }),
    });
    if (res.status === 401 || res.status === 403) throw new RestreamerError("Restreamer rejected the username or password");
    if (!res.ok) throw new RestreamerError(`Restreamer login failed (HTTP ${res.status})`);
    const data: any = await res.json().catch(() => ({}));
    if (typeof data?.access_token !== "string") throw new RestreamerError("Restreamer login returned no token");
    this.token = data.access_token;
  }

  private fetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(this.s.url + path, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((e: any) => {
      const cause = e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(e);
      throw new RestreamerError(e?.name === "TimeoutError" ? "Restreamer did not answer in time" : `Cannot reach Restreamer: ${cause}`);
    });
  }

  /** GET a JSON API path, logging in first (and again once when the token expired). */
  async get<T = any>(path: string): Promise<T> {
    if (!this.s.url) throw new RestreamerError("No Restreamer address set");
    const auth = !!this.s.username;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (auth && !this.token) await this.login();
      const res = await this.fetch(path, { headers: this.token ? { Authorization: `Bearer ${this.token}` } : {} });
      if (res.status === 401 && auth && attempt === 0) {
        this.token = null;
        continue;
      }
      if (res.status === 401) throw new RestreamerError(auth ? "Restreamer rejected the login" : "Restreamer requires a username and password");
      if (!res.ok) throw new RestreamerError(`Restreamer answered HTTP ${res.status} for ${path}`);
      return (await res.json()) as T;
    }
    throw new RestreamerError("Restreamer login failed");
  }

  async version(): Promise<string> {
    const about: any = await this.get("/api");
    return String(about?.version?.number ?? "");
  }

  async activeSessions(): Promise<Record<string, Session[]>> {
    return this.get(`/api/v3/session/active?collectors=${COLLECTORS.join(",")}`);
  }

  /** Channels created in the Restreamer UI (id + name). */
  async channels(): Promise<{ id: string; name: string }[]> {
    const procs: any[] = await this.get("/api/v3/process?filter=metadata");
    const out: { id: string; name: string }[] = [];
    for (const p of Array.isArray(procs) ? procs : []) {
      const m = /^restreamer-ui:ingest:([0-9a-f-]{36})$/i.exec(String(p?.id ?? ""));
      if (!m) continue;
      const meta = p?.metadata?.["restreamer-ui"] ?? p?.metadata;
      out.push({ id: m[1].toLowerCase(), name: String(meta?.meta?.name ?? "") });
    }
    return out;
  }
}

function settingsKey(cfg: AppConfig): string {
  const r = cfg.restreamer;
  return JSON.stringify([r.enabled, r.url, r.username, r.password]);
}

export class RestreamerMonitor {
  status: ViewerStatus = emptyViewers();
  private timer: NodeJS.Timeout | null = null;
  private client: RestreamerClient | null = null;
  private clientKey = "";
  private nameFetchedAt = 0;
  private lastError: string | null = null;
  private running = false;
  private again = false;

  constructor(private onChange: (s: ViewerStatus, changed: boolean) => void) {}

  start(): void {
    this.schedule(1000);
  }

  /** Call after the configuration changed. */
  refresh(): void {
    this.nameFetchedAt = 0;
    this.schedule(200);
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), ms);
  }

  private set(next: ViewerStatus): void {
    const prev = this.status;
    this.status = next;
    const { updatedAt: _a, ...a } = prev;
    const { updatedAt: _b, ...b } = next;
    this.onChange(next, JSON.stringify(a) !== JSON.stringify(b)); // no live update for a bare timestamp change
  }

  private async poll(): Promise<void> {
    if (this.running) {
      this.again = true; // settings changed mid-poll: run again right after
      return;
    }
    this.running = true;
    let delay = POLL_MS;
    try {
      const cfg = configStore.get();
      if (!cfg.restreamer.enabled || !cfg.restreamer.url) {
        this.client = null;
        this.lastError = null;
        this.set(emptyViewers(cfg.restreamer.enabled));
        return;
      }
      const key = settingsKey(cfg);
      if (!this.client || key !== this.clientKey) {
        this.client = new RestreamerClient(cfg.restreamer);
        this.clientKey = key;
        this.nameFetchedAt = 0;
      }
      const channelId = resolveChannelId(cfg);
      if (!channelId) {
        this.set({ ...emptyViewers(true), error: "No Restreamer channel: set the channel id or use the channel's push address as RTMP target" });
        delay = POLL_ERROR_MS;
        return;
      }
      try {
        const active = await this.client.activeSessions();
        let channelName = this.status.channelId === channelId ? this.status.channelName : "";
        if (Date.now() - this.nameFetchedAt > NAME_REFRESH_MS) {
          this.nameFetchedAt = Date.now();
          channelName = (await this.client.channels().catch(() => [])).find((c) => c.id === channelId)?.name ?? channelName;
        }
        const v = countViewers(active, channelId);
        if (this.lastError) logBus.app("info", "Restreamer viewer count is available again");
        this.lastError = null;
        this.set({ enabled: true, ok: true, error: null, channelId, channelName, ...v, updatedAt: Date.now() });
      } catch (e: any) {
        const msg = e instanceof RestreamerError ? e.message : `Restreamer: ${e?.message ?? e}`;
        if (msg !== this.lastError) logBus.app("warn", `Viewer count: ${msg}`);
        this.lastError = msg;
        this.set({ ...emptyViewers(true), channelId, channelName: this.status.channelName, error: msg });
        delay = POLL_ERROR_MS;
      }
    } finally {
      this.running = false;
      this.schedule(this.again ? 200 : delay);
      this.again = false;
    }
  }
}
