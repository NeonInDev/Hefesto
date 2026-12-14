import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname, totalmem, freemem, uptime, cpus, platform, release, arch, userInfo } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { brainGrant, requireOwner, run, truncate } from "./shared.js";

const MAX_OUTPUT = 120_000;

function resolvePath(value?: string): string {
  const raw = value?.trim();
  if (!raw) return process.cwd();
  const expanded = raw === "~" ? homedir() : raw.startsWith("~/") || raw.startsWith("~\\") ? resolve(homedir(), raw.slice(2)) : raw;
  return isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded);
}

function shell(command: string): { file: string; args: string[] } {
  if (process.platform === "win32") {
    return { file: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return { file: "/bin/sh", args: ["-lc", command] };
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    /* processo já saiu */
  }
}

interface CommandResult {
  comando: string;
  diretorio: string;
  codigo: number | null;
  demorou: boolean;
  stdout: string;
  stderr: string;
}

function execCommand(command: string, cwd: string, timeoutMs: number): Promise<CommandResult> {
  const { file, args } = shell(command);
  return new Promise((resolvePromise) => {
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, HEFESTO_PC_TOOL: "1" },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      stderr += `\n${error.message}`;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        comando: command,
        diretorio: cwd,
        codigo: code,
        demorou: timedOut,
        stdout: truncate(stdout.trimEnd(), MAX_OUTPUT),
        stderr: truncate(stderr.trimEnd(), MAX_OUTPUT),
      });
    });
  });
}

