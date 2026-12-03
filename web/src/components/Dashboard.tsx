import { useState } from "react";
import { api } from "../api";
import { PLATFORMS } from "../platforms";
import type { Status, TargetStatus } from "../types";
import { Button, Notice, Tally, Tone, formatDuration, formatKbps, useNow } from "./ui";

const stateWord: Record<Status["state"], string> = {
  idle: "Off air",
  waking: "Waking the PS5",
  connecting: "Connecting",
  streaming: "On air",
  reconnecting: "Reconnecting",
  stopping: "Stopping",
  error: "Stopped with an error",
};

interface Stage {
  name: string;
  tone: Tone;
  line: string;
  detail?: string;
}

function stages(s: Status, now: number): Stage[] {
  const c = s.console;
  const consoleTone: Tone =
    c.reachability === "ready" ? "ready" : c.reachability === "standby" ? "standby" : c.reachability === "unreachable" ? "error" : "off";
  const consoleLine = !c.host
    ? "No console set up"
    : { ready: "Awake", standby: "In rest mode", unreachable: "Not answering", unknown: "Checking…" }[c.reachability];

  const sess = s.session;
  const sessTone: Tone = sess.connected ? "live" : sess.active ? "standby" : "off";
  const sessLine = sess.connected
    ? `${sess.height}p, ${sess.fps} fps, ${formatKbps(sess.kbps)}`
    : sess.active
      ? "Negotiating session…"
      : c.registered
        ? "Not connected"
        : "Not paired";

  const out = s.output;
  const outTone: Tone = out.connected ? "live" : out.running ? "standby" : "off";
  const outLine = out.connected ? `${out.fps} fps, ${formatKbps(out.kbps)}` : out.running ? "Waiting for video…" : "Not running";

  return [
    { name: c.name || "PlayStation 5", tone: consoleTone, line: consoleLine, detail: c.host || undefined },
    { name: "Remote Play", tone: sessTone, line: sessLine, detail: sess.connectedSince ? `up ${formatDuration(now - sess.connectedSince)}` : undefined },
    { name: "FFmpeg", tone: outTone, line: outLine, detail: out.speed ? `${out.speed.toFixed(2)}× realtime` : undefined },
    (() => {
      const live = out.targets.filter((t) => t.state === "live").length;
      const n = out.targets.length;
      return {
        name: n > 1 ? `${n} targets` : "RTMP target",
        tone: (live === n && n > 0 ? "live" : live > 0 ? "standby" : "off") as Tone,
        line: n === 0 ? "None enabled" : n === 1 ? out.targets[0].name : out.running ? `${live} of ${n} live` : out.targets.map((t) => t.name).join(", "),
        detail: out.connectedSince ? `live ${formatDuration(now - out.connectedSince)}` : undefined,
      };
    })(),
  ];
}

