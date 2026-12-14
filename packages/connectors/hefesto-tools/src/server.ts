import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { api, currentInstance, run, truncate } from "./shared.js";

interface PublicInstance {
  id: string;
  name: string;
  slug: string;
  tagline?: string;
  instructions?: string;
  model?: { providerID: string; modelID: string };
  sessionId?: string;
  connectors?: Array<{ alias: string; definitionId?: string; enabled: boolean }>;
}

interface InstanceSummary {
  id: string;
  name: string;
  slug: string;
  tagline?: string;
  model?: string;
  connectors: string[];
  hasSession: boolean;
}

function summarize(instance: PublicInstance): InstanceSummary {
  return {
    id: instance.id,
    name: instance.name,
    slug: instance.slug,
    tagline: instance.tagline,
    model: instance.model ? `${instance.model.providerID}/${instance.model.modelID}` : undefined,
    connectors: (instance.connectors ?? []).filter((c) => c.enabled).map((c) => c.alias),
    hasSession: Boolean(instance.sessionId),
  };
}

export function registerTools(server: McpServer) {
  server.registerTool(
    "status",
    {
      title: "Status do Hefesto",
      description:
        "Mostra versão, porta, protocolo do opencode e modelo padrão do servidor Hefesto. Cérebro 2.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        const status = await api<Record<string, unknown>>("/api/status");
        return {
          ...status,
          instanciaAtual: currentInstance(),
        };
      }),
  );

  server.registerTool(
    "instancias",
    {
      title: "Listar instâncias",
      description: "Lista as instâncias Hefesto com modelo, conectores e se já têm sessão. Cérebro 2.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      run(async () => {
        const data = await api<{ instances: PublicInstance[] }>("/api/instances");
        return { total: data.instances.length, instancias: data.instances.map(summarize) };
      }),
  );

  server.registerTool(
    "instancia",
    {
      title: "Detalhes da instância",
      description:
        "Mostra identidade, prompt, modelo, sessão e conectores de uma instância. Sem a instância, usa a atual. Cérebro 2.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        instancia: z.string().optional().describe("ID ou slug da instância (padrão: a instância atual)"),
      },
    },
    async ({ instancia }) =>
      run(async () => {
        const id = await resolveInstance(instancia);
        const data = await api<{ instance: PublicInstance & { systemPrompt?: string } }>(
          `/api/instances/${encodeURIComponent(id)}`,
        );
        return { ...summarize(data.instance), systemPrompt: data.instance.systemPrompt };
      }),
  );

  server.registerTool(
    "modelos",
    {
      title: "Modelos disponíveis",
      description:
        "Lista provedores e modelos configurados na engine da instância, destacando os gratuitos. Cérebro 2.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        instancia: z.string().optional().describe("ID ou slug da instância (padrão: a instância atual)"),
        apenasGratuitos: z.boolean().optional().describe("Mostra somente modelos gratuitos"),
      },
    },
    async ({ instancia, apenasGratuitos }) =>
      run(async () => {
        const id = await resolveInstance(instancia);
        const data = await api<{
          providers: Array<{
            id: string;
            name: string;
            configured: boolean;
            models: Array<{ id: string; name: string; free: boolean }>;
          }>;
        }>(`/api/instances/${encodeURIComponent(id)}/providers`);
        const providers = data.providers
          .map((provider) => ({
            id: provider.id,
            name: provider.name,
            configurado: provider.configured,
            models: provider.models.filter((model) => !apenasGratuitos || model.free),
          }))
          .filter((provider) => provider.models.length > 0);
        return { instancia: id, providers };
      }),
  );

  server.registerTool(
    "conectores",
    {
      title: "Conectores da instância",
      description:
        "Lista conectores MCP da instância com status, erro e ferramentas expostas. Cérebro 2.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        instancia: z.string().optional().describe("ID ou slug da instância (padrão: a instância atual)"),
      },
    },
    async ({ instancia }) =>
      run(async () => {
        const id = await resolveInstance(instancia);
        const data = await api<{
          connectors: Array<{
            alias: string;
            name?: string;
            status: string;
            enabled: boolean;
            error?: string;
            tools?: Array<{ name: string; description?: string }>;
          }>;
        }>(`/api/instances/${encodeURIComponent(id)}/connectors`);
        return {
          instancia: id,
          conectores: data.connectors.map((connector) => ({
            alias: connector.alias,
            nome: connector.name,
            ativo: connector.enabled,
            status: connector.status,
            erro: connector.error,
            ferramentas: (connector.tools ?? []).map((tool) => tool.name),
          })),
        };
      }),
  );

  server.registerTool(
    "historico",
    {
      title: "Ler histórico do chat",
      description:
        "Lê o histórico da conversa da instância (texto e ferramentas usadas). Use para lembrar o que já foi falado. " +
        "Cérebro 2.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        instancia: z.string().optional().describe("ID ou slug da instância (padrão: a instância atual)"),
        limite: z.number().int().min(1).max(200).optional().describe("Quantidade de mensagens finais (padrão 40)"),
        papel: z.enum(["user", "assistant"]).optional().describe("Filtra por autor da mensagem"),
        formato: z.enum(["texto", "json"]).optional().describe("texto (transcrição) ou json (padrão)"),
        maxCaracteres: z
          .number()
          .int()
          .min(200)
          .max(20_000)
          .optional()
          .describe("Limite de caracteres por mensagem (padrão 4000)"),
      },
    },
    async ({ instancia, limite, papel, formato, maxCaracteres }) =>
      run(async () => {
        const id = await resolveInstance(instancia);
        const data = await api<
          Array<{
            info?: { id?: string; role?: string; time?: { created?: number } };
            parts?: Array<{ type?: string; text?: string; tool?: string; state?: Record<string, unknown> }>;
          }>
        >(`/api/instances/${encodeURIComponent(id)}/messages`);
        const cap = maxCaracteres ?? 4000;
        const rows = data
          .filter((message) => !papel || message.info?.role === papel)
          .slice(-(limite ?? 40))
          .map((message) => ({
            papel: message.info?.role ?? "desconhecido",
            quando: message.info?.time?.created,
            texto: truncate(
              (message.parts ?? [])
                .filter((part) => part.type === "text" && typeof part.text === "string")
                .map((part) => part.text)
                .join("\n"),
              cap,
            ),
            ferramentas: (message.parts ?? [])
              .filter((part) => part.type === "tool")
              .map((part) => ({
                nome: part.tool,
                status: part.state?.status,
                titulo: part.state?.title,
              })),
          }));

        if (formato === "texto") {
          const transcript = rows
            .map((row) => {
              const tools = row.ferramentas.length
                ? `\n  [ferramentas: ${row.ferramentas.map((t) => t.nome).join(", ")}]`
                : "";
              return `${row.papel.toUpperCase()}: ${row.texto}${tools}`;
            })
            .join("\n\n");
          return transcript || "(histórico vazio)";
        }
        return { instancia: id, total: data.length, mensagens: rows };
      }),
  );

  server.registerTool(
    "conversar",
    {
      title: "Conversar com outra instância",
      description:
        "Envia uma mensagem para outra instância Hefesto e devolve a resposta completa. " +
        "A instância de destino responde sem permissões de PC. Cérebro 1 (API básica de conversa).",
      inputSchema: {
        instancia: z.string().describe("ID ou slug da instância de destino"),
        texto: z.string().min(1).describe("Mensagem a enviar"),
        timeoutSegundos: z.number().int().min(5).max(600).optional().describe("Tempo máximo (padrão 180s)"),
      },
    },
    async ({ instancia, texto, timeoutSegundos }) =>
      run(async () => {
        const id = await resolveInstance(instancia);
        const data = await api<{ reply?: string }>(`/api/instances/${encodeURIComponent(id)}/bridge`, {
          method: "POST",
          body: { text: texto },
          timeout: (timeoutSegundos ?? 180) * 1000,
        });
        return { instancia: id, resposta: data.reply ?? "" };
      }),
  );

  server.registerTool(
    "abortar",
    {
      title: "Parar execução",
      description: "Interrompe a execução atual da instância. Cérebro 2.",
      inputSchema: {
        instancia: z.string().optional().describe("ID ou slug da instância (padrão: a instância atual)"),
      },
    },
    async ({ instancia }) =>
      run(async () => {
        const id = await resolveInstance(instancia);
        return api(`/api/instances/${encodeURIComponent(id)}/abort`, { method: "POST" });
      }),
  );

  server.registerTool(
    "nova_conversa",
    {
      title: "Começar nova conversa",
      description: "Descarta a sessão atual da instância e cria uma nova. Cérebro 2.",
      inputSchema: {
        instancia: z.string().optional().describe("ID ou slug da instância (padrão: a instância atual)"),
      },
    },
    async ({ instancia }) =>
      run(async () => {
        const id = await resolveInstance(instancia);
        await api(`/api/instances/${encodeURIComponent(id)}/reset`, { method: "POST" });
        const data = await api<{ sessionId?: string }>(`/api/instances/${encodeURIComponent(id)}/session`, {
          method: "POST",
        });
        return { instancia: id, novaSessao: data.sessionId };
      }),
  );
}

async function resolveInstance(value?: string): Promise<string> {
  const wanted = value?.trim();
  if (!wanted) return currentInstance();
  const data = await api<{ instances: PublicInstance[] }>("/api/instances");
  const match = data.instances.find(
    (instance) => instance.id === wanted || instance.slug === wanted || instance.name === wanted,
  );
  return match?.id ?? wanted;
}

async function main() {
  const server = new McpServer({ name: "hefesto-brain2", version: "0.1.0" });
  registerTools(server);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[hefesto] cérebro 2 (servidor) pronto");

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
  console.error("[hefesto] erro fatal no cérebro 2:", error);
  process.exit(1);
});
