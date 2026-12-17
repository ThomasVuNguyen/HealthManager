// Shared data layer for the REST API and the MCP server.
import { Env, HttpError } from "./env";

export interface Person {
  id: string;
  name: string;
  notes: string;
  created_at: string;
  file_count?: number;
  total_size?: number;
}

export interface FileMeta {
  id: string;
  person_id: string;
  person_name?: string;
  filename: string;
  content_type: string;
  size: number;
  notes: string;
  /** Date of the test/record itself (YYYY-MM-DD), not the upload time. */
  record_date: string | null;
  r2_key: string;
  created_at: string;
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  ics: "text/calendar",
  yaml: "text/yaml",
  yml: "text/yaml",
  rtf: "application/rtf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odt: "application/vnd.oasis.opendocument.text",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  zip: "application/zip",
  dcm: "application/dicom",
};

export function extOf(filename: string): string {
  const i = filename.lastIndexOf(".");
  return i >= 0 ? filename.slice(i + 1).toLowerCase() : "";
}

export function guessContentType(filename: string, provided?: string | null): string {
  const p = (provided || "").split(";")[0].trim().toLowerCase();
  if (p && p !== "application/octet-stream") return p;
  return MIME_BY_EXT[extOf(filename)] || "application/octet-stream";
}

/** Accepts YYYY-MM-DD (or a full ISO timestamp); "" or null clears it. */
export function normalizeRecordDate(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) throw new HttpError(400, "record_date must be YYYY-MM-DD");
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || y < 1900 || y > 2100) {
    throw new HttpError(400, `record_date ${s} is not a valid date`);
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function cleanFilename(name: string): string {
  const base = name.replace(/[\\/]/g, "_").replace(/[\u0000-\u001f]/g, "").trim();
  if (!base) throw new HttpError(400, "filename is required");
  return base.slice(0, 255);
}

// ── People ──

export async function listPeople(env: Env): Promise<Person[]> {
  const res = await env.DB.prepare(
    `SELECT p.*, COUNT(f.id) AS file_count, COALESCE(SUM(f.size), 0) AS total_size
     FROM people p LEFT JOIN files f ON f.person_id = p.id
     GROUP BY p.id ORDER BY p.created_at ASC`
  ).all<Person>();
  return res.results;
}

export async function getPerson(id: string, env: Env): Promise<Person> {
  const p = await env.DB.prepare("SELECT * FROM people WHERE id = ?").bind(id).first<Person>();
  if (!p) throw new HttpError(404, "Person not found");
  return p;
}

/** Accepts a person's ID or their exact name (case-insensitive). */
export async function resolvePerson(idOrName: string, env: Env): Promise<Person> {
  const key = (idOrName || "").trim();
  if (!key) throw new HttpError(400, "person_id is required");
  const byId = await env.DB.prepare("SELECT * FROM people WHERE id = ?").bind(key).first<Person>();
  if (byId) return byId;
  const byName = await env.DB.prepare("SELECT * FROM people WHERE lower(name) = lower(?)").bind(key).all<Person>();
  if (byName.results.length === 1) return byName.results[0];
  if (byName.results.length > 1) throw new HttpError(400, `More than one person is named "${key}"; use their ID.`);
  throw new HttpError(404, `No person with ID or name "${key}"`);
}

export async function createPerson(input: { name?: string; notes?: string }, env: Env): Promise<Person> {
  const name = (input.name || "").trim();
  if (!name) throw new HttpError(400, "name is required");
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO people (id, name, notes) VALUES (?, ?, ?)")
    .bind(id, name.slice(0, 200), (input.notes || "").slice(0, 20000))
    .run();
  return getPerson(id, env);
}

export async function updatePerson(id: string, input: { name?: string; notes?: string }, env: Env): Promise<Person> {
  await getPerson(id, env);
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw new HttpError(400, "name cannot be empty");
    await env.DB.prepare("UPDATE people SET name = ? WHERE id = ?").bind(name.slice(0, 200), id).run();
  }
  if (input.notes !== undefined) {
    await env.DB.prepare("UPDATE people SET notes = ? WHERE id = ?").bind(String(input.notes).slice(0, 20000), id).run();
  }
  return getPerson(id, env);
}

export async function deletePerson(id: string, env: Env): Promise<{ deleted_files: number }> {
  await getPerson(id, env);
  const files = await env.DB.prepare("SELECT r2_key FROM files WHERE person_id = ?").bind(id).all<{ r2_key: string }>();
  const keys = files.results.map((f) => f.r2_key);
  for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM links WHERE person_id = ? OR file_id IN (SELECT id FROM files WHERE person_id = ?)").bind(id, id),
    env.DB.prepare("DELETE FROM files WHERE person_id = ?").bind(id),
    env.DB.prepare("DELETE FROM people WHERE id = ?").bind(id),
  ]);
  return { deleted_files: keys.length };
}

// ── Files ──

export interface ListFilesOptions {
  person_id?: string;
  query?: string;
  type?: string;
  limit?: number;
  offset?: number;
  sort?: FileSort;
  date_from?: string;
  date_to?: string;
  undated?: boolean;
}

