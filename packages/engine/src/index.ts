export interface ModelRef {
  providerID: string;
  modelID: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  env?: string[];
  source?: string;
  key?: string;
  options?: Record<string, unknown>;
  models?: Record<string, ModelInfo>;
}

export interface ModelInfo {
  id: string;
  providerID: string;
  name?: string;
  [k: string]: unknown;
}

export interface Session {
  id: string;
  title?: string;
  agent?: string;
  model?: { id?: string; providerID?: string; variant?: string };
  cost?: number;
  tokens?: Record<string, unknown>;
  time?: { created?: number; updated?: number };
  [k: string]: unknown;
}

export interface TextPart {
  type: "text";
  text: string;
  id?: string;
  sessionID?: string;
  messageID?: string;
}

export interface ToolPart {
  type: "tool";
  tool: string;
  callID?: string;
  messageID?: string;
  sessionID?: string;
  state?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface ReasoningPart {
  type: "reasoning";
  text?: string;
  messageID?: string;
  [k: string]: unknown;
}

export type Part = TextPart | ToolPart | ReasoningPart | { type: string; [k: string]: unknown };
export type PartInput = { type: "text"; text: string } | { type: string; [k: string]: unknown };

export interface PromptInput {
  parts: PartInput[];
  system?: string;
  model?: ModelRef;
  agent?: string;
  tools?: Record<string, boolean>;
  noReply?: boolean;
}

export interface OpenCodeEvent {
  id: string;
  type: string;
  properties?: Record<string, any>;
  data?: Record<string, any>;
  [k: string]: unknown;
}

export interface McpLocalConfig {
  type: "local";
  command: string[];
  cwd?: string;
  environment?: Record<string, string>;
  enabled?: boolean;
  timeout?: number;
}

export interface McpRemoteConfig {
  type: "remote";
  url: string;
  enabled?: boolean;
  headers?: Record<string, string>;
  timeout?: number;
}

export type McpConfig = McpLocalConfig | McpRemoteConfig;

export type McpStatus =
  | { status: "connected" }
  | { status: "pending" }
  | { status: "disabled" }
  | { status: "failed"; error: string }
  | { status: "needs_auth" }
  | { status: "needs_client_registration"; error: string };

/** Wire protocol used by the running `opencode serve` process. */
export type OpenCodeMode = "v1" | "v2";

const SYSTEM_OPEN = "[hefesto:system]";
const SYSTEM_CLOSE = "[/hefesto:system]";
const SYSTEM_PREFIX = new RegExp(`^\\[hefesto:system\\][\\s\\S]*?\\[/hefesto:system\\]\\r?\\n\\r?\\n`);

export class OpenCodeClient {
  baseUrl: string;
  mode: OpenCodeMode = "v1";
  private password?: string;
  /** Last model selected per session, to avoid a redundant round-trip on every prompt. */
  private readonly sessionModels = new Map<string, string>();

  constructor(baseUrl: string, opts?: { password?: string; mode?: OpenCodeMode }) {
    this.baseUrl = baseUrl;
    if (opts?.password) this.password = opts.password;
    if (opts?.mode) this.mode = opts.mode;
  }

  /** v2 servers require HTTP Basic auth as `opencode:<password>`. */
  setPassword(password: string | undefined): void {
    this.password = password || undefined;
  }

  /** The captured server password, so a second client can reuse it. */
  get serverPassword(): string | undefined {
    return this.password;
  }

  get hasPassword(): boolean {
    return Boolean(this.password);
  }

  /** HTTP Basic credentials required by the v2 surface, when a password exists. */
  get authorizationHeader(): string | undefined {
    if (!this.password) return undefined;
    return `Basic ${Buffer.from(`opencode:${this.password}`).toString("base64")}`;
  }

