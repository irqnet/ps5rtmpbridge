import { EventEmitter } from "node:events";

export type LogSource = "app" | "chiaki" | "ffmpeg";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  id: number;
  ts: number;
  source: LogSource;
  level: LogLevel;
  msg: string;
}

const MAX_ENTRIES = 3000;

class LogBus extends EventEmitter {
  private entries: LogEntry[] = [];
  private nextId = 1;

  push(source: LogSource, level: LogLevel, msg: string): void {
    const entry: LogEntry = { id: this.nextId++, ts: Date.now(), source, level, msg: msg.slice(0, 4000) };
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    const line = `[${source}] ${msg}`;
    if (level === "error") console.error(line);
    else console.log(line);
    this.emit("log", entry);
  }

  app(level: LogLevel, msg: string): void {
    this.push("app", level, msg);
  }

  since(id: number, limit = 1000): LogEntry[] {
    const out = this.entries.filter((e) => e.id > id);
    return out.slice(-limit);
  }

  clear(): void {
    this.entries = [];
  }
}

export const logBus = new LogBus();
logBus.setMaxListeners(100);

/** Split a stream of chunks into lines. */
export function lineSplitter(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  let buf = "";
  return (chunk) => {
    buf += chunk.toString();
    let idx: number;
    while ((idx = buf.search(/[\r\n]/)) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.trim()) onLine(line);
    }
    if (buf.length > 65536) {
      onLine(buf);
      buf = "";
    }
  };
}

/** Map chiaki "[L] msg" prefix to a level. */
export function chiakiLevel(line: string): LogLevel {
  const m = /^\[([A-Z])\]/.exec(line);
  switch (m?.[1]) {
    case "E":
      return "error";
    case "W":
      return "warn";
    case "D":
    case "V":
      return "debug";
    default:
      return "info";
  }
}
