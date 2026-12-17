#!/usr/bin/env node
// healthmanager MCP — stdio bridge to the remote MCP server at <HEALTHMANAGER_URL>/mcp.
//
// Most clients can connect to https://health.beenex.company/mcp directly (Streamable HTTP)
// with an "Authorization: Bearer hm_…" header. Use this bridge for clients that only speak
// stdio, or to upload files from local disk: it adds a `file_path` argument to upload_file.
//
// Auth: HEALTHMANAGER_API_KEY (preferred, create one in the app under "agents"),
// or HEALTHMANAGER_EMAIL + HEALTHMANAGER_PASSWORD.
// No dependencies; needs Node 18+.

import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline";

const BASE = (process.env.HEALTHMANAGER_URL || "https://health.beenex.company").replace(/\/+$/, "");
const API_KEY = process.env.HEALTHMANAGER_API_KEY;
const EMAIL = process.env.HEALTHMANAGER_EMAIL;
const PASSWORD = process.env.HEALTHMANAGER_PASSWORD;

let token = API_KEY || null;

function log(...args) {
  process.stderr.write(`[healthmanager-mcp] ${args.join(" ")}\n`);
}

async function login() {
  if (!EMAIL || !PASSWORD) {
    throw new Error("Set HEALTHMANAGER_API_KEY (or HEALTHMANAGER_EMAIL and HEALTHMANAGER_PASSWORD).");
  }
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) throw new Error(data.error || `login failed: HTTP ${res.status}`);
  token = data.token;
}

async function forward(message, retried = false) {
  if (!token) await login();
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(message),
  });
  if (res.status === 401 && !API_KEY && !retried) {
    token = null;
    return forward(message, true);
  }
  if (res.status === 202 || res.status === 204) return null;
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
}

// upload_file gains a local `file_path` argument, sent to the server as content_base64.
function patchToolsList(response) {
  const tools = response?.result?.tools;
  const upload = tools?.find((t) => t.name === "upload_file");
  if (upload) {
    upload.description += " Through this local bridge you can also pass file_path: an absolute path to a file on this machine.";
    upload.inputSchema.properties.file_path = { type: "string", description: "Absolute path of a local file to upload" };
    upload.inputSchema.required = ["person_id"];
  }
  return response;
}

async function patchUpload(message) {
  const args = message.params?.arguments;
  if (message.method !== "tools/call" || message.params?.name !== "upload_file" || !args?.file_path) return message;
  const abs = resolve(args.file_path);
  const bytes = await readFile(abs);
  const { file_path: _ignored, ...rest } = args;
  return {
    ...message,
    params: { ...message.params, arguments: { filename: basename(abs), ...rest, content_base64: bytes.toString("base64") } },
  };
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handle(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const id = message.id ?? null;
  try {
    const outgoing = await patchUpload(message);
    let response = await forward(outgoing);
    if (message.method === "tools/list") response = patchToolsList(response);
    if (response && message.id !== undefined) send(response);
  } catch (err) {
    if (message.id === undefined) return log(err.message);
    if (message.method === "tools/call") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true } });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: err.message } });
    }
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim()) handle(line);
});
log(`bridging stdio to ${BASE}/mcp`);
