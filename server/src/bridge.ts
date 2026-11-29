import { spawn } from "node:child_process";
import { chiakiLevel, lineSplitter, logBus } from "./logbus.js";

export const BRIDGE_BIN = process.env.PS5BRIDGE_BIN ?? "/usr/local/bin/ps5bridge";
export const FFMPEG_BIN = process.env.FFMPEG_BIN ?? "ffmpeg";

export interface DiscoveredHost {
  host: string;
  state: "ready" | "standby" | "unknown";
  ps5: boolean;
  name: string;
  type: string;
  id: string;
  system_version: string;
  request_port: number;
  running_app: string;
  running_app_titleid: string;
}

export interface RegisterResult {
  regist_key: string;
  rp_key: string;
  rp_key_type: number;
  server_mac: string;
  server_nickname: string;
  target: number;
}

/** Run a one-shot ps5bridge command and parse the JSON line it prints on stdout. */
function runOneShot<T>(args: string[], timeoutMs: number, opts: { quiet?: boolean } = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(BRIDGE_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    const stderrLines: string[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on(
      "data",
      lineSplitter((line) => {
        if (line.startsWith("@@")) return;
        stderrLines.push(line);
        if (!opts.quiet) logBus.push("chiaki", chiakiLevel(line), line);
      }),
    );
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`cannot run ps5bridge: ${e.message}`));
    });
    child.on("close", () => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").pop() ?? "";
      try {
        const res = JSON.parse(line);
        if (res.ok) resolve(res as T);
        else reject(new Error(res.error ?? "unknown error"));
      } catch {
        const lastErr = stderrLines.filter((l) => l.startsWith("[E]")).pop();
        reject(new Error(lastErr ?? "ps5bridge produced no result"));
      }
    });
  });
}

export async function discover(host?: string, timeoutSec = 2, quiet = false): Promise<DiscoveredHost[]> {
  const args = ["discover", "--timeout", String(timeoutSec)];
  if (host) args.push("--host", host);
  const res = await runOneShot<{ hosts: DiscoveredHost[] }>(args, (timeoutSec + 5) * 1000, { quiet });
  return res.hosts;
}

export async function wakeup(host: string, registKey: string): Promise<void> {
  await runOneShot(["wakeup", "--host", host, "--regist-key", registKey], 10000);
}

export async function register(host: string, accountIdB64: string, pin: string, broadcast = false): Promise<RegisterResult> {
  const args = ["register", "--host", host, "--account-id", accountIdB64, "--pin", pin];
  if (broadcast) args.push("--broadcast");
  return runOneShot<RegisterResult>(args, 40000);
}
