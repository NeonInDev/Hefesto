import { readFile } from "node:fs/promises";

const SERVER_URL = (process.env.HEFESTO_SERVER_URL ?? "http://127.0.0.1:4100").replace(/\/+$/, "");
const INSTANCE_ID = process.env.HEFESTO_INSTANCE_ID?.trim() ?? "";
const BRAIN_FILE = process.env.HEFESTO_BRAIN_FILE?.trim() ?? "";

export type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

export function ok(value: unknown): ToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }] };
}

export function fail(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: "text", text: message }] };
}

export async function run(action: () => Promise<unknown> | unknown): Promise<ToolResult> {
  try {
    return ok(await action());
  } catch (error) {
    return fail(error);
  }
}

export function currentInstance(id?: string): string {
  const resolved = id?.trim() || INSTANCE_ID;
  if (!resolved) throw new Error("nenhuma instância informada e HEFESTO_INSTANCE_ID está vazio");
  return resolved;
}

interface ApiOptions {
  method?: string;
  body?: unknown;
  timeout?: number;
}

export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const { method = "GET", body, timeout = 60_000 } = options;
  const response = await fetch(`${SERVER_URL}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Hefesto ${response.status} em ${method} ${path}: ${text.slice(0, 600)}`);
  }
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

export interface BrainGrant {
  owner: boolean;
  until?: number;
  sessionId?: string;
}

/**
 * The Hefesto server writes this grant right before running a prompt. The web
 * UI is always owner; Discord is owner only for the configured IDs.
 */
export async function brainGrant(): Promise<BrainGrant> {
  if (!BRAIN_FILE) return { owner: false };
  try {
    const parsed = JSON.parse(await readFile(BRAIN_FILE, "utf8")) as BrainGrant;
    if (!parsed || parsed.owner !== true) return { owner: false };
    if (typeof parsed.until === "number" && Date.now() > parsed.until) return { owner: false };
    return parsed;
  } catch {
    return { owner: false };
  }
}

export async function requireOwner(tool: string): Promise<void> {
  const grant = await brainGrant();
  if (grant.owner) return;
  throw new Error(
    `${tool} faz parte do cérebro 3 (controle do PC) e exige o owner: ` +
      "IDs 1454628188717191209 ou 1442928336329379925 no Discord, ou o site do Hefesto.",
  );
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}\n… (${value.length - limit} caracteres cortados)` : value;
}
