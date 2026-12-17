// Remote MCP server (Streamable HTTP, stateless, JSON responses) at /mcp.
// Gives AI agents full read/write access to people and their files.
import { AuthUser, Env, HttpError, corsHeaders } from "./env";
import * as data from "./data";
import { extractFile } from "./extract";

const SERVER_INFO = { name: "healthmanager", title: "healthmanager", version: "2.0.0" };
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_MAX_CHARS = 60_000;

const INSTRUCTIONS = `healthmanager stores medical files (lab results, scans, prescriptions, insurance papers, notes) for a small group of people.
Data model: people (id, name, notes) each have files (id, filename, content_type, size, notes, record_date, created_at).
record_date is the date of the test or document itself (YYYY-MM-DD); created_at is only when it was uploaded. Always set record_date when you upload or identify a file's date; list_files with undated: true finds files still missing one. Files live in storage; notes are free text you can read and write.
Start with get_overview. Use list_files to find files (filter by person, type or a search query), read_file to read one (PDFs, spreadsheets, Word docs and text come back as text; images come back as images), and update_file / update_person to keep notes.
Anywhere a person_id is asked for you may pass the person's exact name instead.
To add a file: upload_file with text, content_base64 or source_url; or, for a file on your machine, create_upload_link and PUT the bytes to it with curl.
These are private medical records: don't send their content anywhere the user hasn't asked for.`;

type Json = Record<string, unknown>;

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  annotations: Json;
  handler: (args: Json, ctx: { env: Env; user: AuthUser; origin: string }) => Promise<ToolResult>;
}

interface ToolResult {
  content: Json[];
  isError?: boolean;
}

