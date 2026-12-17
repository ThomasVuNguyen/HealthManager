export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  IMAGES?: ImagesBinding;
  ASSETS: Fetcher;
}

export interface AuthUser {
  user_id: string;
  email: string;
  via: "session" | "api_key";
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version",
    "Access-Control-Expose-Headers": "Mcp-Session-Id",
  };
}

export function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(), ...extraHeaders },
  });
}

export function errorResponse(message: string, status = 400): Response {
  return json({ error: message }, status);
}