  private headers(body?: unknown, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const authorization = this.authorizationHeader;
    if (authorization) headers.Authorization = authorization;
    return headers;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 600_000,
  ): Promise<T> {
    const res = await fetch(this.baseUrl + path, {
      method,
      headers: this.headers(body),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // A per-request timeout avoids undici's global pool wedging after a burst
      // of ECONNREFUSED while `opencode serve` is still booting.
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) throw new Error(`OpenCode ${res.status} ${method} ${path}: ${text.slice(0, 400)}`);
    return data as T;
  }

  /**
   * Detects whether the server speaks the v1 or v2 API and returns its version.
   * v2 exposes `/api/info` behind basic auth; v1 exposes `/global/health`.
   */
  async detect(): Promise<{ mode: OpenCodeMode; version: string }> {
    if (this.password) {
      try {
        const info = await this.request<Record<string, unknown>>("GET", "/api/info", undefined, 3_000);
        if (info && typeof info === "object" && typeof info.version === "string") {
          this.mode = "v2";
          return { mode: "v2", version: info.version };
        }
      } catch {
        /* not v2 (or not ready yet) */
      }
    }

    try {
      const health = await this.request<Record<string, unknown>>("GET", "/global/health", undefined, 3_000);
      if (health && typeof health === "object" && ("version" in health || "healthy" in health)) {
        this.mode = "v1";
        return { mode: "v1", version: String(health.version ?? "") };
      }
    } catch {
      /* neither API answered yet */
    }

    throw new Error("opencode API não reconhecida");
  }

  async health(): Promise<{ healthy: boolean; version: string }> {
    if (this.mode === "v2") {
      const info = await this.request<Record<string, unknown>>("GET", "/api/info", undefined, 5_000);
      return { healthy: true, version: String(info.version ?? "") };
    }
    return this.request("GET", "/global/health", undefined, 5_000);
  }

  async listProviders(): Promise<{ providers: ProviderInfo[] }> {
    if (this.mode === "v2") return { providers: await this.v2Providers() };
    const data = await this.request<unknown>("GET", "/config/providers");
    return { providers: normalizeProviders(data) };
  }

  /** The model opencode itself considers the default, when it exposes one. */
  async defaultModel(): Promise<ModelRef | undefined> {
    if (this.mode !== "v2") return undefined;
    try {
      const data = v2Data(await this.request<unknown>("GET", "/api/model/default", undefined, 10_000)) as
        | Record<string, unknown>
        | undefined;
      const providerID = String(data?.providerID ?? "");
      const modelID = String(data?.modelID ?? data?.id ?? "");
      if (providerID && modelID) return { providerID, modelID };
    } catch {
      /* older v2 builds may not expose it */
    }
    return undefined;
  }

  /**
   * Providers that can be connected. v1 derives this from the bundled models
   * catalog; v2 exposes the integration directory separately from the
   * providers that are already active.
   */
  async listIntegrations(): Promise<Array<{ id: string; name: string }>> {
    if (this.mode !== "v2") return [];
    const data = v2List(await this.request<unknown>("GET", "/api/integration", undefined, 30_000));
    return data
      .filter((item) => item && typeof item === "object" && typeof item.id === "string")
      .map((item) => ({ id: String(item.id), name: String(item.name ?? item.id) }));
  }

  async listAgents(): Promise<unknown[]> {
    const data = await this.request<unknown>("GET", this.mode === "v2" ? "/api/agent" : "/agent");
    return Array.isArray(data) ? data : v2List(data);
  }

  async listSessions(): Promise<Session[]> {
    const data = await this.request<unknown>("GET", this.mode === "v2" ? "/api/session" : "/session");
    return (Array.isArray(data) ? data : v2List(data)) as Session[];
  }

  async createSession(opts?: { title?: string }): Promise<Session> {
    if (this.mode === "v2") {
      const data = v2Data(await this.request<unknown>("POST", "/api/session", opts ?? {}));
      return data as Session;
    }
    return this.request("POST", "/session", opts ?? {});
  }

  /** Selects the session model. No-op on v1, where the model travels in the prompt. */
  async switchModel(sessionId: string, model: ModelRef): Promise<void> {
    if (this.mode !== "v2") return;
    const key = `${model.providerID}/${model.modelID}`;
    if (this.sessionModels.get(sessionId) === key) return;
    await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/model`,
      { model: { id: model.modelID, providerID: model.providerID } },
      30_000,
    );
    this.sessionModels.set(sessionId, key);
  }

  async sendPrompt(sessionId: string, input: PromptInput): Promise<{ info: unknown; parts: Part[] }> {
    if (this.mode !== "v2") {
      return this.request("POST", `/session/${sessionId}/message`, input);
    }

    const known = await this.startPrompt(sessionId, input);
    return this.waitForTurn(sessionId, known);
  }

  /**
   * Queues a v2 prompt and returns the message ids that existed before it, so
   * `waitForTurn` can tell the new reply apart. The model may start calling
   * tools as soon as this resolves, so callers must write any tool grant first.
   */
  async startPrompt(sessionId: string, input: PromptInput): Promise<Set<string>> {
    if (this.mode !== "v2") {
      await this.request("POST", `/session/${sessionId}/prompt_async`, input);
      return new Set();
    }
    if (input.model) await this.switchModel(sessionId, input.model);
    const known = await this.messageIds(sessionId);
    await this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      text: promptText(input),
    });
    return known;
  }

  /** Waits for the turn started by `startPrompt` to finish (v2 only). */
  async waitForTurn(
    sessionId: string,
    known: Set<string>,
  ): Promise<{ info: unknown; parts: Part[] }> {
    if (this.mode !== "v2") return { info: undefined, parts: [] };
    return this.waitForReply(sessionId, known);
  }

  async sendPromptAsync(sessionId: string, input: PromptInput): Promise<void> {
    if (this.mode !== "v2") {
      return this.request("POST", `/session/${sessionId}/prompt_async`, input);
    }
    await this.startPrompt(sessionId, input);
  }

  async listMessages(sessionId: string): Promise<Array<{ info: any; parts: Part[] }>> {
    if (this.mode !== "v2") return this.request("GET", `/session/${sessionId}/message`);

    const raw = v2List(
      await this.request<unknown>(
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=200`,
      ),
    );
    return raw
      .filter((message) => message?.type === "user" || message?.type === "assistant")
      .map((message) => this.v2Message(message))
      .reverse();
  }

