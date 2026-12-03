import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authHook, authRequired, checkPassword, clearSessionCookie, isAuthenticated, makeSessionCookie, passwordEnabled, tokenEnabled } from "./auth.js";
import { discover, register } from "./bridge.js";
import { configStore, publicConfig } from "./config.js";
import { LogEntry, logBus } from "./logbus.js";
import { Status, pipeline } from "./pipeline.js";
import { RestreamerClient, RestreamerError, RestreamerMonitor } from "./restreamer.js";

const PORT = parseInt(process.env.PORT ?? "8088", 10);
const HOST = process.env.HOST ?? "0.0.0.0";
const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = process.env.WEB_DIR ?? path.resolve(here, "../public");

await configStore.load();
const viewers = new RestreamerMonitor((v, changed) => pipeline.setViewers(v, changed));

const app = Fastify({
  logger: false,
  trustProxy: true,
  bodyLimit: 64 * 1024,
});

app.addHook("onRequest", authHook);

function fail(reply: any, code: number, error: string) {
  return reply.code(code).send({ error });
}

/* ---------------------------------------------------------------- */
/* health & auth                                                     */
/* ---------------------------------------------------------------- */

app.get("/api/health", async () => ({ ok: true, state: pipeline.status.state, uptime: Math.round(process.uptime()) }));

app.get("/api/session", async (req) => ({
  authenticated: isAuthenticated(req),
  authRequired: authRequired(),
  passwordLogin: passwordEnabled(),
}));

app.post("/api/login", async (req, reply) => {
  const body = (req.body ?? {}) as { password?: string };
  if (!passwordEnabled()) return fail(reply, 400, "password login is not enabled");
  if (!checkPassword(body.password)) {
    await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
    return fail(reply, 401, "wrong password");
  }
  reply.header("set-cookie", makeSessionCookie());
  return { ok: true };
});

app.post("/api/logout", async (_req, reply) => {
  reply.header("set-cookie", clearSessionCookie());
  return { ok: true };
});

/* ---------------------------------------------------------------- */
/* config                                                            */
/* ---------------------------------------------------------------- */

app.get("/api/config", async () => publicConfig(configStore.get()));

app.put("/api/config", async (req) => {
  const body: any = req.body ?? {};
  // pairing data is only ever written by /api/register
  if (body.ps5) {
    delete body.ps5.registration;
    if (typeof body.ps5.host === "string" && body.ps5.host.trim() !== configStore.get().ps5.host && !("name" in body.ps5)) body.ps5.name = "";
  }
  const next = await configStore.update(body);
  pipeline.refreshConsoleInfo();
  viewers.refresh();
  logBus.app("info", "Configuration saved");
  return publicConfig(next);
});

/** Check Restreamer settings (unsaved ones from the form, or the stored ones) and list its channels. */
app.post("/api/restreamer/test", async (req, reply) => {
  const body = (req.body ?? {}) as { url?: string; username?: string; password?: string };
  const stored = configStore.get().restreamer;
  const url = (typeof body.url === "string" ? body.url : stored.url).trim().replace(/\/+$/, "").replace(/\/(api|ui)$/i, "");
  const username = typeof body.username === "string" ? body.username.trim() : stored.username;
  const password = typeof body.password === "string" && body.password !== "****" ? body.password : stored.password;
  if (!/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(url)) return fail(reply, 400, "Enter the Restreamer address, e.g. http://192.168.1.10:8080");
  try {
    const client = new RestreamerClient({ url, username, password });
    const version = await client.version();
    const channels = await client.channels();
    await client.activeSessions();
    return { ok: true, version, channels };
  } catch (e: any) {
    return fail(reply, e instanceof RestreamerError ? 400 : 500, e.message);
  }
});

/* ---------------------------------------------------------------- */
/* PS5                                                               */
/* ---------------------------------------------------------------- */

app.post("/api/discover", async (req, reply) => {
  const body = (req.body ?? {}) as { host?: string };
  const host = typeof body.host === "string" && body.host.trim() ? body.host.trim() : undefined;
  if (host && !/^[a-zA-Z0-9.:-]+$/.test(host)) return fail(reply, 400, "invalid host");
  try {
    const hosts = await discover(host, 3);
    logBus.app("info", `Discovery${host ? ` (${host})` : " (broadcast)"}: found ${hosts.length} console(s)`);
    return { hosts };
  } catch (e: any) {
    return fail(reply, 500, e.message);
  }
});

app.post("/api/register", async (req, reply) => {
  const body = (req.body ?? {}) as { host?: string; accountId?: string; pin?: string };
  const host = (body.host ?? configStore.get().ps5.host ?? "").trim();
  const accountId = (body.accountId ?? configStore.get().ps5.psnAccountId ?? "").trim();
  const pin = (body.pin ?? "").replace(/\s/g, "");
  if (!host || !/^[a-zA-Z0-9.:-]+$/.test(host)) return fail(reply, 400, "PS5 host / IP is required");
  if (!/^[A-Za-z0-9+/]{11}=$/.test(accountId)) return fail(reply, 400, "PSN Account-ID must be 8 bytes in Base64 (12 characters ending with '=')");
  if (!/^\d{8}$/.test(pin)) return fail(reply, 400, "The pairing PIN has 8 digits");
  if (pipeline.isActive()) return fail(reply, 409, "Stop the stream before pairing");

  logBus.app("info", `Pairing with ${host}…`);
  try {
    const res = await register(host, accountId, pin);
    const cfg = configStore.get();
    await configStore.set({
      ...cfg,
      ps5: {
        ...cfg.ps5,
        host,
        psnAccountId: accountId,
        name: res.server_nickname || cfg.ps5.name,
        registration: {
          registKey: res.regist_key,
          rpKey: res.rp_key,
          nickname: res.server_nickname,
          serverMac: res.server_mac,
          registeredAt: new Date().toISOString(),
        },
      },
    });
    pipeline.refreshConsoleInfo();
    logBus.app("info", `Paired with ${res.server_nickname || host}`);
    return { ok: true, nickname: res.server_nickname };
  } catch (e: any) {
    logBus.app("error", `Pairing failed: ${e.message}`);
    return fail(reply, 400, e.message);
  }
});

