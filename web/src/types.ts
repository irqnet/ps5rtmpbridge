export type PipelineState = "idle" | "waking" | "connecting" | "streaming" | "reconnecting" | "stopping" | "error";
export type Reachability = "unknown" | "ready" | "standby" | "unreachable";

export interface Status {
  state: PipelineState;
  error: string | null;
  since: number;
  console: { host: string; name: string; registered: boolean; reachability: Reachability; lastSeen: number | null; runningApp: string; systemVersion: string };
  session: { active: boolean; connected: boolean; connectedSince: number | null; codec: string; width: number; height: number; fps: number; kbps: number; frames: number; framesLost: number; fecFailures: number };
  output: { running: boolean; connected: boolean; connectedSince: number | null; fps: number; kbps: number; dropFrames: number; dupFrames: number; speed: number; restarts: number; targets: { name: string; url: string }[] };
  reconnect: { attempt: number; nextAt: number | null; reason: string | null };
  lastDisconnect: { at: number; reason: string; detail: string } | null;
  viewers?: ViewerStatus;
}

export interface ViewerStatus {
  enabled: boolean; ok: boolean; error: string | null; channelId: string; channelName: string;
  count: number | null; byProtocol: Record<string, number>; bandwidthKbit: number; updatedAt: number | null;
}

export interface RestreamerConfig { enabled: boolean; url: string; username: string; password: string; channelId: string }

export interface RtmpTarget { id: string; name: string; enabled: boolean; url: string; streamKey: string; query: string }

export interface AppConfig {
  version: 1;
  ps5: { host: string; name: string; psnAccountId: string; loginPin: string; registration: { nickname: string; serverMac: string; registeredAt: string } | null };
  stream: { resolution: 360 | 540 | 720 | 1080; fps: 30 | 60; codec: "h264" | "hevc"; bitrate: number };
  output: {
    videoMode: "copy" | "transcode"; transcodeBitrate: number; transcodePreset: string; transcodeHeight: number; audioBitrate: number;
    autoReconnect: boolean; autoWake: boolean; reconnectDelayMin: number; reconnectDelayMax: number; targets: RtmpTarget[];
  };
  restreamer: RestreamerConfig;
}

export interface LogEntry { id: number; ts: number; source: "app" | "chiaki" | "ffmpeg"; level: "debug" | "info" | "warn" | "error"; msg: string }

export interface DiscoveredHost { host: string; state: "ready" | "standby" | "unknown"; ps5: boolean; name: string; system_version: string; running_app: string }