  async abortSession(sessionId: string): Promise<boolean> {
    if (this.mode === "v2") {
      await this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`, undefined, 15_000);
      return true;
    }
    return this.request("POST", `/session/${sessionId}/abort`, undefined, 15_000);
  }

  async sessionStatuses(): Promise<Record<string, { type: "idle" | "busy" | "retry"; [k: string]: unknown }>> {
    if (this.mode !== "v2") return this.request("GET", "/session/status", undefined, 15_000);

    const data = v2Data(await this.request<unknown>("GET", "/api/session/active", undefined, 15_000));
    const statuses: Record<string, { type: "idle" | "busy" | "retry"; [k: string]: unknown }> = {};
    if (data && typeof data === "object") {
      for (const sessionId of Object.keys(data as Record<string, unknown>)) {
        statuses[sessionId] = { type: "busy" };
      }
    }
    return statuses;
  }

  async setAuth(providerId: string, key: string): Promise<boolean> {
    if (this.mode === "v2") {
      await this.request(
        "POST",
        `/api/integration/${encodeURIComponent(providerId)}/connect/key`,
        { key },
        60_000,
      );
      return true;
    }
    return this.request("PUT", `/auth/${providerId}`, { type: "api", key });
  }

  async addMcp(name: string, config: McpConfig): Promise<Record<string, unknown>> {
    if (this.mode === "v2") {
      await this.request(
        "PUT",
        `/api/experimental/mcp/${encodeURIComponent(name)}`,
        { config: toV2McpConfig(config) },
        60_000,
      );
      return {};
    }
    return this.request("POST", "/mcp", { name, config });
  }

  async mcpStatus(): Promise<Record<string, McpStatus>> {
    if (this.mode !== "v2") return this.request("GET", "/mcp");

    const data = v2List(await this.request<unknown>("GET", "/api/mcp", undefined, 30_000));
    const statuses: Record<string, McpStatus> = {};
    for (const server of data) {
      const name = String(server?.name ?? "");
      if (!name) continue;
      statuses[name] = v2McpStatus(server?.status);
    }
    return statuses;
  }

  async mcpConnect(name: string): Promise<boolean> {
    if (this.mode === "v2") {
      await this.request("POST", `/api/experimental/mcp/${encodeURIComponent(name)}/connect`, undefined, 30_000);
      return true;
    }
    return this.request("POST", `/mcp/${encodeURIComponent(name)}/connect`, undefined, 15_000);
  }

  async mcpDisconnect(name: string): Promise<boolean> {
    if (this.mode === "v2") {
      await this.request("POST", `/api/experimental/mcp/${encodeURIComponent(name)}/disconnect`, undefined, 30_000);
      return true;
    }
    return this.request("POST", `/mcp/${encodeURIComponent(name)}/disconnect`, undefined, 15_000);
  }

  /**
   * Subscribe to the global SSE event stream. Returns a function that closes
   * the stream. Events are emitted as parsed objects: { id, type, properties }
   * on v1 and { id, type, data } on v2.
   */
  streamEvents(onEvent: (e: OpenCodeEvent) => void): () => void {
    const ac = new AbortController();
    (async () => {
      const res = await fetch(this.baseUrl + (this.mode === "v2" ? "/api/event" : "/event"), {
        headers: this.headers(undefined, { Accept: "text/event-stream" }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) throw new Error(`event stream failed: ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
          const sepLen = buf.slice(idx, idx + 4).startsWith("\r\n\r\n") ? 4 : 2;
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + sepLen);
          for (const line of block.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data) continue;
            try {
              onEvent(JSON.parse(data));
            } catch {
              /* ignore malformed */
            }
          }
        }
      }
    })().catch(() => {});
    return () => ac.abort();
  }

  // ---------------------------------------------------------------------------
  // v2 helpers
  // ---------------------------------------------------------------------------

  private async v2Providers(): Promise<ProviderInfo[]> {
    const [providerRes, modelRes] = await Promise.all([
      this.request<unknown>("GET", "/api/provider"),
      this.request<unknown>("GET", "/api/model"),
    ]);

    const modelsByProvider = new Map<string, Record<string, ModelInfo>>();
    for (const model of v2List(modelRes)) {
      if (!model || typeof model !== "object") continue;
      if (model.enabled === false) continue;
      const providerID = String(model.providerID ?? "");
      const modelID = String(model.modelID ?? model.id ?? "");
      if (!providerID || !modelID) continue;
      const bucket = modelsByProvider.get(providerID) ?? {};
      bucket[modelID] = normalizeModelInfo(model, providerID, modelID);
      modelsByProvider.set(providerID, bucket);
    }

    return v2List(providerRes)
      .filter((provider) => provider && typeof provider === "object")
      .map((provider) => {
        const id = String(provider.id ?? provider.canonical ?? "");
        const canonical = String(provider.canonical ?? id);
        const settings =
          provider.settings && typeof provider.settings === "object"
            ? (provider.settings as Record<string, unknown>)
            : undefined;
        const models = modelsByProvider.get(id) ?? modelsByProvider.get(canonical) ?? {};
        return {
          id,
          name: String(provider.name ?? id),
          env: [],
          source: provider.activation === "disabled" ? "config" : "api",
          ...(settings ? { options: settings } : {}),
          models,
        };
      })
      .filter((provider) => provider.id);
  }

  private v2Message(message: any): { info: any; parts: Part[] } {
    if (message?.type === "user") {
      return {
        info: { id: message.id, role: "user", time: message.time },
        parts: [
          {
            type: "text",
            text: stripSystemPrefix(String(message.text ?? "")),
            id: `${message.id}-text`,
            messageID: message.id,
          },
        ],
      };
    }
    return {
      info: {
        id: message?.id,
        role: "assistant",
        time: message?.time,
        model: message?.model,
        cost: message?.cost,
        tokens: message?.tokens,
        error: message?.error,
      },
      parts: contentToParts(message?.id, message?.content),
    };
  }

  /** Ids already present in the session, used to detect the reply to a new prompt. */
  private async messageIds(sessionId: string): Promise<Set<string>> {
    try {
      const raw = v2List(
        await this.request<unknown>(
          "GET",
          `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=100`,
          undefined,
          15_000,
        ),
      );
      return new Set(raw.map((message) => String(message?.id ?? "")));
    } catch {
      return new Set();
    }
  }

  private async waitForReply(
    sessionId: string,
    known: Set<string>,
  ): Promise<{ info: unknown; parts: Part[] }> {
    const deadline = Date.now() + 600_000;
    for (;;) {
      const raw = v2List(
        await this.request<unknown>(
          "GET",
          `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=100`,
        ),
      );
      const assistant = raw.find(
        (message) =>
          message?.type === "assistant" &&
          typeof message?.time?.completed === "number" &&
          !known.has(String(message.id)),
      );
      if (assistant) {
        if (assistant.error) throw new Error(structuredError(assistant.error));
        return this.v2Message(assistant);
      }
      const idle = raw.find(
        (message) =>
          message?.type === "idle" &&
          (message?.outcome === "failed" ||
            message?.outcome === "interrupted" ||
            message?.outcome === "succeeded") &&
          !known.has(String(message.id)),
      );
      if (idle?.outcome === "failed") throw new Error("a execução falhou no opencode");
      if (idle?.outcome === "interrupted") throw new Error("a execução foi interrompida");
      if (idle?.outcome === "succeeded") {
        const last = raw.find(
          (message) => message?.type === "assistant" && !known.has(String(message.id)),
        );
        if (last) return this.v2Message(last);
      }
      if (Date.now() > deadline) throw new Error("tempo esgotado aguardando a resposta do opencode");
      await sleep(250);
    }
  }
}