export function registerTools(server: McpServer) {
  server.registerTool(
    "estado",
    {
      title: "Estado do cérebro 3",
      description:
        "Diz se a conversa atual tem permissão de owner para controlar o PC. Use antes de tentar qualquer outra ferramenta pc_*.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        const grant = await brainGrant();
        return {
          owner: grant.owner,
          motivo: grant.owner
            ? "conversa autorizada (owner no Discord ou site do Hefesto)"
            : "sem permissão: apenas os IDs 1454628188717191209 e 1442928336329379925 no Discord, ou o site do Hefesto",
        };
      }),
  );

  server.registerTool(
    "info_sistema",
    {
      title: "Informações do PC",
      description: "Mostra sistema operacional, CPU, memória, uptime, usuário e diretório atual. Exclusivo do owner.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        await requireOwner("pc_info_sistema");
        const info = userInfo();
        return {
          plataforma: platform(),
          versao: release(),
          arquitetura: arch(),
          hostname: hostname(),
          usuario: info.username,
          home: info.homedir,
          diretorioAtual: process.cwd(),
          node: process.version,
          cpus: cpus().map((cpu) => cpu.model),
          nucleos: cpus().length,
          memoriaTotalGB: Number((totalmem() / 1024 ** 3).toFixed(1)),
          memoriaLivreGB: Number((freemem() / 1024 ** 3).toFixed(1)),
          uptimeHoras: Number((uptime() / 3600).toFixed(1)),
        };
      }),
  );

  server.registerTool(
    "executar_comando",
    {
      title: "Executar comando",
      description:
        "Executa um comando de shell no PC e devolve saída, erro e código de saída. Exclusivo do owner. " +
        "Use caminhos absolutos ou informe o diretório.",
      inputSchema: {
        comando: z.string().min(1).describe("Comando a executar (cmd.exe no Windows, sh no Linux/macOS)"),
        diretorio: z.string().optional().describe("Diretório de trabalho (padrão: o atual)"),
        timeoutSegundos: z.number().int().min(1).max(300).optional().describe("Tempo máximo (padrão 60s)"),
      },
    },
    async ({ comando, diretorio, timeoutSegundos }) =>
      run(async () => {
        await requireOwner("pc_executar_comando");
        const cwd = resolvePath(diretorio);
        return execCommand(comando, cwd, (timeoutSegundos ?? 60) * 1000);
      }),
  );

  server.registerTool(
    "listar_diretorio",
    {
      title: "Listar diretório",
      description: "Lista arquivos e pastas de um diretório com tamanho e data de modificação. Exclusivo do owner.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        caminho: z.string().optional().describe("Diretório (padrão: o atual)"),
        incluirOcultos: z.boolean().optional().describe("Inclui arquivos ocultos (padrão true)"),
        limite: z.number().int().min(1).max(1000).optional().describe("Máximo de entradas (padrão 200)"),
      },
    },
    async ({ caminho, incluirOcultos, limite }) =>
      run(async () => {
        await requireOwner("pc_listar_diretorio");
        const target = resolvePath(caminho);
        const entries = await readdir(target, { withFileTypes: true });
        const visible = entries
          .filter((entry) => incluirOcultos !== false || !entry.name.startsWith("."))
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
          .slice(0, limite ?? 200);
        const rows = await Promise.all(
          visible.map(async (entry) => {
            const full = resolve(target, entry.name);
            try {
              const info = await stat(full);
              return {
                nome: entry.name,
                tipo: entry.isDirectory() ? "pasta" : entry.isFile() ? "arquivo" : "outro",
                tamanhoBytes: info.size,
                modificado: info.mtime.toISOString(),
              };
            } catch {
              return { nome: entry.name, tipo: entry.isDirectory() ? "pasta" : "arquivo" };
            }
          }),
        );
        return { caminho: target, total: entries.length, entradas: rows };
      }),
  );

  server.registerTool(
    "ler_arquivo",
    {
      title: "Ler arquivo",
      description: "Lê um arquivo de texto (com limite de bytes). Arquivos binários retornam base64. Exclusivo do owner.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        caminho: z.string().min(1).describe("Caminho do arquivo"),
        maxBytes: z.number().int().min(1).max(2_000_000).optional().describe("Máximo de bytes (padrão 65536)"),
        inicio: z.number().int().min(0).optional().describe("Offset em bytes (padrão 0)"),
      },
    },
    async ({ caminho, maxBytes, inicio }) =>
      run(async () => {
        await requireOwner("pc_ler_arquivo");
        const target = resolvePath(caminho);
        const limit = maxBytes ?? 65_536;
        const buffer = await readFile(target);
        const start = inicio ?? 0;
        const slice = buffer.subarray(start, start + limit);
        const binary = slice.includes(0);
        return {
          caminho: target,
          tamanhoBytes: buffer.length,
          inicio: start,
          bytesLidos: slice.length,
          truncado: start + slice.length < buffer.length,
          binario: binary,
          conteudo: binary ? slice.toString("base64") : slice.toString("utf8"),
          ...(binary ? { codificacao: "base64" } : {}),
        };
      }),
  );

  server.registerTool(
    "escrever_arquivo",
    {
      title: "Escrever arquivo",
      description:
        "Cria ou sobrescreve (ou anexa) um arquivo de texto, criando as pastas necessárias. Exclusivo do owner.",
      inputSchema: {
        caminho: z.string().min(1).describe("Caminho do arquivo"),
        conteudo: z.string().describe("Conteúdo a gravar"),
        modo: z.enum(["sobrescrever", "anexar"]).optional().describe("Padrão: sobrescrever"),
      },
    },
    async ({ caminho, conteudo, modo }) =>
      run(async () => {
        await requireOwner("pc_escrever_arquivo");
        const target = resolvePath(caminho);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, conteudo, { encoding: "utf8", flag: modo === "anexar" ? "a" : "w" });
        return {
          caminho: target,
          modo: modo ?? "sobrescrever",
          bytes: Buffer.byteLength(conteudo, "utf8"),
        };
      }),
  );

  server.registerTool(
    "mover_arquivo",
    {
      title: "Mover ou renomear",
      description: "Move ou renomeia um arquivo/pasta. Exclusivo do owner.",
      inputSchema: {
        origem: z.string().min(1).describe("Caminho de origem"),
        destino: z.string().min(1).describe("Caminho de destino"),
      },
    },
    async ({ origem, destino }) =>
      run(async () => {
        await requireOwner("pc_mover_arquivo");
        const from = resolvePath(origem);
        const to = resolvePath(destino);
        await mkdir(dirname(to), { recursive: true });
        try {
          await rename(from, to);
        } catch {
          await cp(from, to, { recursive: true, force: true });
          await rm(from, { recursive: true, force: true });
        }
        return { origem: from, destino: to };
      }),
  );

  server.registerTool(
    "apagar_arquivo",
    {
      title: "Apagar arquivo ou pasta",
      description: "Remove um arquivo ou pasta (recursivo). Exige confirmar=true. Exclusivo do owner.",
      inputSchema: {
        caminho: z.string().min(1).describe("Caminho a apagar"),
        confirmar: z.literal(true).describe("Precisa ser true para confirmar a exclusão"),
      },
    },
    async ({ caminho }) =>
      run(async () => {
        await requireOwner("pc_apagar_arquivo");
        const target = resolvePath(caminho);
        if (target === resolve("/") || /^[a-zA-Z]:\\?$/.test(target)) {
          throw new Error("recusado: não apago a raiz do disco");
        }
        await rm(target, { recursive: true, force: true });
        return { apagado: target };
      }),
  );

  server.registerTool(
    "listar_processos",
    {
      title: "Listar processos",
      description: "Lista os processos em execução no PC (topo por CPU). Exclusivo do owner.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        limite: z.number().int().min(1).max(200).optional().describe("Máximo de processos (padrão 40)"),
      },
    },
    async ({ limite }) =>
      run(async () => {
        await requireOwner("pc_listar_processos");
        const count = limite ?? 40;
        const command =
          process.platform === "win32"
            ? `powershell -NoProfile -Command "Get-Process | Sort-Object CPU -Descending | Select-Object -First ${count} Id,ProcessName,CPU,WS | Format-Table -AutoSize | Out-String -Width 160"`
            : `ps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -n ${count + 1}`;
        const result = await execCommand(command, process.cwd(), 30_000);
        return { plataforma: platform(), processos: result.stdout || result.stderr };
      }),
  );

  server.registerTool(
    "abrir",
    {
      title: "Abrir no PC",
      description: "Abre uma URL, arquivo ou pasta com o programa padrão do sistema. Exclusivo do owner.",
      inputSchema: {
        alvo: z.string().min(1).describe("URL, arquivo ou pasta a abrir"),
      },
    },
    async ({ alvo }) =>
      run(async () => {
        await requireOwner("pc_abrir");
        const target = /^[a-zA-Z]+:\/\//.test(alvo) ? alvo : resolvePath(alvo);
        if (process.platform === "win32") {
          const child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "start", "", target], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          });
          child.unref();
        } else {
          const command = process.platform === "darwin" ? "open" : "xdg-open";
          const child = spawn(command, [target], { detached: true, stdio: "ignore" });
          child.unref();
        }
        return { aberto: target };
      }),
  );
}

async function main() {
  const server = new McpServer({ name: "hefesto-brain3", version: "0.1.0" });
  registerTools(server);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[hefesto] cérebro 3 (PC) pronto");

  const shutdown = () => {
    void server.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
  process.stdin.once("error", shutdown);

  const parentPid = process.ppid;
  const watch = setInterval(() => {
    if (process.ppid !== parentPid) shutdown();
  }, 5_000);
  watch.unref();
}

main().catch((error) => {
  console.error("[hefesto] erro fatal no cérebro 3:", error);
  process.exit(1);
});