function SignalChain({ status, now }: { status: Status; now: number }) {
  const list = stages(status, now);
  return (
    <ol className="grid grid-cols-2 gap-2 md:grid-cols-4 md:gap-0" aria-label="Signal chain">
      {list.map((st, i) => {
        const flowing = st.tone === "live" || (i === 0 && st.tone === "ready");
        return (
          <li key={st.name + i} className={`relative flex ${i < list.length - 1 ? "md:pr-6" : ""}`}>
            <div className={`flex min-w-0 flex-1 flex-col gap-1 rounded-xl border px-3 py-3 md:px-4 md:py-3.5 ${st.tone === "live" ? "border-live/60 bg-live/[0.07]" : "border-rule bg-raised"}`}>
              <div className="flex items-center gap-2.5">
                <Tally tone={st.tone} pulse={st.tone === "live"} />
                <span className="truncate text-sm font-semibold">{st.name}</span>
              </div>
              <span className={`truncate text-sm ${i === 3 ? "font-mono text-xs leading-5" : ""}`} title={st.line}>
                {st.line}
              </span>
              <span className="h-4 truncate text-xs text-dim">{st.detail ?? ""}</span>
            </div>
            {i < list.length - 1 && (
              <span
                aria-hidden
                className={`absolute top-1/2 right-0 hidden h-0.5 w-6 md:block ${flowing ? "bg-signal" : "border-t-2 border-dashed border-rule"}`}
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Viewers({ v }: { v: NonNullable<Status["viewers"]> }) {
  const breakdown = Object.entries(v.byProtocol)
    .filter(([, n]) => n > 0)
    .map(([p, n]) => `${p.toUpperCase()} ${n}`)
    .join(", ");
  const title = v.ok
    ? [v.channelName && `Restreamer channel: ${v.channelName}`, breakdown, v.bandwidthKbit ? `${formatKbps(v.bandwidthKbit)} to viewers` : ""].filter(Boolean).join("\n")
    : (v.error ?? "Restreamer not reachable");
  return (
    <div
      className={`flex shrink-0 items-center gap-2.5 self-start rounded-xl border px-3.5 py-2 ${v.ok && v.count ? "border-signal/50 bg-signal/[0.07]" : "border-rule bg-raised"}`}
      title={title}
    >
      <svg viewBox="0 0 24 24" className={`size-5 ${v.ok ? "text-signal" : "text-dim"}`} fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
        <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" strokeLinejoin="round" />
        <circle cx="12" cy="12" r="3" />
      </svg>
      <div className="flex flex-col leading-tight">
        <span className="text-xl font-semibold tabular-nums">{v.ok && v.count !== null ? v.count : "–"}</span>
        <span className="text-xs text-dim">{v.ok ? (v.count === 1 ? "viewer" : "viewers") : "viewers unavailable"}</span>
      </div>
    </div>
  );
}

const targetWord: Record<TargetStatus["state"], string> = {
  off: "Off",
  connecting: "Connecting…",
  live: "Live",
  retrying: "Retrying",
  failed: "Failed",
};

function TargetRow({ t, now, canReconnect, busy, onReconnect }: { t: TargetStatus; now: number; canReconnect: boolean; busy: boolean; onReconnect: () => void }) {
  const tone: Tone = t.state === "live" ? "live" : t.state === "connecting" ? "standby" : t.state === "retrying" || t.state === "failed" ? "error" : "off";
  const retryIn = t.nextAt ? Math.max(0, Math.ceil((t.nextAt - now) / 1000)) : null;
  const detail =
    t.state === "live" && t.since
      ? `${formatKbps(t.kbps)} · ${formatDuration(now - t.since)}`
      : t.state === "retrying"
        ? `${t.error ?? "Dropped"}${retryIn !== null ? `, again in ${retryIn} s` : ""}`
        : t.state === "failed"
          ? (t.error ?? "Gave up")
          : t.url;
  return (
    <li className="flex items-center gap-3 py-2.5">
      <Tally tone={tone} pulse={t.state === "live"} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium">
          {t.name}
          {t.platform !== "custom" && t.name !== PLATFORMS[t.platform].label && <span className="font-normal text-dim"> · {PLATFORMS[t.platform].label}</span>}
          <span className="font-normal text-dim"> · {targetWord[t.state]}</span>
        </span>
        <span className={`truncate text-xs ${t.state === "live" ? "text-dim" : t.state === "off" ? "font-mono text-dim" : "text-standby"}`} title={detail}>
          {detail}
        </span>
      </div>
      {canReconnect && (
        <Button variant="quiet" className="!px-2 !py-1 text-xs" busy={busy} onClick={onReconnect} title="Reconnect just this target, e.g. after a new stream key">
          Reconnect
        </Button>
      )}
    </li>
  );
}

function Metric({ label, value, warn }: { label: string; value: string | number; warn?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5 py-2">
      <dt className="text-xs text-dim">{label}</dt>
      <dd className={`text-lg font-medium tabular-nums ${warn ? "text-standby" : ""}`}>{value}</dd>
    </div>
  );
}

export function Dashboard({ status, onNavigate }: { status: Status; onNavigate: (tab: "console" | "output") => void }) {
  const now = useNow();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (key: string, path: string, body?: unknown) => {
    setBusy(key);
    setError(null);
    try {
      await api("POST", path, body);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const s = status;
  const running = !["idle", "error"].includes(s.state);
  const awake = s.console.reachability === "ready";
  const canWake = s.console.registered && !awake;
  const wake = () => run("wake", "/api/wake");
  const start = () => run("start", "/api/stream/start");
  const stop = () => run("stop", "/api/stream/stop");
  const restart = () => run("restart", "/api/stream/restart");
  const live = s.state === "streaming" && s.output.connected;
  const word = s.state === "streaming" && !s.output.connected ? "Connected, output pending" : stateWord[s.state];
  const retryIn = s.reconnect.nextAt ? Math.max(0, Math.ceil((s.reconnect.nextAt - now) / 1000)) : null;

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-6 rounded-2xl border border-rule bg-panel p-5 sm:p-7">
        <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-end">
          <div className="min-w-0">
            <div className="flex items-start justify-between gap-4 lg:justify-start lg:gap-6">
              <h1 className={`text-4xl leading-none font-semibold tracking-tight sm:text-5xl ${live ? "text-live" : ""}`}>{word}</h1>
              {s.viewers?.enabled && <Viewers v={s.viewers} />}
            </div>
            <p className="mt-3 text-sm text-dim">
              {s.state === "reconnecting" && s.reconnect.reason
                ? `${s.reconnect.reason}. Retrying${retryIn !== null ? ` in ${retryIn} s` : ""} (attempt ${s.reconnect.attempt}).`
                : s.state === "error"
                  ? s.error
                  : live && s.output.connectedSince
                    ? `Live for ${formatDuration(now - s.output.connectedSince)}`
                    : s.console.runningApp
                      ? `Running on the PS5: ${s.console.runningApp}`
                      : running
                        ? `Since ${new Date(s.since).toLocaleTimeString()}`
                        : "Start the stream to capture the PS5 and push it to your RTMP server."}
            </p>
          </div>
          <div className="hidden flex-wrap gap-2 md:flex">
            <Button onClick={wake} busy={busy === "wake"} disabled={!canWake} title={awake ? "The PS5 is already awake" : undefined}>
              Wake PS5
            </Button>
            {running ? (
              <Button variant="danger" onClick={stop} busy={busy === "stop"}>
                Stop stream
              </Button>
            ) : (
              <Button variant="primary" onClick={start} busy={busy === "start"} disabled={!s.console.registered}>
                Start stream
              </Button>
            )}
            <Button onClick={restart} busy={busy === "restart"} disabled={!s.console.registered}>
              Restart pipeline
            </Button>
          </div>
        </div>

        <SignalChain status={s} now={now} />

        {error && <Notice tone="error">{error}</Notice>}
        {!s.console.registered && (
          <Notice tone="info">
            This bridge is not paired with a PS5 yet.{" "}
            <button className="font-medium text-signal underline underline-offset-2" onClick={() => onNavigate("console")}>
              Pair your PS5
            </button>{" "}
            to start streaming.
          </Notice>
        )}
        {s.console.registered && s.output.targets.length === 0 && (
          <Notice tone="warn">
            No RTMP target is enabled.{" "}
            <button className="font-medium text-signal underline underline-offset-2" onClick={() => onNavigate("output")}>
              Add your RTMP server
            </button>
            .
          </Notice>
        )}
      </section>

      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-2xl border border-rule bg-panel p-5 sm:p-6">
          <h2 className="text-base font-semibold">From the PS5</h2>
          <dl className="mt-3 grid grid-cols-2 gap-x-6 sm:grid-cols-3">
            <Metric label="Frame rate" value={s.session.connected ? `${s.session.fps} fps` : "–"} />
            <Metric label="Bitrate" value={s.session.connected ? formatKbps(s.session.kbps) : "–"} />
            <Metric label="Codec" value={s.session.codec ? s.session.codec.toUpperCase() : "–"} />
            <Metric label="Frames received" value={s.session.frames.toLocaleString()} />
            <Metric label="Frames lost" value={s.session.framesLost.toLocaleString()} warn={s.session.framesLost > 0} />
            <Metric label="FEC failures" value={s.session.fecFailures.toLocaleString()} warn={s.session.fecFailures > 0} />
          </dl>
        </div>
        <div className="rounded-2xl border border-rule bg-panel p-5 sm:p-6">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold">To RTMP</h2>
            <Button variant="quiet" className="!px-2 !py-1 text-xs" disabled={!s.session.active} onClick={() => run("ro", "/api/stream/restart-output")}>
              Restart output only
            </Button>
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-x-6 sm:grid-cols-3">
            <Metric label="Frame rate" value={s.output.connected ? `${s.output.fps} fps` : "–"} />
            <Metric label="Bitrate" value={s.output.connected ? formatKbps(s.output.kbps) : "–"} />
            <Metric label="Speed" value={s.output.connected ? `${s.output.speed.toFixed(2)}×` : "–"} warn={s.output.connected && s.output.speed < 0.95} />
            <Metric label="Dropped frames" value={s.output.dropFrames.toLocaleString()} warn={s.output.dropFrames > 0} />
            <Metric label="Duplicated frames" value={s.output.dupFrames.toLocaleString()} />
            <Metric label="Output restarts" value={s.output.restarts} warn={s.output.restarts > 0} />
          </dl>
          {s.output.targets.length > 0 && (
            <ul className="mt-3 divide-y divide-rule border-t border-rule" aria-label="Targets">
              {s.output.targets.map((t) => (
                <TargetRow
                  key={t.id}
                  t={t}
                  now={now}
                  canReconnect={s.output.running && t.state !== "off"}
                  busy={busy === `rt-${t.id}`}
                  onReconnect={() => run(`rt-${t.id}`, "/api/stream/restart-output", { id: t.id })}
                />
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Phones: the stream controls sit in a thumb-reach bar above the tab bar */}
      <div
        className="fixed inset-x-0 z-20 border-t border-rule bg-ink/95 px-4 py-3 backdrop-blur md:hidden"
        style={{ bottom: "calc(4rem + env(safe-area-inset-bottom))" }}
      >
        <div className="mx-auto grid max-w-xl grid-cols-[1fr_auto_auto] gap-2">
          {running ? (
            <Button variant="danger" size="lg" onClick={stop} busy={busy === "stop"}>
              Stop stream
            </Button>
          ) : (
            <Button variant="primary" size="lg" onClick={start} busy={busy === "start"} disabled={!s.console.registered}>
              Start stream
            </Button>
          )}
          <Button size="lg" onClick={wake} busy={busy === "wake"} disabled={!canWake} aria-label="Wake PS5" className="!px-4">
            Wake
          </Button>
          <Button size="lg" onClick={restart} busy={busy === "restart"} disabled={!s.console.registered} aria-label="Restart pipeline" className="!px-4">
            Restart
          </Button>
        </div>
      </div>
    </div>
  );
}
