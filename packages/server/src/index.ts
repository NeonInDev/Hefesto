import http from "node:http";
import { mkdir, readFile, stat } from "node:fs/promises";
import { extname, join, resolve, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Hefesto } from "../../core/src/index.ts";
import { EngineManager, isolatedEnv } from "../../core/src/engines.ts";
import type { ModelRef, ProviderInfo } from "../../engine/src/index.ts";
import { InstanceStore, parseInstanceInput, type InstanceInput } from "./instances.ts";
import { SettingsStore } from "./settings.ts";
import {
  catalogViews,
  connectorLaunches,
  connectorViews,
  ConnectorError,
  defaultConnectorEntries,
  parseConnectorInput,
  type InstanceConnector,
  parseDefaultConnectorIds,
  publicInstance,
  resolveConnectors,
} from "./connectors.ts";
import { printBanner } from "./banner.ts";
import { BrainGate, isOwnerId } from "./brain.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "../../..");
const WEB_DIST = resolve(__dirname, "../../web/dist");

try {
  process.loadEnvFile(resolve(ROOT, ".env"));
} catch {
  /* sem .env */
}

const DATA_DIR = process.env.HEFESTO_DATA_DIR ?? resolve(ROOT, "data");
const PORT = Number(process.env.PORT ?? 4100);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function main() {
  printBanner(`http://127.0.0.1:${PORT}`);

  const store = new InstanceStore(DATA_DIR);
  const settings = new SettingsStore(DATA_DIR);
  const initialSettings = await settings.get();
  const catalogDir = join(DATA_DIR, "catalog");
  await mkdir(catalogDir, { recursive: true });
  const catalog = await Hefesto.start({ env: isolatedEnv(catalogDir) });
  const engines = new EngineManager(join(DATA_DIR, "engines"), async (id) => {
    const instance = await store.get(id);
    const current = await settings.get();
    return connectorLaunches(instance?.connectors, ROOT, current.defaultConnectors, {
      HEFESTO_INSTANCE_ID: id,
      HEFESTO_SERVER_URL: `http://127.0.0.1:${PORT}`,
      HEFESTO_BRAIN_FILE: join(DATA_DIR, "engines", id, "brain.json"),
    });
  });
  const brains = new BrainGate(join(DATA_DIR, "engines"));
  const status = await catalog.status();
  console.log(
    `catálogo opencode ${status.version ?? "?"} na porta ${status.port} · conectores padrão ${initialSettings.defaultConnectors.length}`,
  );

  const server = http.createServer((req, res) => {
    handle(req, res, catalog, catalogDir, engines, store, settings, brains).catch((e: unknown) => {
      const err = e instanceof HttpError ? e : new HttpError(500, (e as Error)?.message ?? "erro interno");
      if (res.headersSent) {
        res.end();
        return;
      }
      json(res, { error: err.message }, err.status);
    });
  });

  server.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EADDRINUSE") console.error(`porta ${PORT} já está em uso (defina PORT)`);
    else console.error("erro no servidor:", e.message);
    process.exit(1);
  });

  server.listen(PORT, "127.0.0.1", () => console.log(`> abra http://127.0.0.1:${PORT}`));

  // Prewarm every instance so the first message does not pay the engine startup cost.
  void Promise.all(
    (await store.list()).map(async (instance) => {
      const bridge = instance.connectors?.some(
        (connector) =>
          connector.definitionId === "discord" &&
          connector.enabled &&
          Boolean(connector.config?.token),
      );
      try {
        await engines.get(instance.id);
        console.log(
          `[hefesto] instância pronta: ${instance.name}${bridge ? " (bridge Discord)" : ""}`,
        );
      } catch (e) {
        console.error(`[hefesto] falha ao iniciar ${instance.name}:`, (e as Error).message);
      }
    }),
  );

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    server.close();
    await Promise.all([engines.stopAll(), catalog.stop()]);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  catalog: Hefesto,
  catalogDir: string,
  engines: EngineManager,
  store: InstanceStore,
  settings: SettingsStore,
  brains: BrainGate,
): Promise<void> {
  const u = new URL(req.url ?? "/", "http://x");
  if (u.pathname === "/api" || u.pathname.startsWith("/api/")) {
    await handleApi(req, res, u, catalog, catalogDir, engines, store, settings, brains);
    return;
  }
  const proxied = u.pathname.match(/^\/oc\/i\/([^/]+)(\/.*)?$/);
  if (proxied) {
    const instanceId = decodeURIComponent(proxied[1] ?? "");
    if (!(await store.get(instanceId))) {
      json(res, { error: "instância não encontrada" }, 404);
      return;
    }
    const engine = await engines.get(instanceId);
    proxy(req, res, (proxied[2] || "/") + u.search, engine.port, engine.client.authorizationHeader);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    methodNotAllowed(res);
    return;
  }
  await serveStatic(u.pathname, res);
}