function promptText(input: PromptInput): string {
  const text = input.parts
    .map((part) =>
      part.type === "text" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .filter(Boolean)
    .join("\n\n");
  const system = input.system?.trim();
  return system ? `${SYSTEM_OPEN}\n${system}\n${SYSTEM_CLOSE}\n\n${text}` : text;
}

function stripSystemPrefix(text: string): string {
  return text.replace(SYSTEM_PREFIX, "");
}

function contentToParts(messageID: string | undefined, content: unknown): Part[] {
  if (!Array.isArray(content)) return [];
  const id = String(messageID ?? "message");
  const parts: Part[] = [];
  for (let index = 0; index < content.length; index++) {
    const item = content[index];
    if (!item || typeof item !== "object") continue;
    const kind = String((item as { type?: unknown }).type ?? "");
    if (kind === "text") {
      const text = String((item as { text?: unknown }).text ?? "");
      if (!text) continue;
      parts.push({ type: "text", text, id: `${id}-text-${index}`, messageID: id });
    } else if (kind === "reasoning") {
      const text = String((item as { text?: unknown }).text ?? "");
      if (!text) continue;
      parts.push({ type: "reasoning", text, id: `${id}-reasoning-${index}`, messageID: id });
    } else if (kind === "tool") {
      const state = (item as { state?: Record<string, unknown> }).state;
      parts.push({
        type: "tool",
        tool: String((item as { name?: unknown }).name ?? "tool"),
        callID: String((item as { id?: unknown }).id ?? `${id}-tool-${index}`),
        messageID: id,
        state: {
          ...(state ?? {}),
          title: toolTitle(state?.input),
          output: toolOutput(state),
        },
      });
    }
  }
  return parts;
}

function toolTitle(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  for (const key of ["description", "command", "filePath", "path", "pattern", "url", "query"]) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 160);
  }
  return undefined;
}

