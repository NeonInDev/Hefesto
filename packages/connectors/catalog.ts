import { resolve } from "node:path";
import type { McpConfig } from "../engine/src/index.ts";

export interface ConnectorTool {
  name: string;
  description?: string;
}

export interface ConnectorField {
  key: string;
  label: string;
  type: "text" | "number" | "checkbox";
  env?: string;
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
  default?: string | number | boolean;
}

export interface ConnectorDefinition {
  id: string;
  name: string;
  description: string;
  category: string;
  icon: string;
  auth: "none" | "api_key" | "oauth";
  defaultEnabled: boolean;
  fields: ConnectorField[];
  tools: ConnectorTool[];
  transport: (root: string) => McpConfig;
}

const DISCORD_TOOLS: ConnectorTool[] = [
  { name: "discord_echo", description: "Devolve o texto recebido." },
  { name: "discord_ping", description: "Responde pong com um eco opcional." },
  { name: "discord_list_guilds", description: "Lista os servidores em que o bot está." },
  { name: "discord_list_channels", description: "Lista categorias e canais de um servidor." },
  { name: "discord_server_info", description: "Mostra dados do servidor: dono, contagens, canais e cargos." },
  { name: "discord_read_messages", description: "Lê o histórico de um canal com paginação." },
  { name: "discord_create_category", description: "Cria uma categoria." },
  { name: "discord_create_channel", description: "Cria um canal de texto, voz, anúncio, fórum, palco ou mídia." },
  { name: "discord_create_structure", description: "Cria uma categoria com até 50 canais de uma vez." },
  { name: "discord_edit_channel", description: "Edita nome, tópico, categoria e posição de um canal." },
  { name: "discord_delete_channel", description: "Exclui um canal ou categoria (exige confirm=true)." },
  { name: "discord_send_message", description: "Envia texto e/ou embed em um canal." },
  { name: "discord_add_reaction", description: "Adiciona uma reação em uma mensagem." },
  { name: "discord_create_invite", description: "Cria um convite para um canal." },
  { name: "discord_edit_permissions", description: "Ajusta permissões de cargo ou membro em um canal." },
  { name: "discord_remember_alias", description: "Salva um apelido para uma pessoa." },
  { name: "discord_list_aliases", description: "Lista os apelidos salvos do servidor." },
  { name: "discord_list_threads", description: "Lista threads ativas e arquivadas de um canal." },
  { name: "discord_read_thread", description: "Lê as mensagens de uma thread." },
  { name: "discord_send_thread_message", description: "Responde dentro de uma thread." },
  { name: "discord_list_roles", description: "Lista cargos com ID, cor, posição e permissões." },
  { name: "discord_create_role", description: "Cria um cargo." },
  { name: "discord_edit_role", description: "Edita nome, cor, posição e permissões de um cargo." },
  { name: "discord_delete_role", description: "Exclui um cargo (exige confirm=true)." },
  { name: "discord_assign_role", description: "Atribui um cargo a um membro." },
  { name: "discord_remove_role", description: "Remove um cargo de um membro." },
  { name: "discord_timeout_member", description: "Aplica timeout de até 28 dias em um membro." },
  { name: "discord_remove_timeout", description: "Remove o timeout de um membro." },
  { name: "discord_kick_member", description: "Expulsa um membro (exige confirm=true)." },
  { name: "discord_warn_member", description: "Registra um aviso para um membro." },
  { name: "discord_list_warnings", description: "Lista avisos de um membro ou do servidor." },
  { name: "discord_clear_warnings", description: "Limpa os avisos de um membro (exige confirm=true)." },
  { name: "discord_forget_alias", description: "Remove um apelido salvo." },
  { name: "discord_hora", description: "Retorna a hora atual em ISO." },
];

const HEFESTO_TOOLS: ConnectorTool[] = [
  { name: "hefesto_status", description: "Status do servidor Hefesto: versão, porta, protocolo e modelo padrão." },
  { name: "hefesto_instancias", description: "Lista as instâncias com modelo, conectores e sessão." },
  { name: "hefesto_instancia", description: "Detalhes de uma instância, incluindo o prompt do agente." },
  { name: "hefesto_modelos", description: "Provedores e modelos configurados na engine da instância." },
  { name: "hefesto_conectores", description: "Conectores MCP da instância com status e ferramentas." },
  { name: "hefesto_historico", description: "Lê o histórico do chat da instância (texto e ferramentas usadas)." },
  { name: "hefesto_conversar", description: "Envia uma mensagem para outra instância e devolve a resposta." },
  { name: "hefesto_abortar", description: "Interrompe a execução atual da instância." },
  { name: "hefesto_nova_conversa", description: "Descarta a sessão atual e começa uma conversa nova." },
];