async function handleApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  u: URL,
  catalog: Hefesto,
  catalogDir: string,
  engines: EngineManager,
  store: InstanceStore,
  settings: SettingsStore,
  brains: BrainGate,
): Promise<void> {
  const seg = u.pathname.split("/").filter(Boolean);
  const method = req.method ?? "GET";

  if (seg[1] === "status" && seg.length === 2) {
    if (method !== "GET") return methodNotAllowed(res);
    json(res, await catalog.status());
    return;
  }

  if (seg[1] === "provider-catalog" && seg.length === 2) {
    if (method !== "GET") return methodNotAllowed(res);
    const providers = await catalogProviders(catalog, catalogDir);
    if (u.searchParams.get("meta") === "1") {
      json(res, { providers: providers.map(({ id, name }) => ({ id, name })) });
      return;
    }
    json(res, { providers });
    return;
  }

  if (seg[1] === "connectors" && seg.length === 3 && seg[2] === "catalog") {
    if (method !== "GET") return methodNotAllowed(res);
    json(res, { connectors: catalogViews() });
    return;
  }

  if (seg[1] === "settings" && seg.length === 4 && seg[2] === "connectors" && seg[3] === "defaults") {
    if (method === "GET") {
      json(res, { defaultConnectors: (await settings.get()).defaultConnectors });
      return;
    }
    if (method === "PUT") {
      const body = await readJson(req);
      if (!body || typeof body !== "object") throw new HttpError(400, "payload inválido");
      let ids: string[];
      try {
        ids = parseDefaultConnectorIds((body as Record<string, unknown>).defaultConnectors);
      } catch (e) {
        if (e instanceof ConnectorError) throw new HttpError(400, e.message);
        throw e;
      }
      json(res, { defaultConnectors: (await settings.setDefaultConnectors(ids)).defaultConnectors });
      return;
    }
    return methodNotAllowed(res);
  }

  if (seg[1] !== "instances") return notFound(res);

  if (seg.length === 2) {
    if (method === "GET") {
      json(res, { instances: (await store.list()).map(publicInstance) });
      return;
    }
    if (method === "POST") {
      const body = await readJson(req);
      const input = parseInstanceInput(body, false) as InstanceInput;
      if (input.connectors === undefined) {
        input.connectors = defaultConnectorEntries((await settings.get()).defaultConnectors);
      }
      const auth = parseAuth(body);
      let instance = await store.create(input);
      try {
        const engine = await engines.get(instance.id);
        if (auth) await engine.client.setAuth(auth.providerID, auth.key);
        const model = instance.model ?? (await pickModel(engine, auth?.providerID));
        if (model) instance = (await store.update(instance.id, { model })) ?? instance;
        const session = await engine.client.createSession({ title: instance.name });
        if (model) await engine.client.switchModel(session.id, model);
        instance = (await store.setSession(instance.id, session.id)) ?? instance;
      } catch (e) {
        await engines.stop(instance.id);
        await store.remove(instance.id);
        throw new HttpError(400, `não foi possível iniciar a instância: ${(e as Error).message}`);
      }
      json(res, { instance: publicInstance(instance) }, 201);
      return;
    }
    return methodNotAllowed(res);
  }

  if (seg.length < 3) return notFound(res);
  const id = decodeURIComponent(seg[2] ?? "");

  if (seg.length === 3) {
    if (method === "GET") {
      const instance = await store.get(id);
      if (!instance) return notFound(res);
      json(res, { instance: publicInstance(instance) });
      return;
    }
    if (method === "PATCH" || method === "PUT") {
      const patch = parseInstanceInput(await readJson(req), true);
      const before = await store.get(id);
      const instance = await store.update(id, patch);
      if (!instance) return notFound(res);
      if (
        patch.connectors !== undefined &&
        JSON.stringify(before?.connectors) !== JSON.stringify(instance.connectors)
      ) {
        await restartEngine(engines, id);
      }
      json(res, { instance: publicInstance(instance) });
      return;
    }
    if (method === "DELETE") {
      if (!(await store.remove(id))) return notFound(res);
      await engines.stop(id);
      res.writeHead(204);
      res.end();
      return;
    }
    return methodNotAllowed(res);
  }

  if (seg.length === 4 && seg[3] === "bridge") {
    if (method !== "POST") return methodNotAllowed(res);
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    const body = await readJson(req, 32_000);
    const text = typeof body.text === "string" ? body.text.trim().slice(0, 20_000) : "";
    if (!text) throw new HttpError(400, "mensagem vazia");
    const owner = isOwnerId(body.authorId);
    const engine = await engines.get(instance.id);

    const result = await brains.run(instance.id, owner, async () => {
      let sessionId = instance.sessionId;
      if (!sessionId) {
        const session = await engine.client.createSession({ title: instance.name });
        sessionId = session.id;
        await store.setSession(instance.id, sessionId);
      }
      const prompt = {
        parts: [{ type: "text" as const, text }],
        system: instance.systemPrompt,
        model: instance.model,
      };
      try {
        return await engine.client.sendPrompt(sessionId, prompt);
      } catch (e) {
        if (!/404|not found|sess[ãa]o/i.test((e as Error).message)) throw e;
        const session = await engine.client.createSession({ title: instance.name });
        await store.setSession(instance.id, session.id);
        return engine.client.sendPrompt(session.id, prompt);
      }
    });

    const reply = (result.parts ?? [])
      .map((part) =>
        part.type === "text" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n\n")
      .trim();
    json(res, { reply });
    return;
  }

  if (seg.length === 4 && seg[3] === "providers" && method === "GET") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    const engine = await engines.get(id);
    json(res, { providers: (await engine.availableProviders()).map(publicProvider) });
    return;
  }

  if (seg.length === 6 && seg[3] === "providers" && seg[5] === "auth" && method === "PUT") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    const providerID = decodeURIComponent(seg[4] ?? "");
    const body = await readJson(req, 64_000);
    const key = typeof body.key === "string" ? body.key.trim() : "";
    if (!key) throw new HttpError(400, "informe a chave da API");
    const engine = await engines.get(id);
    await engine.client.setAuth(providerID, key);
    const providers = (await engine.availableProviders()).map(publicProvider);
    let updated = instance;
    if (!instance.model) {
      const provider = providers.find((p) => p.id === providerID && p.models.length > 0);
      const model = provider?.models[0];
      if (model) updated = (await store.update(id, { model: { providerID, modelID: model.id } })) ?? instance;
    }
    json(res, { ok: true, providers, instance: updated ? publicInstance(updated) : undefined });
    return;
  }

  if (seg.length === 4 && seg[3] === "connectors") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    if (method === "GET") {
      const defaults = (await settings.get()).defaultConnectors;
      const engine = await engines.get(id);
      json(res, {
        connectors: await connectorViews(instance.connectors, defaults, engine.client),
      });
      return;
    }
    if (method === "POST") {
      const connector = readConnector(await readJson(req));
      const defaults = (await settings.get()).defaultConnectors;
      const current = resolveConnectors(instance.connectors, defaults);
      if (current.some((item) => item.alias.toLowerCase() === connector.alias.toLowerCase())) {
        throw new HttpError(400, `conector ${connector.alias} já existe`);
      }
      const updated = await store.update(id, { connectors: [...current, connector] });
      await restartEngine(engines, id);
      const payload = await connectorsPayload(id, store, settings, engines);
      json(res, { connectors: payload?.connectors ?? [], instance: updated ? publicInstance(updated) : undefined }, 201);
      return;
    }
    return methodNotAllowed(res);
  }

  if (seg.length === 5 && seg[3] === "connectors") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    const alias = decodeURIComponent(seg[4] ?? "");
    if (method === "PATCH") {
      const body = await readJson(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new HttpError(400, "payload inválido");
      }
      const defaults = (await settings.get()).defaultConnectors;
      const previous = resolveConnectors(instance.connectors, defaults).find(
        (item) => item.alias.toLowerCase() === alias.toLowerCase(),
      );
      const connector = readConnector({ ...(body as Record<string, unknown>), alias }, alias, previous);
      const current = resolveConnectors(instance.connectors, defaults).map((item) =>
        item.alias.toLowerCase() === alias.toLowerCase() ? connector : item,
      );
      const updated = await store.update(id, { connectors: current });
      await restartEngine(engines, id);
      const payload = await connectorsPayload(id, store, settings, engines);
      json(res, { connectors: payload?.connectors ?? [], instance: updated ? publicInstance(updated) : undefined });
      return;
    }
    if (method === "DELETE") {
      const defaults = (await settings.get()).defaultConnectors;
      const current = resolveConnectors(instance.connectors, defaults).filter(
        (item) => item.alias.toLowerCase() !== alias.toLowerCase(),
      );
      await store.update(id, { connectors: current });
      await restartEngine(engines, id);
      const payload = await connectorsPayload(id, store, settings, engines);
      json(res, { connectors: payload?.connectors ?? [] });
      return;
    }
    return methodNotAllowed(res);
  }

  if (
    seg.length === 6 &&
    seg[3] === "connectors" &&
    (seg[5] === "connect" || seg[5] === "disconnect") &&
    method === "POST"
  ) {
    if (!(await store.get(id))) return notFound(res);
    const alias = decodeURIComponent(seg[4] ?? "");
    const engine = await engines.get(id);
    const ok =
      seg[5] === "connect"
        ? await engine.client.mcpConnect(alias)
        : await engine.client.mcpDisconnect(alias);
    const payload = await connectorsPayload(id, store, settings, engines);
    json(res, { ok, connectors: payload?.connectors ?? [] });
    return;
  }

  if (seg.length === 4 && seg[3] === "session" && method === "POST") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    if (instance.sessionId) {
      json(res, { sessionId: instance.sessionId });
      return;
    }
    const engine = await engines.get(id);
    const session = await engine.client.createSession({ title: instance.name });
    if (instance.model) await engine.client.switchModel(session.id, instance.model);
    await store.setSession(id, session.id);
    json(res, { sessionId: session.id });
    return;
  }

  if (seg.length === 4 && seg[3] === "messages" && method === "GET") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    if (!instance.sessionId) {
      json(res, []);
      return;
    }
    const engine = await engines.get(id);
    try {
      json(res, await engine.client.listMessages(instance.sessionId));
    } catch (e) {
      if (/404/.test((e as Error).message)) throw new HttpError(404, "sessão não encontrada");
      throw e;
    }
    return;
  }

  if (seg.length === 4 && seg[3] === "session-status" && method === "GET") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    if (!instance.sessionId) {
      json(res, {});
      return;
    }
    const engine = await engines.get(id);
    json(res, await engine.client.sessionStatuses());
    return;
  }

  if (seg.length === 4 && seg[3] === "events" && method === "GET") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    const engine = await engines.get(id);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": conectado\n\n");
    const close = engine.client.streamEvents((event) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    const timer = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 20_000);
    const cleanup = () => {
      clearInterval(timer);
      close();
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
    return;
  }

  if (seg.length === 4 && seg[3] === "prompt" && method === "POST") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    const body = await readJson(req, 2_000_000);
    const text = typeof body.text === "string" ? body.text.trim().slice(0, 200_000) : "";
    if (!text) throw new HttpError(400, "mensagem vazia");
    const engine = await engines.get(id);
    const model = parseModel(body.model) ?? instance.model;
    const system = typeof body.system === "string" ? body.system : instance.systemPrompt;
    const prompt = {
      parts: [{ type: "text" as const, text }],
      ...(model ? { model } : {}),
      ...(system ? { system } : {}),
    };

    // The authenticated web UI is always owner. Discord goes through /bridge.
    // Hold the grant across the whole turn so tool calls see it.
    const release = await brains.acquire(id, true);
    try {
      let sessionId = instance.sessionId;
      if (!sessionId) {
        const session = await engine.client.createSession({ title: instance.name });
        sessionId = session.id;
        await store.setSession(id, sessionId);
      }

      let known: Set<string>;
      try {
        known = await engine.client.startPrompt(sessionId, prompt);
      } catch (e) {
        if (!/404|not found|sess[ãa]o/i.test((e as Error).message)) throw e;
        const session = await engine.client.createSession({ title: instance.name });
        sessionId = session.id;
        await store.setSession(id, sessionId);
        known = await engine.client.startPrompt(sessionId, prompt);
      }

      json(res, { ok: true, sessionId });
      void engine.client
        .waitForTurn(sessionId, known)
        .catch((e: unknown) => {
          console.error(`[hefesto] prompt de ${instance.name} falhou:`, (e as Error).message);
        })
        .finally(() => void release());
    } catch (e) {
      await release();
      throw e;
    }
    return;
  }

  if (seg.length === 4 && seg[3] === "reset" && method === "POST") {
    const instance = await store.setSession(id, undefined);
    if (!instance) return notFound(res);
    json(res, { ok: true });
    return;
  }

  if (seg.length === 4 && seg[3] === "abort" && method === "POST") {
    const instance = await store.get(id);
    if (!instance) return notFound(res);
    if (!instance.sessionId) {
      json(res, { ok: true, aborted: false });
      return;
    }
    try {
      const engine = await engines.get(id);
      const aborted = await engine.client.abortSession(instance.sessionId);
      json(res, { ok: true, aborted });
    } catch (e) {
      if (/404/.test((e as Error).message)) {
        await store.setSession(id, undefined);
        json(res, { ok: true, aborted: false, stale: true });
        return;
      }
      throw e;
    }
    return;
  }

  return notFound(res);
}