function toolOutput(state: Record<string, unknown> | undefined): string | undefined {
  if (!state) return undefined;
  const content = state.content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((item) =>
      item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
        ? (item as { text: string }).text
        : "",
    )
    .filter(Boolean)
    .join("\n");
  return text ? text.slice(0, 4_000) : undefined;
}

function normalizeModelInfo(raw: any, providerID: string, id: string): ModelInfo {
  const cost = Array.isArray(raw.cost) ? raw.cost[0] : raw.cost;
  return {
    ...raw,
    id,
    providerID,
    name: String(raw.name ?? id),
    ...(cost && typeof cost === "object" ? { cost } : {}),
  };
}

function v2Data(data: unknown): unknown {
  if (data && typeof data === "object" && "data" in data) {
    return (data as { data: unknown }).data;
  }
  return data;
}

function v2List(data: unknown): any[] {
  const value = v2Data(data);
  return Array.isArray(value) ? value : [];
}

function toV2McpConfig(config: McpConfig): Record<string, unknown> {
  const { enabled, timeout, ...rest } = config;
  return {
    ...rest,
    ...(enabled === false ? { disabled: true } : {}),
    ...(typeof timeout === "number" ? { timeout: { startup: timeout } } : {}),
  };
}

function v2McpStatus(status: unknown): McpStatus {
  const record = status && typeof status === "object" ? (status as Record<string, unknown>) : {};
  const kind = String(record.status ?? "disabled");
  if (kind === "connected") return { status: "connected" };
  if (kind === "failed") return { status: "failed", error: String(record.error ?? "falha na conexão") };
  if (kind === "needs_auth") return { status: "needs_auth" };
  if (kind === "pending") return { status: "pending" };
  if (kind === "needs_client_registration") {
    return { status: "needs_client_registration", error: String(record.error ?? "registro do cliente") };
  }
  return { status: "disabled" };
}

function structuredError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
  }
  return "erro desconhecido no opencode";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeProviders(data: unknown): ProviderInfo[] {
  if (Array.isArray(data)) return data.filter(isProviderInfo);
  if (!data || typeof data !== "object") return [];
  const record = data as Record<string, unknown>;
  for (const key of ["providers", "all", "list"]) {
    const value = record[key];
    if (Array.isArray(value)) return value.filter(isProviderInfo);
    if (value && typeof value === "object") return providerMap(value);
  }
  return providerMap(record);
}

function providerMap(value: object): ProviderInfo[] {
  return Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => isProviderInfo(entry))
    .map(([id, entry]) => ({ ...(entry as ProviderInfo), id: (entry as ProviderInfo).id ?? id }));
}

function isProviderInfo(value: unknown): value is ProviderInfo {
  if (!value || typeof value !== "object") return false;
  return "id" in value || "models" in value;
}
