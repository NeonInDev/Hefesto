import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createServer } from "node:net";
import { existsSync } from "node:fs";
import { delimiter, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  OpenCodeClient,
  type McpConfig,
  type ModelRef,
  type OpenCodeMode,
  type ProviderInfo,
} from "../../engine/src/index.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface ConnectorLaunch {
  alias: string;
  config: McpConfig;
}

export interface HefestoOptions {
  opencodeBin?: string;
  port?: number;
  connectors?: ConnectorLaunch[];
  env?: Record<string, string>;
}

export interface HefestoStatus {
  running: boolean;
  port: number;
  baseUrl: string;
  version?: string;
  api?: OpenCodeMode;
  defaultModel?: ModelRef;
  connectors: string[];
}

export class Hefesto {
  readonly client: OpenCodeClient;
  private child?: ChildProcess;
  private _port = 0;
  private _version?: string;
  private _api: OpenCodeMode = "v1";
  private _defaultModel?: ModelRef;
  private registeredConnectors: string[] = [];

  private constructor(baseUrl: string) {
    this.client = new OpenCodeClient(baseUrl);
  }

  get port(): number {
    return this._port;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  get version(): string | undefined {
    return this._version;
  }

  get api(): OpenCodeMode {
    return this._api;
  }

  get defaultModel(): ModelRef | undefined {
    return this._defaultModel;
  }

  /**
   * Spawns `opencode serve` on a free port and waits until it is healthy.
   * opencode 2.x prints its ephemeral password to stdout; we capture it so the
   * client can authenticate against the `/api/*` surface.
   */
  static async start(opts: HefestoOptions = {}): Promise<Hefesto> {
    const port = opts.port ?? (await findFreePort());
    const bin = opts.opencodeBin ?? findExecutable("opencode");

    const child = spawnCommand(bin, ["serve", "--port", String(port), "--hostname", "127.0.0.1"], {
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "inherit"],
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const client = new OpenCodeClient(baseUrl);

    readLines(child.stdout, (line) => {
      const match = /^server password\s+(\S+)\s*$/.exec(stripAnsi(line).trim());
      if (match?.[1]) client.setPassword(match[1]);
    });

    // Wait for the API, up to 30s. v2 advertises itself on /api/info after the
    // password arrives; v1 answers /global/health without auth.
    let version: string | undefined;
    let mode: OpenCodeMode = "v1";
    try {
      const deadline = Date.now() + 30_000;
      for (;;) {
        if (child.exitCode !== null) throw new Error(`opencode exited early with code ${child.exitCode}`);
        try {
          const detected = await client.detect();
          mode = detected.mode;
          version = detected.version;
          break;
        } catch {
          if (Date.now() > deadline) {
            throw new Error(
              client.hasPassword
                ? "opencode serve did not become healthy in time"
                : "opencode serve did not become healthy in time (no server password was announced)",
            );
          }
          await sleep(250);
        }
      }
    } catch (e) {
      killProcess(child, true);
      throw e;
    }

    const h = new Hefesto(baseUrl);
    h.child = child;
    h._port = port;
    h._version = version;
    h._api = mode;
    // The detection client owns the captured password and the resolved wire
    // protocol; carry both over so real calls do not fall back to v1 routes.
    h.client.setPassword(client.serverPassword);
    h.client.mode = mode;
    h._defaultModel = await h.pickDefaultModel();

    for (const connector of opts.connectors ?? []) {
      try {
        await h.client.addMcp(connector.alias, connector.config);
        h.registeredConnectors.push(connector.alias);
      } catch (e) {
        console.error(`[hefesto] falha ao registrar conector ${connector.alias}:`, (e as Error).message);
      }
    }

    return h;
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null) return;

    await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        try {
          killProcess(child, true);
        } catch {
          /* already gone */
        }
      }, 5_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
      killProcess(child, false);
    });
  }

  private async pickDefaultModel(): Promise<ModelRef | undefined> {
    const override = process.env.HEFESTO_MODEL;
    if (override) {
      const [providerID, ...rest] = override.split("/");
      const modelID = rest.join("/");
      if (providerID && modelID) return { providerID, modelID };
    }

    const serverDefault = await this.client.defaultModel().catch(() => undefined);
    if (serverDefault) return serverDefault;

    const { providers } = await this.client.listProviders();
    const withModels = providers.filter((p) => p.models && Object.keys(p.models).length > 0);
    // Prefer a provider that already has a key / api source.
    const ready = withModels.filter((p) => p.key || p.source === "api");
    const pool = ready.length ? ready : withModels;
    // opencode's own free provider should win over external providers.
    const preferred = pool.find((p) => p.id === "opencode" || p.id === "opencode-go");
    const p = preferred ?? pool[0];
    if (!p?.models) return undefined;
    const modelId = Object.keys(p.models)[0];
    return { providerID: p.id, modelID: modelId };
  }

  async availableProviders(): Promise<ProviderInfo[]> {
    const { providers } = await this.client.listProviders();
    return providers;
  }

  async status(): Promise<HefestoStatus> {
    return {
      running: this.child?.exitCode === null,
      port: this._port,
      baseUrl: this.baseUrl,
      version: this._version,
      api: this._api,
      defaultModel: this._defaultModel,
      connectors: [...this.registeredConnectors],
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

/** Calls `onLine` for every newline-terminated line read from a child stream. */
function readLines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void): void {
  if (!stream) return;
  let buffer = "";
  stream.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      onLine(line);
    }
    // Never let a runaway line grow unbounded.
    if (buffer.length > 16_384) buffer = buffer.slice(-2_048);
  });
  stream.on("error", () => {});
}

/**
 * Windows cannot spawn `.cmd`/`.bat` shims directly (Node returns EINVAL), so
 * route them through `cmd.exe` the same way Node's `shell: true` does.
 */
function spawnCommand(bin: string, args: string[], options: SpawnOptions): ChildProcess {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const command = [bin, ...args].map(quoteForCmd).join(" ");
    return spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(bin, args, options);
}

function quoteForCmd(value: string): string {
  return /[\s"&|<>^()]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** On Windows the spawned process may be a `cmd.exe` wrapper, so kill the tree. */
function killProcess(child: ChildProcess, force: boolean): void {
  if (process.platform === "win32" && child.pid) {
    // spawnSync so no handle is left open when the host process exits.
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  child.kill(force ? "SIGKILL" : "SIGTERM");
}

function findFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (address && typeof address === "object") {
        const port = address.port;
        srv.close(() => resolvePort(port));
      } else {
        srv.close(() => reject(new Error("could not determine free port")));
      }
    });
    srv.on("error", reject);
  });
}

function findExecutable(name: string): string {
  const override = process.env.OPENCODE_BIN;
  if (override) return override;
  const path = process.env.PATH ?? "";
  const extensions =
    process.platform === "win32" && !extname(name)
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = resolve(dir, name + extension);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error(`Could not find executable "${name}" in PATH (set OPENCODE_BIN to override)`);
}