const PC_TOOLS: ConnectorTool[] = [
  { name: "pc_estado", description: "Diz se a conversa atual tem permissão de owner para controlar o PC." },
  { name: "pc_info_sistema", description: "Sistema operacional, CPU, memória, uptime e usuário." },
  { name: "pc_executar_comando", description: "Executa um comando de shell e devolve saída e código." },
  { name: "pc_listar_diretorio", description: "Lista arquivos e pastas de um diretório." },
  { name: "pc_ler_arquivo", description: "Lê um arquivo de texto ou retorna base64 se for binário." },
  { name: "pc_escrever_arquivo", description: "Cria, sobrescreve ou anexa um arquivo." },
  { name: "pc_mover_arquivo", description: "Move ou renomeia arquivo/pasta." },
  { name: "pc_apagar_arquivo", description: "Remove arquivo/pasta (exige confirmar=true)." },
  { name: "pc_listar_processos", description: "Lista os processos em execução no PC." },
  { name: "pc_abrir", description: "Abre URL, arquivo ou pasta com o programa padrão." },
];

export const CONNECTOR_CATALOG: ConnectorDefinition[] = [
  {
    id: "discord",
    name: "Discord",
    description:
      "34 ferramentas reais de Discord: servidores, canais, mensagens, threads, cargos, membros, avisos e aliases.",
    category: "Comunicação",
    icon: "/icons/discord.svg",
    auth: "api_key",
    defaultEnabled: true,
    fields: [
      {
        key: "token",
        label: "Token do bot",
        type: "text",
        env: "DISCORD_TOKEN",
        secret: true,
        required: true,
        placeholder: "MTI...",
        help: "Token do bot Discord. Fica salvo nesta instância e nunca é devolvido pela API.",
      },
      {
        key: "appId",
        label: "ID da aplicação (client_id)",
        type: "text",
        env: "DISCORD_APP_ID",
        placeholder: "123456789012345678",
        help: "Opcional. Usado para gerar o convite do bot e para comandos de aplicação.",
      },
      {
        key: "guildId",
        label: "Guild ID",
        type: "text",
        env: "DISCORD_GUILD_ID",
        placeholder: "123456789012345678",
        help: "Opcional. Restringe as ferramentas e o bridge a um servidor específico.",
      },
      {
        key: "messageContent",
        label: "Intent de conteúdo de mensagens",
        type: "checkbox",
        env: "DISCORD_MESSAGE_CONTENT",
        default: false,
        help: "Ative o Message Content Intent no Portal. Sem isso, o bridge responde apenas menções e DMs.",
      },
      {
        key: "dryRun",
        label: "Modo simulação (DRY_RUN)",
        type: "checkbox",
        env: "DRY_RUN",
        default: false,
        help: "Não executa ações reais no Discord; útil para testar.",
      },
    ],
    tools: DISCORD_TOOLS,
    transport: (root) => {
      const connectorRoot = resolve(root, "packages/connectors/discord");
      const dataDir = resolve(root, "data");
      return {
        type: "local",
        command: [
          process.execPath,
          resolve(root, "node_modules/tsx/dist/cli.mjs"),
          resolve(connectorRoot, "src/index.ts"),
        ],
        cwd: connectorRoot,
        environment: {
          DISCORD_MEMORY_FILE: resolve(dataDir, "discord-memory.json"),
          DISCORD_WARNINGS_FILE: resolve(dataDir, "discord-warnings.json"),
        },
        enabled: true,
        timeout: 3_600_000,
      };
    },
  },
  {
    id: "hefesto",
    name: "Hefesto · cérebro 2",
    description:
      "Controle do servidor Hefesto: status, instâncias, modelos, conectores, histórico do chat e conversa entre instâncias.",
    category: "Sistema",
    icon: "🧠",
    auth: "none",
    defaultEnabled: true,
    fields: [],
    tools: HEFESTO_TOOLS,
    transport: (root) => {
      const connectorRoot = resolve(root, "packages/connectors/hefesto-tools");
      return {
        type: "local",
        command: [
          process.execPath,
          resolve(root, "node_modules/tsx/dist/cli.mjs"),
          resolve(connectorRoot, "src/server.ts"),
        ],
        cwd: connectorRoot,
        enabled: true,
        timeout: 3_600_000,
      };
    },
  },
  {
    id: "pc",
    name: "PC · cérebro 3",
    description:
      "Controle do computador (shell, arquivos, processos e programas). Só o owner pode usar: os IDs de Discord configurados ou o site do Hefesto.",
    category: "Sistema",
    icon: "🖥️",
    auth: "none",
    defaultEnabled: true,
    fields: [],
    tools: PC_TOOLS,
    transport: (root) => {
      const connectorRoot = resolve(root, "packages/connectors/hefesto-tools");
      return {
        type: "local",
        command: [
          process.execPath,
          resolve(root, "node_modules/tsx/dist/cli.mjs"),
          resolve(connectorRoot, "src/pc.ts"),
        ],
        cwd: connectorRoot,
        enabled: true,
        timeout: 3_600_000,
      };
    },
  },
];

export function findConnectorDefinition(id: string): ConnectorDefinition | undefined {
  return CONNECTOR_CATALOG.find((item) => item.id === id);
}
