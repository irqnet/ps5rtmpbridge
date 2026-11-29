import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LogEntry } from "../types";
import { Button } from "./ui";

const sourceColor: Record<LogEntry["source"], string> = {
  app: "text-signal",
  chiaki: "text-ready",
  ffmpeg: "text-standby",
};
const levelColor: Record<LogEntry["level"], string> = {
  debug: "text-dim",
  info: "text-fg",
  warn: "text-standby",
  error: "text-live",
};

type Filter = "all" | LogEntry["source"];

function readOpen(): boolean {
  try {
    return localStorage.getItem("ps5rb.logs.open") !== "0";
  } catch {
    return true;
  }
}

export function LogViewer({ logs, onClear }: { logs: LogEntry[]; onClear: () => void }) {
  const [open, setOpen] = useState(readOpen);
  const [filter, setFilter] = useState<Filter>("all");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem("ps5rb.logs.open", open ? "1" : "0");
    } catch {
      /* private mode */
    }
  }, [open]);

  const shown = useMemo(() => (filter === "all" ? logs : logs.filter((l) => l.source === filter)).slice(-1500), [logs, filter]);

  useLayoutEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown, follow, open]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  const filters: { key: Filter; label: string }[] = [
    { key: "all", label: "All" },
    { key: "chiaki", label: "Remote Play" },
    { key: "ffmpeg", label: "FFmpeg" },
    { key: "app", label: "Bridge" },
  ];

  return (
    <section className="rounded-2xl border border-rule bg-panel">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-6">
        <button className="flex items-center gap-2 text-base font-semibold" aria-expanded={open} onClick={() => setOpen(!open)}>
          <svg className={`size-4 transition-transform ${open ? "rotate-90" : ""}`} viewBox="0 0 16 16" fill="none" aria-hidden>
            <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Live log
          <span className="text-sm font-normal text-dim">{logs.length.toLocaleString()} lines</span>
        </button>
        {open && (
          <div className="flex flex-wrap items-center gap-1">
            <div role="radiogroup" aria-label="Log source" className="flex rounded-lg border border-rule p-0.5">
              {filters.map((f) => (
                <button
                  key={f.key}
                  role="radio"
                  aria-checked={filter === f.key}
                  onClick={() => setFilter(f.key)}
                  className={`rounded-md px-3 py-2 text-xs sm:px-2.5 sm:py-1 ${filter === f.key ? "bg-raised text-fg" : "text-dim hover:text-fg"}`}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <Button variant="quiet" className="!px-2.5 !py-1 text-xs" onClick={onClear}>
              Clear
            </Button>
          </div>
        )}
      </div>
      {open && (
        <div className="relative border-t border-rule">
          <div
            ref={box}
            onScroll={onScroll}
            className="h-[22rem] overflow-auto bg-ink/60 px-4 py-3 font-mono text-[12.5px] leading-[1.55] sm:px-6"
            role="log"
            aria-live="off"
          >
            {shown.length === 0 && <p className="text-dim">Nothing logged yet. Output from chiaki and FFmpeg appears here.</p>}
            {shown.map((l) => (
              <div key={l.id} className="flex gap-3 whitespace-pre-wrap break-all">
                <span className="shrink-0 text-dim tabular-nums">{new Date(l.ts).toLocaleTimeString([], { hour12: false })}</span>
                <span className={`w-12 shrink-0 ${sourceColor[l.source]}`}>{l.source}</span>
                <span className={levelColor[l.level]}>{l.msg}</span>
              </div>
            ))}
          </div>
          {!follow && (
            <button
              onClick={() => setFollow(true)}
              className="absolute right-5 bottom-3 rounded-full bg-signal px-3 py-1 text-xs font-medium text-white shadow-lg"
            >
              Jump to latest
            </button>
          )}
        </div>
      )}
    </section>
  );
}