const str = (description: string, extra: Json = {}) => ({ type: "string", description, ...extra });
const int = (description: string, extra: Json = {}) => ({ type: "integer", description, ...extra });
const obj = (properties: Json, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

const PERSON_ID = str("The person's ID, or their exact name (case-insensitive).");
const RECORD_DATE = str(
  "Date of the test/record itself as YYYY-MM-DD (e.g. the exam, collection or report date shown in the document), NOT the upload date. Use an empty string to clear it."
);
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const EDIT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const DESTROY = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function publicFile(f: data.FileMeta, origin: string) {
  const { r2_key: _r2, ...rest } = f;
  return { ...rest, view_url: `${origin}/?file=${f.id}` };
}

function argStr(args: Json, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  return String(v);
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const TOOLS: Tool[] = [
  {
    name: "get_overview",
    title: "Overview",
    description:
      "Summary of everything stored: each person with their file count, storage used and last upload, totals, file types, and the 10 most recent files. Call this first.",
    inputSchema: obj({}),
    annotations: READ,
    handler: async (_a, { env }) => ok(await data.getOverview(env)),
  },
  {
    name: "list_people",
    title: "List people",
    description: "List every person, with their notes, file count and total file size.",
    inputSchema: obj({}),
    annotations: READ,
    handler: async (_a, { env }) => ok({ people: await data.listPeople(env) }),
  },
  {
    name: "get_person",
    title: "Get person",
    description: "Get one person, their notes, and the list of their files (newest first).",
    inputSchema: obj({ person_id: PERSON_ID }, ["person_id"]),
    annotations: READ,
    handler: async (a, { env, origin }) => {
      const person = await data.resolvePerson(argStr(a, "person_id")!, env);
      const { files, total } = await data.listFiles({ person_id: person.id, limit: 1000 }, env);
      return ok({ person, file_count: total, files: files.map((f) => publicFile(f, origin)) });
    },
  },
  {
    name: "create_person",
    title: "Create person",
    description: "Add a new person to keep medical files for.",
    inputSchema: obj({ name: str("Their name"), notes: str("Optional free-text notes (e.g. date of birth, conditions, allergies, doctors).") }, ["name"]),
    annotations: WRITE,
    handler: async (a, { env }) => ok({ person: await data.createPerson({ name: argStr(a, "name"), notes: argStr(a, "notes") }, env) }),
  },
  {
    name: "update_person",
    title: "Update person",
    description: "Rename a person and/or replace their notes. Fields left out stay as they are. To add to notes, read them first and send the full new text.",
    inputSchema: obj({ person_id: PERSON_ID, name: str("New name"), notes: str("New notes (replaces the old notes)") }, ["person_id"]),
    annotations: EDIT,
    handler: async (a, { env }) => {
      const person = await data.resolvePerson(argStr(a, "person_id")!, env);
      return ok({ person: await data.updatePerson(person.id, { name: argStr(a, "name"), notes: argStr(a, "notes") }, env) });
    },
  },
  {
    name: "delete_person",
    title: "Delete person",
    description: "Permanently delete a person AND all of their files. Cannot be undone. Only do this when the user explicitly asked for it.",
    inputSchema: obj(
      { person_id: PERSON_ID, confirm: { type: "boolean", description: "Must be true; confirms the user asked for this deletion." } },
      ["person_id", "confirm"]
    ),
    annotations: DESTROY,
    handler: async (a, { env }) => {
      if (a.confirm !== true) throw new HttpError(400, "Set confirm: true to delete this person and all their files.");
      const person = await data.resolvePerson(argStr(a, "person_id")!, env);
      const res = await data.deletePerson(person.id, env);
      return ok({ deleted: true, person: { id: person.id, name: person.name }, ...res });
    },
  },
  {
    name: "list_files",
    title: "List / search files",
    description:
      "List or search files, by record date (newest first) by default. Filter by person, type, record-date range, missing record date, or a query matched against filename, file notes and person name. Paginate with limit/offset.",
    inputSchema: obj({
      person_id: PERSON_ID,
      query: str("Text to search for in filenames, notes and person names"),
      type: str("Only files of this kind", { enum: data.FILE_TYPES }),
      date_from: str("Only files with record_date on or after this date (YYYY-MM-DD)"),
      date_to: str("Only files with record_date on or before this date (YYYY-MM-DD)"),
      undated: { type: "boolean", description: "Only files that have no record_date yet" },
      sort: str(
        "Order. date (default): by record date, newest first (undated files use their upload day); date_oldest; newest/oldest: by upload time; name; size",
        { enum: [...data.FILE_SORTS] }
      ),
      limit: int("Max files to return (1-1000, default 100)"),
      offset: int("Skip this many files (for paging)"),
    }),
    annotations: READ,
    handler: async (a, { env, origin }) => {
      const personArg = argStr(a, "person_id");
      const person = personArg ? await data.resolvePerson(personArg, env) : undefined;
      const res = await data.listFiles(
        {
          person_id: person?.id,
          query: argStr(a, "query"),
          type: argStr(a, "type"),
          sort: argStr(a, "sort") as data.ListFilesOptions["sort"],
          date_from: argStr(a, "date_from"),
          date_to: argStr(a, "date_to"),
          undated: a.undated === true,
          limit: a.limit as number,
          offset: a.offset as number,
        },
        env
      );
      return ok({ total: res.total, returned: res.files.length, files: res.files.map((f) => publicFile(f, origin)) });
    },
  },
  {
    name: "get_file",
    title: "Get file details",
    description: "Get one file's details (name, person, type, size, notes, record date, upload date) without its content.",
    inputSchema: obj({ file_id: str("The file's ID") }, ["file_id"]),
    annotations: READ,
    handler: async (a, { env, origin }) => ok({ file: publicFile(await data.getFile(argStr(a, "file_id")!, env), origin) }),
  },
  {
    name: "read_file",
    title: "Read file content",
    description:
      "Read a file's content. PDFs (text layer, by page), spreadsheets (xlsx/xls/ods/csv as CSV per sheet), Word .docx, and text/JSON/markdown come back as text; png/jpeg/gif/webp images (and other images when they can be converted) come back as an image you can look at. Long text is paged: pass offset to continue where the last call stopped.",
    inputSchema: obj(
      {
        file_id: str("The file's ID"),
        pages: str('PDF only: pages to read, e.g. "1-3,7". Default: all.'),
        sheet: str("Spreadsheets only: the one sheet to read. Default: all sheets."),
        offset: int("Character offset to start from, for long text (default 0)"),
        max_chars: int(`Max characters of text to return (default ${DEFAULT_MAX_CHARS}, max 200000)`),
      },
      ["file_id"]
    ),
    annotations: READ,
    handler: async (a, { env, origin }) => {
      const file = await data.getFile(argStr(a, "file_id")!, env);
      const obj = await data.getFileObject(file, env);
      const ex = await extractFile(file, obj, env, { pages: argStr(a, "pages"), sheet: argStr(a, "sheet") });
      const meta = publicFile(file, origin);
      if (ex.kind === "unsupported") {
        return { content: [{ type: "text", text: JSON.stringify({ file: meta, readable: false, reason: ex.reason }, null, 2) }], isError: false };
      }
      if (ex.kind === "image") {
        return {
          content: [
            { type: "text", text: JSON.stringify({ file: meta, ...(ex.info || {}) }, null, 2) },
            { type: "image", data: ex.data, mimeType: ex.mimeType },
          ],
        };
      }
      const offset = Math.max(Number(a.offset) || 0, 0);
      const max = Math.min(Math.max(Number(a.max_chars) || DEFAULT_MAX_CHARS, 1), 200_000);
      const slice = ex.text.slice(offset, offset + max);
      const end = offset + slice.length;
      const header = {
        file: meta,
        format: ex.format,
        ...(ex.info || {}),
        total_chars: ex.text.length,
        range: [offset, end],
        ...(end < ex.text.length ? { more: `Text continues: call read_file again with offset=${end}.` } : {}),
      };
      return { content: [{ type: "text", text: JSON.stringify(header, null, 2) }, { type: "text", text: slice }] };
    },
  },
  {
    name: "upload_file",
    title: "Upload file",
    description:
      "Add a new file for a person. Give exactly one of: text (for text, markdown, CSV, JSON…), content_base64 (binary bytes, best under ~10 MB), or source_url (an http(s) URL the server downloads). For a file on your local disk prefer create_upload_link.",
    inputSchema: obj(
      {
        person_id: PERSON_ID,
        filename: str("File name including extension, e.g. blood-panel-2026-03.pdf"),
        text: str("The file's content as text"),
        content_base64: str("The file's bytes, base64-encoded"),
        source_url: str("Public http(s) URL to download the file from"),
        content_type: str("MIME type. Default: guessed from the filename."),
        notes: str("Optional notes about the file (what it is, dates, findings)"),
        record_date: RECORD_DATE,
      },
      ["person_id", "filename"]
    ),
    annotations: WRITE,
    handler: async (a, { env, origin }) => {
      const person = await data.resolvePerson(argStr(a, "person_id")!, env);
      const sources = ["text", "content_base64", "source_url"].filter((k) => a[k] !== undefined && a[k] !== null);
      if (sources.length !== 1) throw new HttpError(400, "Give exactly one of text, content_base64 or source_url.");
      let body: string | Uint8Array | ReadableStream;
      let contentType = argStr(a, "content_type");
      if (sources[0] === "text") body = argStr(a, "text")!;
      else if (sources[0] === "content_base64") body = base64ToBytes(argStr(a, "content_base64")!);
      else {
        const url = new URL(argStr(a, "source_url")!);
        if (!/^https?:$/.test(url.protocol)) throw new HttpError(400, "source_url must be http(s)");
        const res = await fetch(url.toString(), { redirect: "follow" });
        if (!res.ok || !res.body) throw new HttpError(400, `Download failed: HTTP ${res.status}`);
        contentType = contentType || res.headers.get("content-type") || undefined;
        body = new Uint8Array(await res.arrayBuffer());
      }
      const file = await data.putFile(
        {
          person_id: person.id,
          filename: argStr(a, "filename")!,
          content_type: contentType,
          body,
          notes: argStr(a, "notes"),
          record_date: argStr(a, "record_date"),
        },
        env
      );
      return ok({ file: publicFile(file, origin) });
    },
  },
  {
    name: "create_upload_link",
    title: "Create upload link",
    description:
      "Create a one-time URL that accepts a file's bytes with HTTP PUT (no other auth needed), for uploading a file from the agent's machine: curl -T <local file> \"<upload_url>\". The link expires after expires_minutes (default 30) or after one use.",
    inputSchema: obj(
      {
        person_id: PERSON_ID,
        filename: str("File name to store, including extension"),
        content_type: str("MIME type. Default: guessed from the filename."),
        notes: str("Optional notes to attach to the file"),
        record_date: RECORD_DATE,
        expires_minutes: int("Minutes until the link expires (1-1440, default 30)"),
      },
      ["person_id", "filename"]
    ),
    annotations: WRITE,
    handler: async (a, { env, user, origin }) => {
      const person = await data.resolvePerson(argStr(a, "person_id")!, env);
      const filename = argStr(a, "filename")!;
      const link = await data.createLink(
        {
          kind: "upload",
          file_id: null,
          person_id: person.id,
          filename,
          content_type: argStr(a, "content_type") || null,
          notes: argStr(a, "notes") || null,
          record_date: data.normalizeRecordDate(argStr(a, "record_date")),
          created_by: user.user_id,
          minutes: Math.min(Number(a.expires_minutes) || 30, 1440),
        },
        env
      );
      const url = `${origin}/api/upload/${link.token}`;
      return ok({
        upload_url: url,
        method: "PUT",
        expires_at: link.expires_at,
        person: { id: person.id, name: person.name },
        filename,
        example: `curl -fsS -T ${JSON.stringify("/path/to/" + filename)} ${JSON.stringify(url)}`,
      });
    },
  },
  {
    name: "get_download_link",
    title: "Get download link",
    description:
      "Create a time-limited URL that downloads a file's original bytes without auth (e.g. to fetch a scanned PDF or a large image with curl). Anyone with the link can download until it expires, so keep it private.",
    inputSchema: obj(
      { file_id: str("The file's ID"), expires_minutes: int("Minutes until the link expires (1-1440, default 15)") },
      ["file_id"]
    ),
    annotations: WRITE,
    handler: async (a, { env, user, origin }) => {
      const file = await data.getFile(argStr(a, "file_id")!, env);
      const link = await data.createLink(
        {
          kind: "download",
          file_id: file.id,
          person_id: null,
          filename: null,
          content_type: null,
          notes: null,
          record_date: null,
          created_by: user.user_id,
          minutes: Math.min(Number(a.expires_minutes) || 15, 1440),
        },
        env
      );
      return ok({ download_url: `${origin}/api/dl/${link.token}`, expires_at: link.expires_at, filename: file.filename, size: file.size });
    },
  },
  {
    name: "update_file",
    title: "Update file",
    description:
      "Rename a file, set its record date, replace its notes, change its content type, or move it to another person. Fields left out stay as they are. To add to notes, read them first and send the full new text.",
    inputSchema: obj(
      {
        file_id: str("The file's ID"),
        filename: str("New file name"),
        notes: str("New notes (replaces the old notes)"),
        person_id: str("Move the file to this person (ID or exact name)"),
        content_type: str("New MIME type"),
        record_date: RECORD_DATE,
      },
      ["file_id"]
    ),
    annotations: EDIT,
    handler: async (a, { env, origin }) => {
      const personArg = argStr(a, "person_id");
      const person = personArg ? await data.resolvePerson(personArg, env) : undefined;
      const file = await data.updateFile(
        argStr(a, "file_id")!,
        {
          filename: argStr(a, "filename"),
          notes: argStr(a, "notes"),
          person_id: person?.id,
          content_type: argStr(a, "content_type"),
          record_date: argStr(a, "record_date"),
        },
        env
      );
      return ok({ file: publicFile(file, origin) });
    },
  },
  {
    name: "delete_file",
    title: "Delete file",
    description: "Permanently delete a file. Cannot be undone. Only do this when the user explicitly asked for it.",
    inputSchema: obj({ file_id: str("The file's ID") }, ["file_id"]),
    annotations: DESTROY,
    handler: async (a, { env }) => {
      const file = await data.getFile(argStr(a, "file_id")!, env);
      await data.deleteFile(file.id, env);
      return ok({ deleted: true, file: { id: file.id, filename: file.filename, person_name: file.person_name } });
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

// ── JSON-RPC plumbing ──

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Json;
}

function rpcResult(id: RpcRequest["id"], result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id: RpcRequest["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function handleRpc(msg: RpcRequest, ctx: { env: Env; user: AuthUser; origin: string }) {
  const { id, method, params = {} } = msg;
  switch (method) {
    case "initialize": {
      const requested = String(params.protocolVersion || "");
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })),
      });
    case "tools/call": {
      const tool = TOOL_MAP.get(String(params.name));
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
      try {
        const result = await tool.handler((params.arguments as Json) || {}, ctx);
        return rpcResult(id, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return rpcResult(id, { content: [{ type: "text", text: `Error: ${message}` }], isError: true });
      }
    }
    case "resources/list":
      return rpcResult(id, { resources: [] });
    case "resources/templates/list":
      return rpcResult(id, { resourceTemplates: [] });
    case "prompts/list":
      return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export async function handleMcp(request: Request, env: Env, user: AuthUser | null): Promise<Response> {
  const headers = { ...corsHeaders(), "Content-Type": "application/json" };
  if (request.method === "GET") {
    // No server-initiated stream in this stateless server.
    return new Response(JSON.stringify(rpcError(null, -32000, "Use POST for MCP requests.")), { status: 405, headers: { ...headers, Allow: "POST" } });
  }
  if (request.method === "DELETE") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...corsHeaders(), Allow: "POST" } });

  if (!user) {
    return new Response(
      JSON.stringify(rpcError(null, -32001, "Unauthorized: send an API key as 'Authorization: Bearer hm_…' (create one in the app under 'agents').")),
      { status: 401, headers: { ...headers, "WWW-Authenticate": 'Bearer realm="healthmanager"' } }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify(rpcError(null, -32700, "Parse error")), { status: 400, headers });
  }

  const origin = new URL(request.url).origin;
  const ctx = { env, user, origin };
  const messages = (Array.isArray(body) ? body : [body]) as RpcRequest[];
  const responses = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
      responses.push(rpcError(null, -32600, "Invalid request"));
      continue;
    }
    if (msg.id === undefined || msg.id === null) continue; // notification
    responses.push(await handleRpc(msg, ctx));
  }

  if (!responses.length) return new Response(null, { status: 202, headers: corsHeaders() });
  return new Response(JSON.stringify(Array.isArray(body) ? responses : responses[0]), { status: 200, headers });
}
