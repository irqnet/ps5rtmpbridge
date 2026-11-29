import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import { DATA_DIR } from "./config.js";

/*
 * Authentication modes (can be combined):
 *  - APP_PASSWORD set:        login form, signed HttpOnly session cookie
 *  - AUTH_TRUST_HEADER set:   requests carrying this header (non-empty) are trusted,
 *                             e.g. "Cf-Access-Authenticated-User-Email" behind Cloudflare Access
 *                             or "X-Forwarded-User" behind an authenticating reverse proxy.
 *  - API_TOKEN set:           requests with "Authorization: Bearer <token>" are trusted,
 *                             for machine clients such as the Home Assistant integration.
 *  - none of them:            no authentication (LAN only!)
 */

const PASSWORD = process.env.APP_PASSWORD ?? "";
const TRUST_HEADER = (process.env.AUTH_TRUST_HEADER ?? "").trim().toLowerCase();
const API_TOKEN = (process.env.API_TOKEN ?? "").trim();
const COOKIE = "ps5rb_session";
const SESSION_DAYS = 30;

function loadSecret(): Buffer {
  const file = path.join(DATA_DIR, ".session-secret");
  try {
    if (existsSync(file)) return Buffer.from(readFileSync(file, "utf8").trim(), "hex");
  } catch {
    /* regenerate */
  }
  const secret = randomBytes(32);
  try {
    writeFileSync(file, secret.toString("hex"), { mode: 0o600 });
  } catch {
    /* data dir not writable: sessions won't survive restarts */
  }
  return secret;
}

let key: Buffer | null = null;
function signingKey(): Buffer {
  // binding the key to the password invalidates all sessions when the password changes
  if (!key) key = createHash("sha256").update(loadSecret()).update(PASSWORD).digest();
  return key;
}

export const authRequired = (): boolean => PASSWORD.length > 0 || TRUST_HEADER.length > 0 || API_TOKEN.length > 0;
export const passwordEnabled = (): boolean => PASSWORD.length > 0;
export const tokenEnabled = (): boolean => API_TOKEN.length > 0;

function sign(payload: string): string {
  return createHmac("sha256", signingKey()).update(payload).digest("base64url");
}

export function makeSessionCookie(): string {
  const exp = Date.now() + SESSION_DAYS * 86400_000;
  const payload = `v1.${exp}`;
  const value = `${payload}.${sign(payload)}`;
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

export const clearSessionCookie = (): string => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function validCookie(value: string | undefined): boolean {
  if (!value) return false;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = parseInt(parts[1], 10);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = Buffer.from(sign(`${parts[0]}.${parts[1]}`));
  const got = Buffer.from(parts[2]);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

export function checkPassword(candidate: unknown): boolean {
  if (!PASSWORD || typeof candidate !== "string") return false;
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(PASSWORD).digest();
  return timingSafeEqual(a, b);
}

function validToken(header: string | undefined): boolean {
  if (!API_TOKEN || !header) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  const a = createHash("sha256").update(m[1].trim()).digest();
  const b = createHash("sha256").update(API_TOKEN).digest();
  return timingSafeEqual(a, b);
}

export function isAuthenticated(req: FastifyRequest): boolean {
  if (!authRequired()) return true;
  if (API_TOKEN && validToken(req.headers.authorization)) return true;
  if (TRUST_HEADER) {
    const v = req.headers[TRUST_HEADER];
    if (typeof v === "string" && v.trim()) return true;
  }
  if (PASSWORD && validCookie(parseCookies(req.headers.cookie)[COOKIE])) return true;
  return false;
}

const PUBLIC_API = new Set(["/api/health", "/api/session", "/api/login", "/api/logout"]);

export async function authHook(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const url = req.url.split("?")[0];
  if (!url.startsWith("/api/") || PUBLIC_API.has(url)) return;
  if (!isAuthenticated(req)) {
    reply.code(401).send({ error: "unauthorized" });
  }
}
