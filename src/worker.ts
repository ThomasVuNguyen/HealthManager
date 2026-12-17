import { AuthUser, Env, HttpError, corsHeaders, errorResponse, json } from "./env";
import {
  authenticate,
  clearSessionCookie,
  createApiKey,
  createSession,
  deleteApiKey,
  getTokenFromRequest,
  hashPassword,
  listApiKeys,
} from "./auth";
import * as data from "./data";
import { handleMcp } from "./mcp";

function matchRoute(method: string, pattern: string, req: { method: string; pathname: string }): Record<string, string> | null {
  if (req.method !== method) return null;
  const patternParts = pattern.split("/").filter(Boolean);
  const pathParts = req.pathname.split("/").filter(Boolean);
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i++) {
    if (patternParts[i].startsWith(":")) params[patternParts[i].slice(1)] = decodeURIComponent(pathParts[i]);
    else if (patternParts[i] !== pathParts[i]) return null;
  }
  return params;
}

async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

// ── Auth handlers ──

async function register(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ email?: string; password?: string }>(request);
  const email = body.email?.trim().toLowerCase();
  const password = body.password;
  if (!email || !password) return errorResponse("email and password are required");
  if (password.length < 6) return errorResponse("password must be at least 6 characters");
  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return errorResponse("email already registered");

  const id = crypto.randomUUID();
  const salt = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO users (id, email, password_hash, salt) VALUES (?, ?, ?, ?)")
    .bind(id, email, await hashPassword(password, salt), salt)
    .run();
  const session = await createSession(id, env);
  return json({ user: { id, email } }, 201, { "Set-Cookie": session.cookie });
}

async function login(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ email?: string; password?: string }>(request);
  const email = body.email?.trim().toLowerCase();
  const password = body.password;
  if (!email || !password) return errorResponse("email and password are required");
  const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<Record<string, string>>();
  if (!user || (await hashPassword(password, user.salt)) !== user.password_hash) {
    return errorResponse("invalid email or password", 401);
  }
  const session = await createSession(user.id, env);
  // token is returned for programmatic clients (e.g. the stdio MCP bridge).
  return json({ user: { id: user.id, email: user.email }, token: session.token }, 200, { "Set-Cookie": session.cookie });
}

async function logout(request: Request, env: Env): Promise<Response> {
  const token = getTokenFromRequest(request);
  if (token && !token.startsWith("hm_")) await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
  return json({ success: true }, 200, { "Set-Cookie": clearSessionCookie() });
}

// ── File serving ──

const INLINE_SAFE = /^(application\/pdf|image\/(png|jpe?g|gif|webp|avif|bmp|heic|heif|tiff)|audio\/|video\/|text\/(plain|csv|tab-separated-values|markdown|calendar|yaml)|application\/json)/;

function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function serveFile(file: data.FileMeta, request: Request, env: Env, forceDownload: boolean): Promise<Response> {
  const range = request.headers.get("Range");
  const obj = await env.BUCKET.get(file.r2_key, range ? { range: request.headers } : undefined);
  if (!obj) return errorResponse("File not found in storage", 404);

  const ct = file.content_type || "application/octet-stream";
  const inline = !forceDownload && INLINE_SAFE.test(ct);
  const headers: Record<string, string> = {
    // Active content (html, svg, xml…) is never rendered in our origin.
    "Content-Type": inline ? (ct.startsWith("text/") ? `${ct}; charset=utf-8` : ct) : forceDownload ? ct : "application/octet-stream",
    "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", file.filename),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=300",
    "Accept-Ranges": "bytes",
    ...corsHeaders(),
  };
  if (ct !== "application/pdf") headers["Content-Security-Policy"] = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

  const r = (obj as R2ObjectBody).range as { offset?: number; length?: number } | undefined;
  if (range && r && r.offset !== undefined) {
    const length = r.length ?? obj.size - r.offset;
    headers["Content-Range"] = `bytes ${r.offset}-${r.offset + length - 1}/${obj.size}`;
    headers["Content-Length"] = String(length);
    return new Response((obj as R2ObjectBody).body, { status: 206, headers });
  }
  headers["Content-Length"] = String(obj.size);
  return new Response((obj as R2ObjectBody).body, { headers });
}

