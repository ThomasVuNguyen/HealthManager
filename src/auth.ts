import { AuthUser, Env, HttpError } from "./env";

const SESSION_DAYS = 30;
export const API_KEY_PREFIX = "hm_";

export async function hashPassword(password: string, salt: string): Promise<string> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: encoder.encode(salt), iterations: 100000, hash: "SHA-256" },
    keyMaterial,
    256
  );
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}

export function randomHex(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function getTokenFromRequest(request: Request, allowQueryKey = false): string | null {
  const auth = request.headers.get("Authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  if (allowQueryKey) {
    const key = new URL(request.url).searchParams.get("key");
    if (key) return key.trim();
  }
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  return match ? match[1] : null;
}

/** Resolves a session token or an API key (hm_…) to the user it belongs to. */
export async function authenticate(token: string | null, env: Env): Promise<AuthUser | null> {
  if (!token) return null;

  if (token.startsWith(API_KEY_PREFIX)) {
    const hash = await sha256Hex(token);
    const row = await env.DB.prepare(
      "SELECT k.id, k.user_id, u.email FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?"
    )
      .bind(hash)
      .first<{ id: string; user_id: string; email: string }>();
    if (!row) return null;
    await env.DB.prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?").bind(row.id).run();
    return { user_id: row.user_id, email: row.email, via: "api_key" };
  }

  const session = await env.DB.prepare(
    "SELECT u.id AS user_id, u.email FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.token = ? AND s.expires_at > ?"
  )
    .bind(token, new Date().toISOString())
    .first<{ user_id: string; email: string }>();
  return session ? { ...session, via: "session" } : null;
}

function sessionCookie(token: string, maxAge: number): string {
  return `session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export async function createSession(userId: string, env: Env): Promise<{ token: string; cookie: string }> {
  const token = randomHex(32);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").bind(token, userId, expiresAt).run();
  return { token, cookie: sessionCookie(token, SESSION_DAYS * 86400) };
}

export function clearSessionCookie(): string {
  return sessionCookie("", 0);
}

// ── API keys ──

export interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
}

export async function listApiKeys(userId: string, env: Env): Promise<ApiKeyRow[]> {
  const res = await env.DB.prepare(
    "SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC"
  )
    .bind(userId)
    .all<ApiKeyRow>();
  return res.results;
}

export async function createApiKey(userId: string, name: string, env: Env): Promise<ApiKeyRow & { key: string }> {
  const clean = name.trim().slice(0, 80);
  if (!clean) throw new HttpError(400, "name is required");
  const key = API_KEY_PREFIX + randomHex(24);
  const id = crypto.randomUUID();
  const prefix = key.slice(0, 10);
  await env.DB.prepare("INSERT INTO api_keys (id, user_id, name, key_hash, prefix) VALUES (?, ?, ?, ?, ?)")
    .bind(id, userId, clean, await sha256Hex(key), prefix)
    .run();
  const row = await env.DB.prepare("SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE id = ?")
    .bind(id)
    .first<ApiKeyRow>();
  return { ...(row as ApiKeyRow), key };
}

export async function deleteApiKey(userId: string, id: string, env: Env): Promise<void> {
  const res = await env.DB.prepare("DELETE FROM api_keys WHERE id = ? AND user_id = ?").bind(id, userId).run();
  if (res.meta.changes === 0) throw new HttpError(404, "API key not found");
}