app.delete("/api/register", async (_req, reply) => {
  if (pipeline.isActive()) return fail(reply, 409, "Stop the stream first");
  await configStore.update({ ps5: { registration: null } });
  pipeline.refreshConsoleInfo();
  logBus.app("info", "Pairing removed");
  return { ok: true };
});

app.post("/api/wake", async (_req, reply) => {
  try {
    const state = await pipeline.wake();
    return { ok: true, state };
  } catch (e: any) {
    return fail(reply, 400, e.message);
  }
});

/* ---------------------------------------------------------------- */
/* stream control                                                    */
/* ---------------------------------------------------------------- */

app.get("/api/status", async () => pipeline.status);

app.post("/api/stream/start", async (_req, reply) => {
  try {
    await pipeline.start();
    return { ok: true };
  } catch (e: any) {
    return fail(reply, 400, e.message);
  }
});

app.post("/api/stream/stop", async () => {
  await pipeline.stop();
  return { ok: true };
});

app.post("/api/stream/restart", async (_req, reply) => {
  try {
    await pipeline.restart();
    return { ok: true };
  } catch (e: any) {
    return fail(reply, 400, e.message);
  }
});

/** Restart the RTMP side. Body {"id": "<target id>"} reconnects just that target. */
app.post("/api/stream/restart-output", async (req, reply) => {
  const body = (req.body ?? {}) as { id?: unknown };
  const id = typeof body.id === "string" && body.id ? body.id : undefined;
  if (!pipeline.restartOutput(id) && id) return fail(reply, 404, "That target is not running");
  return { ok: true };
});

/* ---------------------------------------------------------------- */
/* logs & live events                                                */
/* ---------------------------------------------------------------- */

app.get("/api/logs", async (req) => {
  const q = req.query as { since?: string; limit?: string };
  return logBus.since(parseInt(q.since ?? "0", 10) || 0, Math.min(3000, parseInt(q.limit ?? "1000", 10) || 1000));
});

app.delete("/api/logs", async () => {
  logBus.clear();
  return { ok: true };
});

app.get("/api/events", (req, reply) => {
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (event: string, data: unknown) => reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send("status", pipeline.status);
  const onStatus = (s: Status) => send("status", s);
  const onLog = (l: LogEntry) => send("log", l);
  pipeline.on("status", onStatus);
  logBus.on("log", onLog);
  const ping = setInterval(() => reply.raw.write(`: ping\n\n`), 15000);
  req.raw.on("close", () => {
    clearInterval(ping);
    pipeline.off("status", onStatus);
    logBus.off("log", onLog);
  });
  reply.hijack();
});

/* ---------------------------------------------------------------- */
/* web UI                                                            */
/* ---------------------------------------------------------------- */

if (existsSync(WEB_DIR)) {
  await app.register(fastifyStatic, {
    root: WEB_DIR,
    wildcard: false,
    cacheControl: false,
    index: ["index.html"],
    setHeaders(res, filePath) {
      // hashed bundles are immutable; the shell, manifest and service worker must revalidate
      if (filePath.includes(`${path.sep}assets${path.sep}`)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      else res.setHeader("Cache-Control", "no-cache");
      if (filePath.endsWith(".webmanifest")) res.setHeader("Content-Type", "application/manifest+json");
    },
  });
  app.setNotFoundHandler((req, reply) => {
    // SPA routes get the shell; missing files (e.g. an old bundle hash) get a real 404
    if (req.method === "GET" && !req.url.startsWith("/api/") && !req.url.startsWith("/assets/") && !/\.[a-z0-9]+(\?|$)/i.test(req.url))
      return reply.sendFile("index.html");
    return reply.code(404).send({ error: "not found" });
  });
} else {
  logBus.app("warn", `Web UI directory ${WEB_DIR} not found, serving API only`);
}

/* ---------------------------------------------------------------- */

pipeline.init();
viewers.start();

const shutdown = async (sig: string) => {
  logBus.app("info", `${sig} received, shutting down`);
  const t = setTimeout(() => process.exit(0), 9000);
  try {
    await pipeline.stop();
    await app.close();
  } finally {
    clearTimeout(t);
    process.exit(0);
  }
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port: PORT, host: HOST });
logBus.app(
  "info",
  `ps5rtmpbridge listening on http://${HOST}:${PORT} (auth: ${authRequired() ? [passwordEnabled() && "password", process.env.AUTH_TRUST_HEADER && "trusted-header", tokenEnabled() && "api-token"].filter(Boolean).join(", ") : "disabled"})`,
);