export const FILE_SORTS = ["date", "date_oldest", "newest", "oldest", "name", "size"] as const;
export type FileSort = (typeof FILE_SORTS)[number];
// Files without a record date sort by their upload day.
const EFFECTIVE_DATE = "COALESCE(f.record_date, substr(f.created_at, 1, 10))";

const TYPE_FILTERS: Record<string, string> = {
  pdf: "(f.content_type = 'application/pdf' OR lower(f.filename) LIKE '%.pdf')",
  image: "f.content_type LIKE 'image/%'",
  spreadsheet:
    "(f.content_type IN ('text/csv','text/tab-separated-values','application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/vnd.oasis.opendocument.spreadsheet') OR lower(f.filename) LIKE '%.csv' OR lower(f.filename) LIKE '%.tsv' OR lower(f.filename) LIKE '%.xls%')",
  document:
    "(f.content_type IN ('application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/rtf','application/vnd.oasis.opendocument.text') OR lower(f.filename) LIKE '%.doc%')",
  text: "(f.content_type LIKE 'text/%' OR f.content_type IN ('application/json','application/xml'))",
  audio: "f.content_type LIKE 'audio/%'",
  video: "f.content_type LIKE 'video/%'",
};

export const FILE_TYPES = Object.keys(TYPE_FILTERS);

export async function listFiles(opts: ListFilesOptions, env: Env): Promise<{ files: FileMeta[]; total: number }> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (opts.person_id) {
    where.push("f.person_id = ?");
    binds.push(opts.person_id);
  }
  if (opts.query) {
    const q = `%${opts.query.toLowerCase()}%`;
    where.push("(lower(f.filename) LIKE ? OR lower(f.notes) LIKE ? OR lower(p.name) LIKE ?)");
    binds.push(q, q, q);
  }
  if (opts.type) {
    const filter = TYPE_FILTERS[opts.type];
    if (!filter) throw new HttpError(400, `type must be one of: ${FILE_TYPES.join(", ")}`);
    where.push(filter);
  }
  if (opts.date_from) {
    where.push("f.record_date >= ?");
    binds.push(normalizeRecordDate(opts.date_from));
  }
  if (opts.date_to) {
    where.push("f.record_date <= ?");
    binds.push(normalizeRecordDate(opts.date_to));
  }
  if (opts.undated) where.push("f.record_date IS NULL");
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const orders: Record<FileSort, string> = {
    date: `${EFFECTIVE_DATE} DESC, f.created_at DESC, lower(f.filename) ASC`,
    date_oldest: `${EFFECTIVE_DATE} ASC, f.created_at ASC, lower(f.filename) ASC`,
    newest: "f.created_at DESC",
    oldest: "f.created_at ASC",
    name: "lower(f.filename) ASC",
    size: "f.size DESC",
  };
  if (opts.sort && !orders[opts.sort]) throw new HttpError(400, `sort must be one of: ${FILE_SORTS.join(", ")}`);
  const order = orders[opts.sort || "date"];
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 1000);
  const offset = Math.max(Number(opts.offset) || 0, 0);

  const [rows, count] = await env.DB.batch([
    env.DB.prepare(
      `SELECT f.*, p.name AS person_name FROM files f JOIN people p ON p.id = f.person_id ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`
    ).bind(...binds, limit, offset),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM files f JOIN people p ON p.id = f.person_id ${whereSql}`).bind(...binds),
  ]);
  return {
    files: rows.results as unknown as FileMeta[],
    total: ((count.results[0] as { n: number } | undefined)?.n ?? 0) as number,
  };
}

export async function getFile(id: string, env: Env): Promise<FileMeta> {
  const f = await env.DB.prepare("SELECT f.*, p.name AS person_name FROM files f JOIN people p ON p.id = f.person_id WHERE f.id = ?")
    .bind(id)
    .first<FileMeta>();
  if (!f) throw new HttpError(404, "File not found");
  return f;
}

export async function putFile(
  input: {
    person_id: string;
    filename: string;
    content_type?: string | null;
    body: ReadableStream | ArrayBuffer | Uint8Array | string | Blob;
    notes?: string;
    record_date?: string | null;
  },
  env: Env
): Promise<FileMeta> {
  const person = await getPerson(input.person_id, env);
  const filename = cleanFilename(input.filename);
  const contentType = guessContentType(filename, input.content_type);
  const recordDate = normalizeRecordDate(input.record_date);
  const id = crypto.randomUUID();
  const r2Key = `${person.id}/${id}/${filename}`;
  const obj = await env.BUCKET.put(r2Key, input.body as ReadableStream, { httpMetadata: { contentType } });
  if (!obj) throw new HttpError(500, "Storage write failed");
  await env.DB.prepare(
    "INSERT INTO files (id, person_id, filename, content_type, size, r2_key, notes, record_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(id, person.id, filename, contentType, obj.size, r2Key, (input.notes || "").slice(0, 20000), recordDate)
    .run();
  return getFile(id, env);
}

export async function updateFile(
  id: string,
  input: { filename?: string; notes?: string; person_id?: string; content_type?: string; record_date?: string | null },
  env: Env
): Promise<FileMeta> {
  const file = await getFile(id, env);
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (input.filename !== undefined) {
    const filename = cleanFilename(input.filename);
    sets.push("filename = ?");
    binds.push(filename);
    // Keep the content type in step when the extension changes and none was given.
    if (input.content_type === undefined && extOf(filename) !== extOf(file.filename)) {
      const guessed = guessContentType(filename);
      if (guessed !== "application/octet-stream") {
        sets.push("content_type = ?");
        binds.push(guessed);
      }
    }
  }
  if (input.content_type !== undefined) {
    sets.push("content_type = ?");
    binds.push(input.content_type.trim().toLowerCase() || "application/octet-stream");
  }
  if (input.notes !== undefined) {
    sets.push("notes = ?");
    binds.push(String(input.notes).slice(0, 20000));
  }
  if (input.record_date !== undefined) {
    sets.push("record_date = ?");
    binds.push(normalizeRecordDate(input.record_date));
  }
  if (input.person_id !== undefined) {
    const person = await getPerson(input.person_id, env);
    sets.push("person_id = ?");
    binds.push(person.id);
  }
  if (sets.length) {
    await env.DB.prepare(`UPDATE files SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, id).run();
  }
  return getFile(id, env);
}