async function restartEngine(engines: EngineManager, id: string): Promise<Hefesto> {
  await engines.stop(id);
  return engines.get(id);
}

function readConnector(body: unknown, alias?: string, previous?: InstanceConnector) {
  try {
    return parseConnectorInput(body, alias, previous);
  } catch (e) {
    if (e instanceof ConnectorError) throw new HttpError(400, e.message);
    throw e;
  }
}

async function connectorsPayload(
  id: string,
  store: InstanceStore,
  settings: SettingsStore,
  engines: EngineManager,
) {
  const instance = await store.get(id);
  if (!instance) return undefined;
  const defaults = (await settings.get()).defaultConnectors;
  const engine = await engines.get(id);
  return { connectors: await connectorViews(instance.connectors, defaults, engine.client) };
}

const BUILTIN_FREE_PROVIDERS = new Set(["opencode", "opencode-go"]);

function modelIsFree(info: unknown, providerID: string): boolean {
  if (!BUILTIN_FREE_PROVIDERS.has(providerID)) return false;
  if (!info || typeof info !== "object") return false;
  const cost = (info as { cost?: { input?: number; output?: number } }).cost;
  return Boolean(cost && cost.input === 0 && cost.output === 0);
}

function publicProvider(p: ProviderInfo) {
  const env = p.env ?? [];
  const models = Object.entries(p.models ?? {}).map(([id, info]) => ({
    id,
    name: info.name ?? id,
    free: modelIsFree(info, p.id),
  }));
  const publicApi = p.options?.apiKey === "public";
  const credentialed = Boolean(p.key) || p.source === "api";
  return {
    id: p.id,
    name: p.name,
    source: p.source,
    env,
    public: publicApi,
    credentialed,
    configured: credentialed || publicApi,
    models,
  };
}

