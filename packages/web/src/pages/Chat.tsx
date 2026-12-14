import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Link, useParams } from "react-router-dom";
import {
  api,
  type ConnectorView,
  type Instance,
  type ModelRef,
  type OpencodeMessage,
  type OpencodePart,
  type ProviderInfo,
} from "../api";
import Avatar from "../components/Avatar";
import { connectorNeedsAttention } from "../components/ConnectorStatusBadge";
import Markdown from "../components/Markdown";
import ModelSelect from "../components/ModelSelect";
import TopBar from "../components/TopBar";

type Block =
  | { id: string; kind: "text"; text: string }
  | { id: string; kind: "tool"; tool: string; title?: string; status?: string };

interface Msg {
  id: string;
  role: "user" | "assistant";
  blocks: Block[];
}

function partToBlock(part: OpencodePart): Block | null {
  if (part.type === "text" && typeof part.text === "string") {
    return { id: part.id ?? `text-${part.messageID ?? "x"}`, kind: "text", text: part.text };
  }
  if (part.type === "tool") {
    return {
      id: part.id ?? `tool-${part.callID ?? part.messageID ?? "x"}`,
      kind: "tool",
      tool: part.tool ?? "tool",
      title: part.state?.title,
      status: part.state?.status,
    };
  }
  return null;
}

function upsertTextBlock(blocks: Block[], id: string, text: string, append: boolean): Block[] {
  const index = blocks.findIndex((block) => block.id === id);
  if (index === -1) {
    return [...blocks, { id, kind: "text", text }];
  }
  return blocks.map((block, position) => {
    if (position !== index) return block;
    const current = block.kind === "text" ? block.text : "";
    return { id, kind: "text", text: append ? current + text : text };
  });
}

function upsertToolBlock(
  blocks: Block[],
  block: { id: string; kind: "tool"; tool?: string; title?: string; status?: string },
): Block[] {
  const index = blocks.findIndex((item) => item.id === block.id);
  if (index === -1) {
    return [
      ...blocks,
      { id: block.id, kind: "tool", tool: block.tool ?? "tool", title: block.title, status: block.status },
    ];
  }
  return blocks.map((item, position) => {
    if (position !== index || item.kind !== "tool") return item;
    return {
      id: item.id,
      kind: "tool",
      tool: block.tool ?? item.tool,
      title: block.title ?? item.title,
      status: block.status ?? item.status,
    };
  });
}

function toolTitle(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  for (const key of ["description", "command", "filePath", "path", "pattern", "url", "query"]) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 160);
  }
  return undefined;
}

function hydrate(list: OpencodeMessage[]): Msg[] {
  const messages: Msg[] = [];
  for (const item of list) {
    const id = item.info?.id;
    if (!id) continue;
    const blocks = (item.parts ?? [])
      .map(partToBlock)
      .filter((b): b is Block => b !== null);
    messages.push({ id, role: item.info.role === "user" ? "user" : "assistant", blocks });
  }
  return messages;
}

function toolOwner(tool: string, connectors: ConnectorView[]): string | undefined {
  const match = connectors.find((connector) => {
    const tools = connector.tools ?? [];
    return (
      tool.startsWith(`${connector.alias}_`) ||
      tools.some((item) => tool === item.name || tool.startsWith(`${item.name}_`))
    );
  });
  return match?.alias;
}