async function serveThumb(file: data.FileMeta, request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const width = Math.min(Math.max(Number(new URL(request.url).searchParams.get("w")) || 480, 64), 1600);
  if (!file.content_type.startsWith("image/") || !env.IMAGES) return serveFile(file, request, env, false);

  const cache = caches.default;
  const cacheKey = new Request(`https://thumbs.healthmanager.internal/${file.id}/${width}`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const obj = await env.BUCKET.get(file.r2_key);
  if (!obj) return errorResponse("File not found in storage", 404);
  try {
    const out = await env.IMAGES.input(obj.body)
      .transform({ width, height: width, fit: "scale-down" })
      .output({ format: "image/webp", quality: 78 });
    const res = out.response();
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", "private, max-age=86400");
    headers.set("X-Content-Type-Options", "nosniff");
    const response = new Response(res.body, { headers });
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  } catch {
    return serveFile(file, request, env, false);
  }
}

// ── Main handler ──

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const req = { method: request.method, pathname: url.pathname.replace(/\/+$/, "") || "/" };
  let p: Record<string, string> | null;

  // MCP endpoint (API key or session).
  if (req.pathname === "/mcp") {
    const user = await authenticate(getTokenFromRequest(request, true), env);
    return handleMcp(request, env, user);
  }

  // ── Public routes ──
  if (matchRoute("POST", "/api/auth/register", req)) return register(request, env);
  if (matchRoute("POST", "/api/auth/login", req)) return login(request, env);
  if (matchRoute("POST", "/api/auth/logout", req)) return logout(request, env);

  // Time-limited download link
  if ((p = matchRoute("GET", "/api/dl/:token", req))) {
    const link = await data.getValidLink(p.token, "download", env);
    const file = await data.getFile(link.file_id!, env);
    return serveFile(file, request, env, url.searchParams.get("download") === "1");
  }

  // One-time upload link: PUT raw bytes
  if ((p = matchRoute("PUT", "/api/upload/:token", req)) || (p = matchRoute("POST", "/api/upload/:token", req))) {
    const link = await data.getValidLink(p.token, "upload", env);
    if (!request.body) return errorResponse("request body is empty");
    if (!(await data.markLinkUsed(link.token, env))) return errorResponse("This upload link was already used", 410);
    let body: ReadableStream | ArrayBuffer = request.body;
    if (!request.headers.get("Content-Length")) body = await request.arrayBuffer();
    const file = await data.putFile(
      {
        person_id: link.person_id!,
        filename: link.filename!,
        content_type: link.content_type || request.headers.get("Content-Type"),
        body,
        notes: link.notes || undefined,
        record_date: link.record_date,
      },
      env
    );
    const { r2_key: _k, ...meta } = file;
    return json({ file: meta }, 201);
  }

  // ── Protected routes ──
  const user: AuthUser | null = await authenticate(getTokenFromRequest(request), env);
  if (!user) return errorResponse("not authenticated", 401);

  if (matchRoute("GET", "/api/auth/me", req)) return json({ user: { id: user.user_id, email: user.email } });

  // API keys (browser session only, so a leaked key can't mint more keys)
  if (req.pathname.startsWith("/api/keys") && user.via !== "session") return errorResponse("API keys can only be managed from the app", 403);
  if (matchRoute("GET", "/api/keys", req)) return json(await listApiKeys(user.user_id, env));
  if (matchRoute("POST", "/api/keys", req)) {
    const body = await readJson<{ name?: string }>(request);
    return json(await createApiKey(user.user_id, body.name || "agent", env), 201);
  }
  if ((p = matchRoute("DELETE", "/api/keys/:id", req))) {
    await deleteApiKey(user.user_id, p.id, env);
    return json({ success: true });
  }

  // People
  if (matchRoute("GET", "/api/people", req)) return json(await data.listPeople(env));
  if (matchRoute("POST", "/api/people", req)) return json(await data.createPerson(await readJson(request), env), 201);
  if ((p = matchRoute("GET", "/api/people/:id", req))) return json(await data.getPerson(p.id, env));
  if ((p = matchRoute("PATCH", "/api/people/:id", req))) return json(await data.updatePerson(p.id, await readJson(request), env));
  if ((p = matchRoute("DELETE", "/api/people/:id", req))) return json({ success: true, ...(await data.deletePerson(p.id, env)) });

  // Files
  if ((p = matchRoute("GET", "/api/people/:personId/files", req))) {
    await data.getPerson(p.personId, env);
    return json((await data.listFiles({ person_id: p.personId, limit: 1000 }, env)).files);
  }
  if ((p = matchRoute("POST", "/api/people/:personId/files", req))) {
    const form = await request.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") return errorResponse("file field is required (multipart/form-data)");
    const notes = form.get("notes");
    const recordDate = form.get("record_date");
    return json(
      await data.putFile(
        {
          person_id: p.personId,
          filename: file.name,
          content_type: file.type,
          body: file,
          notes: typeof notes === "string" ? notes : undefined,
          record_date: typeof recordDate === "string" ? recordDate : undefined,
        },
        env
      ),
      201
    );
  }
  if (matchRoute("GET", "/api/files", req)) {
    const s = url.searchParams;
    return json(
      await data.listFiles(
        {
          person_id: s.get("person_id") || undefined,
          query: s.get("q") || undefined,
          type: s.get("type") || undefined,
          sort: (s.get("sort") as data.ListFilesOptions["sort"]) || undefined,
          date_from: s.get("date_from") || undefined,
          date_to: s.get("date_to") || undefined,
          undated: s.get("undated") === "1",
          limit: Number(s.get("limit")) || 1000,
          offset: Number(s.get("offset")) || 0,
        },
        env
      )
    );
  }
  if ((p = matchRoute("GET", "/api/files/:fileId", req))) return json(await data.getFile(p.fileId, env));
  if ((p = matchRoute("PATCH", "/api/files/:fileId", req))) return json(await data.updateFile(p.fileId, await readJson(request), env));
  if ((p = matchRoute("DELETE", "/api/files/:fileId", req))) {
    await data.deleteFile(p.fileId, env);
    return json({ success: true });
  }
  if ((p = matchRoute("GET", "/api/files/:fileId/download", req))) {
    return serveFile(await data.getFile(p.fileId, env), request, env, url.searchParams.get("download") === "1");
  }
  if ((p = matchRoute("GET", "/api/files/:fileId/thumb", req))) return serveThumb(await data.getFile(p.fileId, env), request, env, ctx);

  return errorResponse("Not found", 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/api/") && pathname !== "/mcp" && pathname !== "/mcp/") {
      return env.ASSETS.fetch(request);
    }
    try {
      return await route(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return errorResponse(err.message, err.status);
      console.error(err);
      const message = err instanceof Error ? err.message : "Internal server error";
      return errorResponse(message, 500);
    }
  },
} satisfies ExportedHandler<Env>;