interface CatalogModel {
  id: string;
  name: string;
  free: boolean;
}

interface CatalogProvider {
  id: string;
  name: string;
  models: CatalogModel[];
}

let catalogCache: CatalogProvider[] | undefined;

async function catalogProviders(catalog: Hefesto, catalogDir: string): Promise<CatalogProvider[]> {
  if (catalogCache) return catalogCache;
  try {
    const raw = JSON.parse(
      await readFile(join(catalogDir, "cache", "opencode", "models.json"), "utf8"),
    ) as Record<string, { name?: string; models?: Record<string, { name?: string; cost?: unknown }> }>;
    catalogCache = Object.entries(raw)
      .map(([id, provider]) => ({
        id,
        name: provider.name ?? id,
        models: Object.entries(provider.models ?? {}).map(([modelID, model]) => ({
          id: modelID,
          name: model.name ?? modelID,
          free: modelIsFree(model, id),
        })),
      }))
      .filter((p) => p.models.length > 0)
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    const providers = await catalog.availableProviders();
    const merged = new Map<string, CatalogProvider>();
    for (const p of providers) {
      merged.set(p.id, {
        id: p.id,
        name: p.name,
        models: Object.entries(p.models ?? {}).map(([id, info]) => ({
          id,
          name: info.name ?? id,
          free: modelIsFree(info, p.id),
        })),
      });
    }
    // v2 keeps the connectable integrations apart from the active providers,
    // so merge them in to keep the provider picker complete.
    try {
      for (const integration of await catalog.client.listIntegrations()) {
        if (!merged.has(integration.id)) {
          merged.set(integration.id, { id: integration.id, name: integration.name, models: [] });
        }
      }
    } catch {
      /* catálogo de integrações indisponível */
    }
    catalogCache = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  return catalogCache;
}

function parseAuth(body: Record<string, unknown>): { providerID: string; key: string } | undefined {
  const raw = body.auth;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") throw new HttpError(400, "auth inválido");
  const { providerID, key } = raw as Record<string, unknown>;
  if (typeof providerID !== "string" || !providerID.trim()) throw new HttpError(400, "provedor inválido");
  if (typeof key !== "string" || !key.trim()) throw new HttpError(400, "informe a chave do provedor");
  return { providerID: providerID.trim().slice(0, 120), key: key.trim().slice(0, 8000) };
}

function parseModel(value: unknown): ModelRef | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { providerID, modelID } = value as Record<string, unknown>;
  if (typeof providerID !== "string" || !providerID.trim()) return undefined;
  if (typeof modelID !== "string" || !modelID.trim()) return undefined;
  return { providerID: providerID.trim(), modelID: modelID.trim() };
}