export async function deleteFile(id: string, env: Env): Promise<void> {
  const file = await getFile(id, env);
  await env.BUCKET.delete(file.r2_key);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM links WHERE file_id = ?").bind(id),
    env.DB.prepare("DELETE FROM files WHERE id = ?").bind(id),
  ]);
}

export async function getFileObject(file: FileMeta, env: Env): Promise<R2ObjectBody> {
  const obj = await env.BUCKET.get(file.r2_key);
  if (!obj) throw new HttpError(404, "File not found in storage");
  return obj;
}

// ── Time-limited links (download / upload) ──

export interface LinkRow {
  token: string;
  kind: "download" | "upload";
  file_id: string | null;
  person_id: string | null;
  filename: string | null;
  content_type: string | null;
  notes: string | null;
  record_date: string | null;
  created_by: string;
  expires_at: string;
  used_at: string | null;
}

export async function createLink(
  input: Omit<LinkRow, "token" | "expires_at" | "used_at"> & { minutes: number },
  env: Env
): Promise<LinkRow> {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const minutes = Math.min(Math.max(Math.round(input.minutes) || 60, 1), 7 * 24 * 60);
  const expires_at = new Date(Date.now() + minutes * 60_000).toISOString();
  await env.DB.prepare(
    "INSERT INTO links (token, kind, file_id, person_id, filename, content_type, notes, record_date, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(token, input.kind, input.file_id, input.person_id, input.filename, input.content_type, input.notes, input.record_date, input.created_by, expires_at)
    .run();
  // Opportunistic cleanup of expired links.
  await env.DB.prepare("DELETE FROM links WHERE expires_at < ?").bind(new Date(Date.now() - 86400_000).toISOString()).run();
  return { token, expires_at, used_at: null, ...input };
}

export async function getValidLink(token: string, kind: LinkRow["kind"], env: Env): Promise<LinkRow> {
  const link = await env.DB.prepare("SELECT * FROM links WHERE token = ? AND kind = ?").bind(token, kind).first<LinkRow>();
  if (!link || link.expires_at < new Date().toISOString()) throw new HttpError(404, "Link not found or expired");
  if (kind === "upload" && link.used_at) throw new HttpError(410, "This upload link was already used");
  return link;
}

export async function markLinkUsed(token: string, env: Env): Promise<boolean> {
  const res = await env.DB.prepare("UPDATE links SET used_at = datetime('now') WHERE token = ? AND used_at IS NULL").bind(token).run();
  return res.meta.changes > 0;
}

export async function getOverview(env: Env) {
  const [people, totals, byType, recent] = await env.DB.batch([
    env.DB.prepare(
      `SELECT p.id, p.name, p.notes, COUNT(f.id) AS file_count, COALESCE(SUM(f.size),0) AS total_size, MAX(f.created_at) AS last_upload
       FROM people p LEFT JOIN files f ON f.person_id = p.id GROUP BY p.id ORDER BY p.created_at ASC`
    ),
    env.DB.prepare("SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes, SUM(record_date IS NULL) AS files_without_record_date FROM files"),
    env.DB.prepare("SELECT content_type, COUNT(*) AS count FROM files GROUP BY content_type ORDER BY count DESC"),
    env.DB.prepare(
      "SELECT f.id, f.filename, f.content_type, f.size, f.record_date, f.created_at, p.name AS person_name FROM files f JOIN people p ON p.id = f.person_id ORDER BY f.created_at DESC LIMIT 10"
    ),
  ]);
  return {
    totals: totals.results[0],
    people: people.results,
    files_by_type: byType.results,
    recent_files: recent.results,
  };
}
