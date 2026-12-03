import type { Platform, RtmpTarget } from "./types";

export interface PlatformInfo {
  label: string;
  /** Default ingest address; empty when the platform hands out a new one per session */
  url: string;
  /** Where the stream key lives */
  keyHelp: string;
  keyLink?: string;
  /** Highest video bitrate the platform takes for H.264 over RTMP, kbit/s */
  maxKbps?: number;
  /** Quality to suggest when the PS5's stream is too much for the platform */
  suggest?: { bitrate: number; height: number };
}

// Twitch: global auto-ingest (https://ingest.twitch.tv/ingests). YouTube: RTMPS address from
// YouTube Studio. Instagram: Live Producer gives a new server URL and key for every live.
export const PLATFORMS: Record<Platform, PlatformInfo> = {
  twitch: {
    label: "Twitch",
    url: "rtmps://ingest.global-contribute.live-video.net/app",
    keyHelp: "Creator Dashboard → Settings → Stream → Primary Stream key.",
    keyLink: "https://dashboard.twitch.tv/settings/stream",
    maxKbps: 6000,
    suggest: { bitrate: 6000, height: 0 },
  },
  youtube: {
    label: "YouTube",
    url: "rtmps://a.rtmps.youtube.com/live2",
    keyHelp: "YouTube Studio → Create → Go live → Stream → Stream key.",
    keyLink: "https://studio.youtube.com/",
  },
  instagram: {
    label: "Instagram",
    url: "",
    keyHelp: "instagram.com → Create → Live video. Live Producer shows a new stream URL and key every time you go live.",
    keyLink: "https://www.instagram.com/",
    maxKbps: 6000,
    suggest: { bitrate: 4000, height: 720 },
  },
  custom: {
    label: "Custom RTMP",
    url: "",
    keyHelp: "Optional. Appended to the server URL as /<key>.",
  },
};

export const PLATFORM_ORDER: Platform[] = ["twitch", "youtube", "instagram", "custom"];
export const MAX_TARGETS = 6;

export function newTarget(platform: Platform, existing: RtmpTarget[]): RtmpTarget {
  const info = PLATFORMS[platform];
  const sugg = info.suggest && platform === "instagram" ? info.suggest : null;
  const base = platform === "custom" ? "RTMP" : info.label;
  let name = base;
  for (let n = 2; existing.some((t) => t.name === name); n++) name = `${base} ${n}`;
  return {
    id: `new-${Math.random().toString(36).slice(2, 10)}`,
    name,
    enabled: true,
    platform,
    url: info.url,
    streamKey: "",
    query: "",
    transcode: { enabled: !!sugg, bitrate: sugg?.bitrate ?? 6000, height: sugg?.height ?? 0 },
  };
}

export function fullUrl(t: RtmpTarget): string {
  let u = t.url.replace(/\/+$/, "");
  if (t.streamKey) u += "/" + t.streamKey.replace(/^\/+/, "");
  if (t.query) u += (u.includes("?") ? "&" : "?") + t.query.replace(/^\?/, "");
  return u;
}

export const urlOk = (u: string) => /^rtmps?:\/\/[^\s/]+(:\d+)?(\/\S*)?$/i.test(u);