export default function Chat() {
  const { id = "" } = useParams();
  const [instance, setInstance] = useState<Instance | null>(null);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [connectors, setConnectors] = useState<ConnectorView[]>([]);
  const [model, setModel] = useState<ModelRef | undefined>();
  const [defaultModel, setDefaultModel] = useState<ModelRef | undefined>();
  const [messages, setMessages] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const sessionRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    let alive = true;
    let close: (() => void) | undefined;

    function upsertMessage(messageID: string, role: "user" | "assistant") {
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === messageID);
        if (idx === -1) return [...prev, { id: messageID, role, blocks: [] }];
        if (prev[idx]!.role === role) return prev;
        const next = [...prev];
        next[idx] = { ...prev[idx]!, role };
        return next;
      });
    }

    function upsertBlock(messageID: string, block: Block) {
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === messageID);
        if (idx === -1) return [...prev, { id: messageID, role: "assistant", blocks: [block] }];
        const msg = prev[idx]!;
        const blockIdx = msg.blocks.findIndex((b) => b.id === block.id);
        const blocks =
          blockIdx === -1
            ? [...msg.blocks, block]
            : msg.blocks.map((b, i) => (i === blockIdx ? block : b));
        const next = [...prev];
        next[idx] = { ...msg, blocks };
        return next;
      });
    }

    function updateText(messageID: string, blockID: string, text: string, append: boolean) {
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === messageID);
        if (idx === -1) {
          return [
            ...prev,
            { id: messageID, role: "assistant", blocks: upsertTextBlock([], blockID, text, append) },
          ];
        }
        const msg = prev[idx]!;
        const next = [...prev];
        next[idx] = { ...msg, blocks: upsertTextBlock(msg.blocks, blockID, text, append) };
        return next;
      });
    }

    function updateTool(
      messageID: string,
      block: { id: string; kind: "tool"; tool?: string; title?: string; status?: string },
    ) {
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === messageID);
        if (idx === -1) {
          return [...prev, { id: messageID, role: "assistant", blocks: upsertToolBlock([], block) }];
        }
        const msg = prev[idx]!;
        const next = [...prev];
        next[idx] = { ...msg, blocks: upsertToolBlock(msg.blocks, block) };
        return next;
      });
    }

    async function refresh() {
      const sessionId = sessionRef.current;
      if (!sessionId) return;
      try {
        setMessages(hydrate(await api.listMessages(id, sessionId)));
      } catch {
        /* histórico é apenas um reforço: os eventos seguem valendo */
      }
    }

    (async () => {
      const { instance } = await api.instance(id);
      if (!alive) return;
      setInstance(instance);
      setModel(instance.model);

      // Cabeçalho e histórico não esperam catálogo de conectores/provedores.
      void Promise.all([
        api
          .instanceProviders(id)
          .then((prov) => alive && setProviders(prov.providers))
          .catch(() => undefined),
        api
          .status()
          .then((st) => alive && setDefaultModel(st.defaultModel))
          .catch(() => undefined),
        api
          .instanceConnectors(id)
          .then((conn) => alive && setConnectors(conn.connectors))
          .catch(() => undefined),
      ]);

      let sessionId = (await api.ensureSession(instance.id)).sessionId;
      if (!alive) return;
      sessionRef.current = sessionId;

      let history: OpencodeMessage[] = [];
      try {
        history = await api.listMessages(id, sessionId);
      } catch {
        await api.resetSession(instance.id);
        sessionId = (await api.ensureSession(instance.id)).sessionId;
        sessionRef.current = sessionId;
        history = [];
      }
      if (!alive) return;
      setMessages(hydrate(history));
      setLoading(false);

      let sawStatus = false;
      close = api.subscribe(id, (e) => {
        const p: any = e.properties ?? {};
        const d: any = e.data ?? {};
        const sessionID = d.sessionID ?? p.sessionID;
        if (sessionID && sessionID !== sessionRef.current) return;

        if (e.type === "session.status") {
          sawStatus = true;
          setBusy(p.status?.type !== "idle");
        } else if (e.type === "message.updated") {
          if (p.info?.id) upsertMessage(p.info.id, p.info.role === "user" ? "user" : "assistant");
        } else if (e.type === "message.part.updated") {
          const part = p.part as OpencodePart | undefined;
          if (!part?.messageID) return;
          const block = partToBlock(part);
          if (block) upsertBlock(part.messageID, block);
        } else if (e.type === "session.error") {
          const message = String(p.error?.data?.message ?? p.error?.message ?? "erro desconhecido");
          setError(message.slice(0, 240));
          setBusy(false);
        } else if (e.type === "session.execution.started") {
          setBusy(true);
        } else if (
          e.type === "session.execution.succeeded" ||
          e.type === "session.execution.interrupted" ||
          e.type === "session.idle"
        ) {
          setBusy(false);
          void refresh();
        } else if (e.type === "session.execution.failed") {
          const message = String(d.error?.message ?? "a execução falhou");
          setError(message.slice(0, 240));
          setBusy(false);
          void refresh();
        } else if (e.type === "session.retry.scheduled") {
          setBusy(true);
        } else if (e.type === "session.text.started") {
          if (typeof d.assistantMessageID === "string") {
            updateText(d.assistantMessageID, `${d.assistantMessageID}-text-${d.ordinal ?? 0}`, "", false);
          }
        } else if (e.type === "session.text.delta") {
          if (typeof d.assistantMessageID === "string") {
            updateText(
              d.assistantMessageID,
              `${d.assistantMessageID}-text-${d.ordinal ?? 0}`,
              String(d.delta ?? ""),
              true,
            );
          }
        } else if (e.type === "session.text.ended") {
          if (typeof d.assistantMessageID === "string") {
            updateText(
              d.assistantMessageID,
              `${d.assistantMessageID}-text-${d.ordinal ?? 0}`,
              String(d.text ?? ""),
              false,
            );
          }
        } else if (e.type === "session.tool.input.started") {
          if (typeof d.assistantMessageID === "string" && typeof d.id === "string") {
            updateTool(d.assistantMessageID, {
              id: d.id,
              kind: "tool",
              tool: String(d.name ?? "tool"),
              status: "running",
            });
          }
        } else if (e.type === "session.tool.called") {
          if (typeof d.assistantMessageID === "string" && typeof d.id === "string") {
            updateTool(d.assistantMessageID, {
              id: d.id,
              kind: "tool",
              title: toolTitle(d.input),
              status: "running",
            });
          }
        } else if (e.type === "session.tool.success") {
          if (typeof d.assistantMessageID === "string" && typeof d.id === "string") {
            updateTool(d.assistantMessageID, { id: d.id, kind: "tool", status: "completed" });
          }
        } else if (e.type === "session.tool.failed") {
          if (typeof d.assistantMessageID === "string" && typeof d.id === "string") {
            updateTool(d.assistantMessageID, { id: d.id, kind: "tool", status: "error" });
          }
        }
      });

      try {
        const statuses = await api.sessionStatuses(id);
        const current = statuses[sessionId];
        if (alive && !sawStatus) setBusy(Boolean(current && current.type !== "idle"));
      } catch {
        /* status é apenas um reforço: os eventos seguem valendo */
      }
    })().catch((e: Error) => {
      if (alive) {
        setError(e.message);
        setLoading(false);
      }
    });

    return () => {
      alive = false;
      close?.();
    };
  }, [id]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, busy]);

  async function send() {
    const sessionId = sessionRef.current;
    const text = draft.trim();
    if (!sessionId || !text || busyRef.current) return;
    setDraft("");
    setError("");
    setBusy(true);
    busyRef.current = true;
    try {
      await api.sendPrompt(id, sessionId, [{ type: "text", text }], {
        model: model ?? defaultModel,
        system: instance?.systemPrompt,
      });
      // v2 returns as soon as the prompt is queued, so its user message is only
      // visible after a history refresh.
      try {
        setMessages(hydrate(await api.listMessages(id, sessionId)));
      } catch {
        /* o evento de execução atualiza em seguida */
      }
    } catch (e) {
      const message = (e as Error).message;
      if (instance && /404|not found/i.test(message)) {
        try {
          await api.resetSession(instance.id);
          const { sessionId: fresh } = await api.ensureSession(instance.id);
          sessionRef.current = fresh;
          setMessages([]);
          setDraft(text);
          setError("a conversa anterior não existe mais; uma nova foi criada, envie de novo");
        } catch (err) {
          setError((err as Error).message);
        }
      } else {
        setError(message);
        setDraft(text);
      }
      setBusy(false);
      busyRef.current = false;
    }
  }

  async function stop() {
    if (!instance || stopping) return;
    const sessionId = sessionRef.current;
    setStopping(true);
    setError("");
    try {
      const result = await api.abortInstance(instance.id);
      setBusy(false);
      busyRef.current = false;
      if (result.stale) {
        const { sessionId: fresh } = await api.ensureSession(instance.id);
        sessionRef.current = fresh;
        setMessages([]);
        setError("a conversa anterior não existe mais; uma nova foi criada");
        return;
      }
      if (!sessionId) return;
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (sessionRef.current !== sessionId) return;
      setMessages(hydrate(await api.listMessages(id, sessionId)));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStopping(false);
    }
  }

  async function resetConversation() {
    if (!instance) return;
    if (!window.confirm("Começar uma nova conversa? O histórico atual será deixado de lado.")) return;
    setError("");
    setMessages([]);
    setBusy(false);
    try {
      if (busyRef.current) await api.abortInstance(instance.id);
      await api.resetSession(instance.id);
      const { sessionId } = await api.ensureSession(instance.id);
      sessionRef.current = sessionId;
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function changeModel(next: ModelRef | undefined) {
    if (!instance) return;
    const previous = model;
    setModel(next);
    setError("");
    try {
      const res = await api.updateInstance(instance.id, { model: next ?? null });
      setInstance(res.instance);
    } catch (e) {
      setModel(previous);
      setError((e as Error).message);
    }
  }

  if (!instance) {
    return (
      <div className="page">
        <TopBar
          right={
            <Link to="/" className="btn ghost small">
              todas as instâncias
            </Link>
          }
        />
        <main className="narrow">
          {error ? <div className="banner error">{error}</div> : <p className="muted">abrindo a conversa…</p>}
        </main>
      </div>
    );
  }

  return (
    <div className="page chat-page" style={{ "--accent": instance.accent } as CSSProperties}>
      <header className="topbar chat-topbar">
        <Link
          to={`/i/${instance.id}`}
          className="brand chat-brand"
          title="Voltar ao painel"
          aria-label={`Voltar ao painel de ${instance.name}`}
        >
          <span className="brand-mark">←</span>
          <Avatar source={instance} size={30} />
          <span>{instance.name}</span>
        </Link>
        <div className="chat-tools">
          {connectors
            .filter(
              (connector) =>
                connector.enabled &&
                connector.status === "connected" &&
                !connectorNeedsAttention(connector),
            )
            .map((connector) => (
              <span className="chip" key={connector.alias}>
                {connector.name}
              </span>
            ))}
          <Link to={`/i/${instance.id}/conectores`} className="btn small ghost">
            conectores
          </Link>
          <ModelSelect providers={providers} value={model} onChange={(m) => void changeModel(m)} allowEmpty />
          <button type="button" className="btn small ghost" onClick={() => void resetConversation()}>
            <span className="chat-new-full">nova conversa</span>
            <span className="chat-new-short">nova</span>
          </button>
        </div>
      </header>

      <div className="messages">
        {loading ? <p className="muted center">carregando histórico…</p> : null}
        {!loading && messages.length === 0 ? (
          <div className="empty chat-empty">
            <p>
              Converse com <strong>{instance.name}</strong>. O prompt da instância já está ativo.
            </p>
          </div>
        ) : null}

        {messages.map((message) => (
          <div key={message.id} className={`msg ${message.role}`}>
            <div className="who">{message.role === "user" ? "você" : instance.name}</div>
            {message.blocks.map((block) =>
              block.kind === "text" ? (
                <div key={block.id} className="body">
                  <Markdown text={block.text} />
                </div>
              ) : (
                <div key={block.id} className="tool-line">
                  ▸ {toolOwner(block.tool, connectors) ? `${toolOwner(block.tool, connectors)} · ` : ""}
                  {block.tool}
                  {block.title ? ` — ${block.title}` : ""}
                  {block.status ? ` · ${block.status}` : ""}
                </div>
              ),
            )}
            {message.role === "assistant" && message.blocks.length === 0 && busy ? (
              <div className="body typing">…</div>
            ) : null}
          </div>
        ))}
        {busy ? <div className="working">● trabalhando…</div> : null}
        <div ref={endRef} />
      </div>

      {error ? <div className="banner error chat-error">{error}</div> : null}

      <div className="composer">
        <textarea
          value={draft}
          rows={2}
          placeholder={`mensagem para ${instance.name}…`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && busy) {
              e.preventDefault();
              void stop();
            } else if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {busy ? (
          <button
            type="button"
            className="btn danger"
            onClick={() => void stop()}
            disabled={stopping}
            title="interromper a tarefa atual (Esc)"
          >
            {stopping ? "parando…" : "■ parar"}
          </button>
        ) : null}
        <button className="btn primary" onClick={() => void send()} disabled={busy || !draft.trim()}>
          Enviar
        </button>
      </div>
    </div>
  );
}