async function pickModel(engine: Hefesto, preferredProvider?: string): Promise<ModelRef | undefined> {
  const { providers } = await engine.client.listProviders();
  const ready = providers.filter((p) => p.models && Object.keys(p.models).length > 0);
  const preferred = preferredProvider ? ready.find((p) => p.id === preferredProvider) : undefined;
  const provider = preferred ?? ready.find((p) => p.id === "opencode") ?? ready[0];
  const modelID = provider?.models ? Object.keys(provider.models)[0] : undefined;
  return provider && modelID ? { providerID: provider.id, modelID } : undefined;
}

async function readJson(req: http.IncomingMessage, limit = 1_000_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new HttpError(413, "payload muito grande");
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object") throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "JSON inválido");
  }
}

function proxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  targetPath: string,
  targetPort: number,
  authorization?: string,
): void {
  const pathname = targetPath.split("?")[0];
  const headers: http.OutgoingHttpHeaders = { ...req.headers, host: `127.0.0.1:${targetPort}` };
  // The v2 surface sits behind basic auth; the browser never sees the password,
  // so the proxy injects it while leaving an explicit client header alone.
  if (authorization && !headers.authorization) headers.authorization = authorization;
  const opts = {
    hostname: "127.0.0.1",
    port: targetPort,
    path: targetPath,
    method: req.method,
    headers,
  };
  const p = http.request(opts, (pr) => {
    const h = { ...pr.headers };
    if (pathname === "/event" || pathname === "/api/event") h["content-type"] = "text/event-stream";
    delete h["transfer-encoding"];
    res.writeHead(pr.statusCode ?? 200, h);
    pr.pipe(res);
  });
  p.on("error", () => {
    if (!res.headersSent) json(res, { error: "motor opencode indisponível" }, 502);
    else res.end();
  });
  res.on("close", () => {
    if (!res.writableEnded) p.destroy();
  });
  req.pipe(p);
}

async function serveStatic(pathname: string, res: http.ServerResponse): Promise<void> {
  const file = pathname === "/" ? "index.html" : pathname.slice(1);
  const full = resolve(WEB_DIST, file);
  if (full !== WEB_DIST && !full.startsWith(WEB_DIST + sep)) {
    notFound(res);
    return;
  }
  try {
    let target = full;
    const s = await stat(target);
    if (s.isDirectory()) target = join(target, "index.html");
    const body = await readFile(target);
    const type = MIME[extname(target).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      ...(type.startsWith("text/html") ? { "Cache-Control": "no-store" } : {}),
    });
    res.end(body);
  } catch {
    try {
      const body = await readFile(join(WEB_DIST, "index.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("build da web não encontrado. rode npm run build");
    }
  }
}

function notFound(res: http.ServerResponse): void {
  json(res, { error: "não encontrado" }, 404);
}

function methodNotAllowed(res: http.ServerResponse): void {
  json(res, { error: "método não permitido" }, 405);
}

function json(res: http.ServerResponse, data: unknown, code = 200): void {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

main().catch((e) => {
  console.error("[hefesto-server] fatal:", e);
  process.exit(1);
});
