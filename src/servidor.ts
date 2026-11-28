import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import axios, { AxiosError } from "axios";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export const API_BASE_URL = (process.env.UAZAPI_BASE_URL ?? "").replace(/\/+$/, "");
export const API_TOKEN = process.env.UAZAPI_TOKEN || "";
const CHARACTER_LIMIT = 25000;

// Espacador global: a UAZAPI aceita 10 chamadas por segundo por instancia.
// Cada processo deste servidor atende uma instancia, entao uma fila simples basta.
const MIN_INTERVAL_MS = 110;
let nextSlot = 0;
// Teto da fila: acima de 5 s de espera a chamada é recusada, para uma rajada não segurar
// os envios por minutos nem fazer o cliente desistir e repetir um envio que ainda vai sair.
const MAX_ESPERA_FILA_MS = 5000;

async function waitSlot(): Promise<void> {
  const now = Date.now();
  const start = Math.max(now, nextSlot);
  if (start - now > MAX_ESPERA_FILA_MS) {
    throw new Error("fila de chamadas à UAZAPI cheia (mais de 5 s de espera). Nada foi enviado; tente de novo em alguns segundos.");
  }
  nextSlot = start + MIN_INTERVAL_MS;
  if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
}

const MAX_RETRY_AFTER_S = 10;

async function apiRequest<T>(
  endpoint: string,
  method: "GET" | "POST" = "GET",
  data?: unknown,
  params?: Record<string, unknown>
): Promise<T> {
  const send = async () => {
    await waitSlot();
    return axios({
      method,
      url: `${API_BASE_URL}/${endpoint}`,
      data,
      params,
      timeout: 30000,
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "token": API_TOKEN
      }
    });
  };
  try {
    const response = await send();
    return response.data;
  } catch (error) {
    // 429: espera o Retry-After (segundos, no maximo 10) e repete UMA vez.
    if (error instanceof AxiosError && error.response?.status === 429) {
      const raw = Number(error.response.headers?.["retry-after"]);
      const seconds = Number.isFinite(raw) && raw > 0 ? Math.min(raw, MAX_RETRY_AFTER_S) : 1;
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      const response = await send();
      return response.data;
    }
    throw error;
  }
}

// Remove, em qualquer nivel, chaves que carregam token ou segredo.
const SECRET_KEY = /token|secret|apikey|api_key|password|passwd|qrcode|paircode/i;

function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(k)) continue;
      out[k] = stripSecrets(v);
    }
    return out;
  }
  return value;
}

// Remove strings gigantes inuteis so para maquina (data URI, base64 enorme), em qualquer nivel.
function stripHeavy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripHeavy);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = stripHeavy(v);
    return out;
  }
  if (typeof value === "string" && (value.startsWith("data:") || value.length > 4000)) {
    return `[removido: ${value.length} caracteres]`;
  }
  return value;
}

function handleError(error: unknown): string {
  if (error instanceof AxiosError) {
    if (error.response) {
      const status = error.response.status;
      const body = error.response.data;
      const detail = typeof body === "object" && body?.error ? body.error : JSON.stringify(body);
      switch (status) {
        case 401:
          return `Erro 401: Token invalido ou expirado. Verifique UAZAPI_TOKEN. Detalhe: ${detail}`;
        case 404:
          return `Erro 404: Recurso nao encontrado. Detalhe: ${detail}`;
        case 429:
          return `Erro 429: Limite de requisicoes atingido. Aguarde antes de tentar novamente.`;
        default:
          return `Erro ${status}: ${detail}`;
      }
    }
    if (error.code === "ECONNABORTED") {
      return "Erro: Timeout na requisicao. Tente novamente.";
    }
    if (error.code === "ECONNREFUSED") {
      return `Erro: Nao foi possivel conectar a ${API_BASE_URL}. Verifique se o endpoint esta correto.`;
    }
  }
  return `Erro inesperado: ${error instanceof Error ? error.message : String(error)}`;
}

function truncateIfNeeded(text: string): string {
  if (text.length <= CHARACTER_LIMIT) return text;
  return text.slice(0, CHARACTER_LIMIT) + "\n\n[Resposta truncada. Use filtros ou paginacao para ver mais resultados.]";
}

export const VERSAO = "1.3.1";

/** Ferramentas que enviam, editam ou mudam estado no WhatsApp: somem com a chave de leitura. */
export const FERRAMENTAS_DE_ESCRITA: readonly string[] = Object.freeze([
  "uazapi_send_text",
  "uazapi_send_media",
  "uazapi_edit_message",
  "uazapi_mark_read",
  "uazapi_group_participants",
  "uazapi_history_sync"
]);

export interface OpcoesServidor {
  /** Só as ferramentas de leitura (chave só de leitura, para agentes que não podem enviar). */
  somenteLeitura?: boolean;
  /**
   * Servidor na VPS: o disco é do contêiner, não do cliente. uazapi_send_media recusa caminho
   * de arquivo local (senão ~/../../proc/self/environ mandaria o token para um número) e
   * uazapi_download_media devolve só o link, sem baixar nem gravar. O stdio do PC não liga.
   */
  hospedado?: boolean;
}

type ConfigFerramenta = { description?: string; inputSchema?: unknown } & Record<string, unknown>;

/**
 * No servidor hospedado, as descrições não podem prometer o disco do PC: uazapi_send_media
 * só aceita URL ou base64 e uazapi_download_media devolve só o link. O stdio não passa aqui.
 */
function ajustarParaHospedado(nome: string, config: ConfigFerramenta): ConfigFerramenta {
  if (nome === "uazapi_send_media") {
    return {
      ...config,
      description: `Envia midia (imagem, video, documento, audio, sticker) via WhatsApp usando a UAZAPI.

Servidor hospedado: file aceita só URL publica ou base64 (corpo do pedido até 20 MB, então mídia de uns 15 MB). Caminho de arquivo do PC não chega até aqui e volta erro.

Tipos suportados: image, video (MP4), videoplay, document, audio, myaudio, ptt, ptv, sticker.

Args:
  - number (string): ID do destinatario
  - type (string): Tipo de midia
  - file (string): URL ou base64
  - text (string, opcional): Legenda
  - docName (string, opcional): Nome do documento
  - viewOnce (boolean, opcional): Visualizacao unica
  - replyid (string, opcional): ID da mensagem para responder
  - mentions (string, opcional): Numeros para mencionar, separados por virgula
  - delay (number, opcional): Atraso em ms antes do envio
  - mimetype (string, opcional): MIME type do arquivo
  - readchat (boolean, opcional): Marca a conversa como lida apos o envio (padrao true)`,
      inputSchema: (config.inputSchema as z.AnyZodObject).extend({
        file: z.string().describe("URL ou base64 do arquivo (no servidor hospedado não há arquivo do PC)")
      })
    };
  }
  if (nome === "uazapi_download_media") {
    return {
      ...config,
      description: `Gera o link da midia (audio, imagem, video ou documento) de uma mensagem.

Pede a UAZAPI que gere o link na hora (endpoint message/download). Servidor hospedado: não baixa nem grava o arquivo; devolve o link para quem chamou baixar. Use quando o fileURL vier vazio em uazapi_find_messages. Nao envia nada ao WhatsApp.

Args:
  - messageid (string): ID da mensagem com midia
  - nome (string, opcional): ignorado no servidor hospedado

Returns:
  JSON com: mimetype e fileURL`
    };
  }
  return config;
}

/**
 * Cria um servidor MCP novo com as ferramentas da UAZAPI. O espaçador de 10 chamadas por
 * segundo fica no módulo, então vale para todos os servidores do mesmo processo.
 */
export function criarServidor(opcoes: OpcoesServidor = {}): McpServer {
  const mcp = new McpServer({
    name: "uazapi-mcp-server",
    version: VERSAO
  });

  // Ponto único de registro: no modo leitura, as ferramentas de escrita nem chegam ao servidor.
  const server = {
    registerTool: ((nome: string, config: unknown, cb: unknown) => {
      if (opcoes.somenteLeitura && FERRAMENTAS_DE_ESCRITA.includes(nome)) return undefined;
      if (opcoes.hospedado) config = ajustarParaHospedado(nome, config as ConfigFerramenta);
      return (mcp.registerTool as (n: string, c: unknown, f: unknown) => unknown)(nome, config, cb);
    }) as McpServer["registerTool"]
  };

  // ─── 1. Instance Status ───

  server.registerTool(
    "uazapi_instance_status",
    {
      title: "Status da Instancia UAZAPI",
      description: `Verifica o status atual da instancia WhatsApp conectada na UAZAPI.

Retorna informacoes sobre:
- Estado da conexao (disconnected, connecting, connected)
- Dados do perfil (nome, foto, plataforma)
- Detalhes da ultima desconexao
- Campos secretos (token, qrcode, paircode, chaves de API) sao removidos da saida

Use esta ferramenta para verificar se a instancia esta online antes de enviar mensagens.

Returns:
  JSON com campos: instance (objeto com dados da instancia) e status (objeto com connected, loggedIn, jid).`,
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async () => {
      try {
        const data = await apiRequest<unknown>("instance/status");
        const text = truncateIfNeeded(JSON.stringify(stripSecrets(data), null, 2));
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 2. Send Text ───

  const SendTextSchema = z.object({
    number: z.string()
      .describe("ID do destinatario. Telefone (5511999999999), grupo (@g.us) ou canal (@newsletter)"),
    text: z.string()
      .min(1)
      .describe("Texto da mensagem. Aceita placeholders como {{name}}"),
    linkPreview: z.boolean()
      .optional()
      .describe("Ativar preview de links encontrados no texto"),
    replyid: z.string()
      .optional()
      .describe("ID de uma mensagem para responder"),
    mentions: z.string()
      .optional()
      .describe("Numeros para mencionar, separados por virgula (ex: 5511999999999,5511888888888)"),
    delay: z.number()
      .int()
      .optional()
      .describe("Atraso em milissegundos antes do envio (mostra 'Digitando...')"),
    readchat: z.boolean()
      .optional()
      .describe("Marcar a conversa como lida apos o envio (padrao true; false deixa como nao lida)")
  });

  server.registerTool(
    "uazapi_send_text",
    {
      title: "Enviar Mensagem de Texto",
      description: `Envia uma mensagem de texto via WhatsApp usando a UAZAPI.

Suporta envio para:
- Contatos individuais: numero no formato internacional (ex: 5511999999999)
- Grupos: ID do grupo (ex: 120363000000000000@g.us)
- Canais/Newsletters: JID do canal (ex: 120363123456789012@newsletter)

Recursos:
- Preview de links automatico ou personalizado
- Responder a mensagem especifica (replyid)
- Mencionar participantes em grupos
- Delay com indicador "Digitando..."

Args:
  - number (string): ID do destinatario
  - text (string): Texto da mensagem
  - linkPreview (boolean, opcional): Ativar preview de links
  - replyid (string, opcional): ID da mensagem para responder
  - mentions (string, opcional): Numeros para mencionar
  - delay (number, opcional): Atraso em ms antes do envio
  - readchat (boolean, opcional): Marca a conversa como lida apos o envio (padrao true)`,
      inputSchema: SendTextSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const body: Record<string, unknown> = {
          number: params.number,
          text: params.text
        };
        if (params.linkPreview !== undefined) body.linkPreview = params.linkPreview;
        if (params.replyid) body.replyid = params.replyid;
        if (params.mentions) body.mentions = params.mentions;
        if (params.delay !== undefined) body.delay = params.delay;
        // Responder pelo agente ja marca a conversa como lida (readchat: false deixa como nao lida).
        body.readchat = params.readchat ?? true;

        const data = await apiRequest<unknown>("send/text", "POST", body);
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 3. Send Media ───

  const SendMediaSchema = z.object({
    number: z.string()
      .describe("ID do destinatario. Telefone, grupo (@g.us) ou canal (@newsletter)"),
    type: z.enum(["image", "video", "videoplay", "document", "audio", "myaudio", "ptt", "ptv", "sticker"])
      .describe("Tipo de midia a enviar"),
    file: z.string()
      .describe("URL, base64 ou caminho de arquivo local (ex: C:/Users/.../proposta.pdf)"),
    text: z.string()
      .optional()
      .describe("Legenda/caption da midia (aceita placeholders)"),
    docName: z.string()
      .optional()
      .describe("Nome personalizado para documentos (ex: Contrato.pdf)"),
    viewOnce: z.boolean()
      .optional()
      .describe("Enviar como visualizacao unica (suporta image, video, audio, ptt)"),
    replyid: z.string()
      .optional()
      .describe("ID de uma mensagem para responder"),
    mentions: z.string()
      .optional()
      .describe("Numeros para mencionar, separados por virgula (ex: 5511999999999,5511888888888)"),
    delay: z.number()
      .int()
      .optional()
      .describe("Atraso em milissegundos antes do envio (mostra 'Digitando...' ou 'Gravando audio...')"),
    mimetype: z.string()
      .optional()
      .describe("MIME type do arquivo (opcional, a API detecta sozinha; ex: application/pdf)"),
    readchat: z.boolean()
      .optional()
      .describe("Marcar a conversa como lida apos o envio (padrao true; false deixa como nao lida)")
  });

  server.registerTool(
    "uazapi_send_media",
    {
      title: "Enviar Midia",
      description: `Envia midia (imagem, video, documento, audio, sticker) via WhatsApp usando a UAZAPI.

Tipos suportados:
- image: Imagens (JPG preferencialmente)
- video: Videos (apenas MP4)
- videoplay: Video com autoplay/loop
- document: Documentos (PDF, DOCX, XLSX, etc.)
- audio: Audio comum (MP3, OGG)
- myaudio / ptt: Mensagem de voz
- ptv: Mensagem de video
- sticker: Figurinha

Args:
  - number (string): ID do destinatario
  - type (string): Tipo de midia
  - file (string): URL, base64 ou caminho de arquivo local; o caminho local e lido e enviado em base64
  - text (string, opcional): Legenda
  - docName (string, opcional): Nome do documento (com caminho local, o padrao e o nome do arquivo)
  - viewOnce (boolean, opcional): Visualizacao unica
  - replyid (string, opcional): ID da mensagem para responder
  - mentions (string, opcional): Numeros para mencionar, separados por virgula
  - delay (number, opcional): Atraso em ms antes do envio
  - mimetype (string, opcional): MIME type do arquivo
  - readchat (boolean, opcional): Marca a conversa como lida apos o envio (padrao true)`,
      inputSchema: SendMediaSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        let file = params.file;
        let docName = params.docName;
        // Caminho local (C:\..., C:/... ou ~/...): le o arquivo e manda em base64.
        // Barra inicial sozinha nao conta: base64 de JPEG comeca com "/9j/".
        if (/^([a-zA-Z]:[\\/]|~[\\/])/.test(file)) {
          if (opcoes.hospedado) {
            return { content: [{ type: "text" as const, text: "Erro: caminho de arquivo local não funciona no servidor hospedado. Envie URL ou base64 em file." }] };
          }
          const local = file.startsWith("~") ? path.join(os.homedir(), file.slice(2)) : file;
          let buf: Buffer;
          try {
            buf = await fs.readFile(local);
          } catch {
            return { content: [{ type: "text" as const, text: `Erro: arquivo local nao encontrado: ${local}` }] };
          }
          if (buf.length > 20 * 1024 * 1024) {
            return { content: [{ type: "text" as const, text: `Erro: arquivo com ${buf.length} bytes passa do limite de 20 MB da UAZAPI` }] };
          }
          file = buf.toString("base64");
          if (!docName && params.type === "document") docName = path.basename(local);
        }

        const body: Record<string, unknown> = {
          number: params.number,
          type: params.type,
          file
        };
        if (params.text) body.text = params.text;
        if (docName) body.docName = docName;
        if (params.viewOnce !== undefined) body.viewOnce = params.viewOnce;
        if (params.replyid) body.replyid = params.replyid;
        if (params.mentions) body.mentions = params.mentions;
        if (params.delay !== undefined) body.delay = params.delay;
        if (params.mimetype) body.mimetype = params.mimetype;
        body.readchat = params.readchat ?? true;

        const data = await apiRequest<unknown>("send/media", "POST", body);
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 4. Find Messages ───

  const FindMessagesSchema = z.object({
    chatid: z.string()
      .optional()
      .describe("ID do chat (ex: 5511999999999@s.whatsapp.net ou 120363...@g.us)"),
    id: z.string()
      .optional()
      .describe("ID especifico de uma mensagem para busca exata"),
    messageType: z.string()
      .optional()
      .describe("Tipo da mensagem. Use 'call' (sozinho, com limit e offset) para o historico de ligacoes, ou 'GroupStatusMessage' (sem chatid) para Status de grupo"),
    track_source: z.string()
      .optional()
      .describe("Origem de rastreamento (ex: chatwoot)"),
    track_id: z.string()
      .optional()
      .describe("ID de rastreamento"),
    limit: z.number()
      .int()
      .min(1)
      .max(1000)
      .default(20)
      .describe("Numero maximo de mensagens (padrao 20, max 1000; para muitas, pagine com nextOffset)"),
    offset: z.number()
      .int()
      .min(0)
      .default(0)
      .describe("Deslocamento para paginacao")
  });

  server.registerTool(
    "uazapi_find_messages",
    {
      title: "Buscar Mensagens",
      description: `Busca mensagens em um chat do WhatsApp com filtros.

Modos de busca:
1. Por chat: Use chatid para mensagens de uma conversa especifica
2. Por ID: Use id para encontrar uma mensagem exata
3. Por rastreamento: Use track_source e track_id
4. Por tipo: messageType "call" (sozinho, com limit e offset) lista o historico de ligacoes;
   messageType "GroupStatusMessage" (sem chatid) lista Status de grupo
5. Status dos contatos: chatid "status@broadcast" traz os Status recebidos (ficam 24 horas;
   a midia se baixa pelo uazapi_download_media)

A UAZAPI guarda mensagens por no maximo 7 dias. Para historico antigo use uazapi_history_sync.
Resultados ordenados por data (mais recentes primeiro).

Args:
  - chatid (string, opcional): ID do chat para filtrar
  - id (string, opcional): ID especifico da mensagem
  - messageType (string, opcional): Tipo da mensagem (call, GroupStatusMessage)
  - track_source (string, opcional): Origem do rastreamento
  - track_id (string, opcional): ID de rastreamento
  - limit (number): Maximo de mensagens (padrao 20, max 1000)
  - offset (number): Deslocamento para paginacao

Returns:
  JSON com: returnedMessages, messages[], limit, offset, nextOffset, hasMore`,
      inputSchema: FindMessagesSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const body: Record<string, unknown> = {
          limit: params.limit,
          offset: params.offset
        };
        if (params.chatid) body.chatid = params.chatid;
        if (params.id) body.id = params.id;
        if (params.messageType) body.messageType = params.messageType;
        if (params.track_source) body.track_source = params.track_source;
        if (params.track_id) body.track_id = params.track_id;

        const data = await apiRequest<unknown>("message/find", "POST", body);
        const text = truncateIfNeeded(JSON.stringify(data, null, 2));
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 5. Find Chats ───

  const FindChatsSchema = z.object({
    operator: z.enum(["AND", "OR"])
      .default("AND")
      .describe("Operador logico entre os filtros"),
    sort: z.string()
      .default("-wa_lastMsgTimestamp")
      .describe("Campo para ordenacao (+/-campo). Ex: -wa_lastMsgTimestamp"),
    limit: z.number()
      .int()
      .min(1)
      .max(200)
      .default(20)
      .describe("Quantidade maxima de resultados (padrao 20; max 200 no modo compacto, 100 no completo)"),
    offset: z.number()
      .int()
      .min(0)
      .default(0)
      .describe("Deslocamento para paginacao"),
    wa_isGroup: z.boolean()
      .optional()
      .describe("Filtrar apenas grupos (true) ou apenas conversas individuais (false)"),
    wa_contactName: z.string()
      .optional()
      .describe("Filtrar por nome do contato (suporta operadores: ~ contem, !~ nao contem)"),
    wa_name: z.string()
      .optional()
      .describe("Filtrar por nome do chat"),
    wa_label: z.string()
      .optional()
      .describe("ID da label/etiqueta aplicada ao chat"),
    wa_archived: z.boolean()
      .optional()
      .describe("Filtrar chats arquivados"),
    wa_isPinned: z.boolean()
      .optional()
      .describe("Filtrar chats fixados"),
    lead_status: z.string()
      .optional()
      .describe("Filtrar por status do lead (suporta operadores como ~novo)"),
    wa_unreadCount: z.string()
      .optional()
      .describe("Mensagens nao lidas, com operador (ex: '>0' traz as conversas com nao lidas)"),
    lead_awaitingReply: z.boolean()
      .optional()
      .describe("true: conversas em que o contato espera resposta; false: as que nao esperam"),
    wa_chatid: z.string()
      .optional()
      .describe("ID exato do chat (ex: 5511999999999@s.whatsapp.net)"),
    lead_tag: z.string()
      .optional()
      .describe("Chats que tenham exatamente esta tag em lead_tags"),
    wa_isBlocked: z.boolean()
      .optional()
      .describe("Filtrar contatos bloqueados (true) ou nao bloqueados (false)"),
    compact: z.boolean()
      .default(true)
      .describe("Resposta compacta (padrao true): so identidade, nomes, previa, flags, nao lidas e ultima mensagem. No modo compacto o limite maximo da API e 200")
  });

  server.registerTool(
    "uazapi_find_chats",
    {
      title: "Buscar Chats",
      description: `Busca e lista conversas do WhatsApp com filtros avancados.

Operadores de filtro em campos string:
- ~ : contem (LIKE)
- !~ : nao contem (NOT LIKE)
- != : diferente
- >= / > / <= / < : comparacoes
- Sem operador: contem (LIKE)

Args:
  - operator (AND/OR): Operador logico entre filtros
  - sort (string): Ordenacao (+/-campo)
  - limit (number): Max resultados (padrao 20)
  - offset (number): Paginacao
  - wa_isGroup (boolean, opcional): Filtrar grupos
  - wa_contactName (string, opcional): Nome do contato
  - wa_name (string, opcional): Nome do chat
  - wa_label (string, opcional): ID da etiqueta
  - wa_archived (boolean, opcional): Arquivados
  - wa_isPinned (boolean, opcional): Fixados
  - lead_status (string, opcional): Status do lead
  - wa_unreadCount (string, opcional): Nao lidas com operador (ex: ">0")
  - lead_awaitingReply (boolean, opcional): Contato aguardando resposta
  - wa_chatid (string, opcional): ID exato do chat
  - lead_tag (string, opcional): Tag exata do lead
  - wa_isBlocked (boolean, opcional): Bloqueados
  - compact (boolean): Resposta compacta (padrao true; false traz o formato completo, bem maior)

Returns:
  JSON com: chats[], totalChatsStats, pagination (totalRecords, limit, offset, hasMore, nextOffset)`,
      inputSchema: FindChatsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const body: Record<string, unknown> = {
          operator: params.operator,
          sort: params.sort,
          limit: params.limit,
          offset: params.offset
        };
        if (params.wa_isGroup !== undefined) body.wa_isGroup = params.wa_isGroup;
        if (params.wa_contactName) body.wa_contactName = params.wa_contactName;
        if (params.wa_name) body.wa_name = params.wa_name;
        if (params.wa_label) body.wa_label = params.wa_label;
        if (params.wa_archived !== undefined) body.wa_archived = params.wa_archived;
        if (params.wa_isPinned !== undefined) body.wa_isPinned = params.wa_isPinned;
        if (params.lead_status) body.lead_status = params.lead_status;
        if (params.wa_unreadCount) body.wa_unreadCount = params.wa_unreadCount;
        if (params.lead_awaitingReply !== undefined) body.lead_awaitingReply = params.lead_awaitingReply;
        if (params.wa_chatid) body.wa_chatid = params.wa_chatid;
        if (params.lead_tag) body.lead_tag = params.lead_tag;
        if (params.wa_isBlocked !== undefined) body.wa_isBlocked = params.wa_isBlocked;
        body.compact = params.compact;
        if (!params.compact && params.limit > 100) body.limit = 100;

        const data = await apiRequest<unknown>("chat/find", "POST", body);
        const text = truncateIfNeeded(JSON.stringify(data, null, 2));
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 6. List Contacts ───

  const ListContactsSchema = z.object({
    limit: z.number()
      .int()
      .min(1)
      .max(1000)
      .default(100)
      .describe("Quantidade maxima de contatos por pagina (padrao 100, max 1000)"),
    offset: z.number()
      .int()
      .min(0)
      .default(0)
      .describe("Deslocamento para paginacao"),
    contactScope: z.enum(["address_book", "outside_address_book", "all"])
      .default("address_book")
      .describe("address_book (agenda do celular, padrao), outside_address_book (fora da agenda) ou all (todos os conhecidos)")
  });

  server.registerTool(
    "uazapi_list_contacts",
    {
      title: "Listar Contatos",
      description: `Lista contatos do WhatsApp com paginacao.

Por padrao retorna contatos salvos na agenda do celular que possuem WhatsApp.

Args:
  - limit (number): Maximo de contatos por pagina (padrao 100, max 1000)
  - offset (number): Deslocamento para paginacao
  - contactScope (string): address_book (padrao), outside_address_book ou all

Returns:
  JSON com: contacts[] (jid, contact_name, contact_FirstName), totalDeviceContacts, pagination`,
      inputSchema: ListContactsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const data = await apiRequest<unknown>("contacts/list", "POST", {
          limit: params.limit,
          offset: params.offset,
          contactScope: params.contactScope
        });
        const text = truncateIfNeeded(JSON.stringify(data, null, 2));
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 7. List Groups ───

  const ListGroupsSchema = z.object({
    limit: z.number()
      .int()
      .min(1)
      .max(1000)
      .default(50)
      .describe("Quantidade maxima de grupos por pagina (padrao 50, max 1000)"),
    offset: z.number()
      .int()
      .min(0)
      .default(0)
      .describe("Deslocamento para paginacao"),
    search: z.string()
      .optional()
      .describe("Texto para filtrar grupos por nome ou JID"),
    force: z.boolean()
      .default(false)
      .describe("Forcar atualizacao do cache de grupos"),
    noParticipants: z.boolean()
      .default(false)
      .describe("Omitir lista de participantes (otimiza resposta)")
  });

  server.registerTool(
    "uazapi_list_groups",
    {
      title: "Listar Grupos",
      description: `Lista todos os grupos do WhatsApp com filtros e paginacao.

Args:
  - limit (number): Max grupos por pagina (padrao 50)
  - offset (number): Paginacao
  - search (string, opcional): Filtrar por nome/JID
  - force (boolean): Forcar atualizacao do cache
  - noParticipants (boolean): Omitir participantes

Returns:
  JSON com: groups[] e pagination (totalRecords, limit, offset)`,
      inputSchema: ListGroupsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const body: Record<string, unknown> = {
          limit: params.limit,
          offset: params.offset,
          force: params.force,
          noParticipants: params.noParticipants
        };
        if (params.search) body.search = params.search;

        const data = await apiRequest<unknown>("group/list", "POST", body);
        const text = truncateIfNeeded(JSON.stringify(data, null, 2));
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 8. Group Info ───

  const GroupInfoSchema = z.object({
    groupjid: z.string()
      .describe("JID do grupo (ex: 120363000000000000@g.us)"),
    getInviteLink: z.boolean()
      .default(false)
      .describe("Incluir link de convite do grupo"),
    getRequestsParticipants: z.boolean()
      .default(false)
      .describe("Incluir solicitacoes pendentes de participacao"),
    force: z.boolean()
      .default(false)
      .describe("Forcar atualizacao ignorando cache")
  });

  server.registerTool(
    "uazapi_group_info",
    {
      title: "Informacoes do Grupo",
      description: `Obtem informacoes detalhadas de um grupo do WhatsApp.

Retorna:
- Nome, descricao e foto do grupo
- Lista de participantes e admins
- Configuracoes (anuncio, bloqueado)
- Link de convite (opcional)
- Solicitacoes pendentes (opcional)

Args:
  - groupjid (string): JID do grupo (ex: 120363000000000000@g.us)
  - getInviteLink (boolean): Incluir link de convite
  - getRequestsParticipants (boolean): Incluir solicitacoes pendentes
  - force (boolean): Ignorar cache`,
      inputSchema: GroupInfoSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const data = await apiRequest<unknown>("group/info", "POST", {
          groupjid: params.groupjid,
          getInviteLink: params.getInviteLink,
          getRequestsParticipants: params.getRequestsParticipants,
          force: params.force
        });
        const text = truncateIfNeeded(JSON.stringify(data, null, 2));
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 9. Download Media ───

  const MEDIA_DIR = path.join(os.tmpdir(), "uazapi-midia");
  const MAX_MEDIA_BYTES = 50 * 1024 * 1024;

  const EXT_BY_MIME: Record<string, string> = {
    "audio/ogg": "ogg",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/wav": "wav",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/3gpp": "3gp",
    "application/pdf": "pdf",
    "application/msword": "doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.ms-excel": "xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.ms-powerpoint": "ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "text/plain": "txt",
    "text/csv": "csv",
    "application/zip": "zip"
  };

  function mediaExtension(mimetype: string, fileURL: string): string {
    const base = mimetype.split(";")[0].trim().toLowerCase();
    if (EXT_BY_MIME[base]) return EXT_BY_MIME[base];
    try {
      const fromUrl = path.extname(new URL(fileURL).pathname).slice(1).toLowerCase();
      if (/^[a-z0-9]{1,5}$/.test(fromUrl)) return fromUrl;
    } catch {
      // URL invalida: cai no padrao abaixo
    }
    return "bin";
  }

  function safeFilePart(value: string): string {
    return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  }

  const DownloadMediaSchema = z.object({
    messageid: z.string()
      .min(1)
      .describe("ID da mensagem com midia (campo messageid ou id retornado por uazapi_find_messages)"),
    nome: z.string()
      .optional()
      .describe("Prefixo opcional do nome do arquivo (ex: tulio-0210-1222)")
  });

  server.registerTool(
    "uazapi_download_media",
    {
      title: "Baixar Midia de Mensagem",
      description: `Baixa a midia (audio, imagem, video ou documento) de uma mensagem e salva num arquivo local.

Pede a UAZAPI que gere o link da midia na hora (endpoint message/download), baixa o arquivo
e grava na pasta temporaria uazapi-midia. Use quando o fileURL vier vazio em uazapi_find_messages.
Nao envia nada ao WhatsApp.

Args:
  - messageid (string): ID da mensagem com midia
  - nome (string, opcional): prefixo do nome do arquivo

Returns:
  JSON com: arquivo (caminho local com barras normais), mimetype, bytes, fileURL`,
      inputSchema: DownloadMediaSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const data = await apiRequest<{ fileURL?: string; mimetype?: string }>("message/download", "POST", {
          id: params.messageid
        });
        const fileURL = data?.fileURL;
        if (!fileURL) {
          const text = truncateIfNeeded(`A UAZAPI nao devolveu link para esta mensagem. Resposta: ${JSON.stringify(data)}`);
          return { content: [{ type: "text" as const, text }] };
        }

        if (opcoes.hospedado) {
          // O arquivo ficaria no disco do contêiner, fora do alcance do cliente: só o link.
          const text = JSON.stringify({ mimetype: data.mimetype || "", fileURL }, null, 2);
          return { content: [{ type: "text" as const, text }] };
        }

        const response = await axios.get<ArrayBuffer>(fileURL, {
          responseType: "arraybuffer",
          timeout: 120000,
          maxContentLength: MAX_MEDIA_BYTES
        });
        const buffer = Buffer.from(response.data);
        const mimetype = data.mimetype || String(response.headers["content-type"] || "");
        const prefix = params.nome ? `${safeFilePart(params.nome)}-` : "";
        const fileName = `${prefix}${safeFilePart(params.messageid)}.${mediaExtension(mimetype, fileURL)}`;

        await fs.mkdir(MEDIA_DIR, { recursive: true });
        const filePath = path.join(MEDIA_DIR, fileName);
        await fs.writeFile(filePath, buffer);

        const text = JSON.stringify({
          arquivo: filePath.replace(/\\/g, "/"),
          mimetype,
          bytes: buffer.length,
          fileURL
        }, null, 2);
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 10. Mark Read ───

  const MarkReadSchema = z.object({
    number: z.string()
      .min(1)
      .describe("ID do chat: [numero]@s.whatsapp.net para contatos ou [id]@g.us para grupos"),
    read: z.boolean()
      .default(true)
      .describe("true marca como lida (padrao); false marca como nao lida")
  });

  server.registerTool(
    "uazapi_mark_read",
    {
      title: "Marcar Conversa como Lida",
      description: `Marca uma conversa do WhatsApp como lida (ou nao lida).

Quando marcada como lida, o contador de nao lidas zera e o remetente pode receber a confirmacao de leitura (se ativada no celular). Nao envia mensagem.

Args:
  - number (string): ID do chat (ex: 5511999999999@s.whatsapp.net)
  - read (boolean): true lida (padrao), false nao lida`,
      inputSchema: MarkReadSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const data = await apiRequest<unknown>("chat/read", "POST", {
          number: params.number,
          read: params.read
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 11. Check Numbers ───

  const CheckNumbersSchema = z.object({
    numbers: z.array(z.string().min(1))
      .min(1)
      .max(200)
      .describe("Lista de numeros (ex: 5511999999999) ou IDs de grupo (@g.us) para conferir")
  });

  server.registerTool(
    "uazapi_check_numbers",
    {
      title: "Verificar Numeros no WhatsApp",
      description: `Confere se numeros tem conta no WhatsApp. Somente leitura, nao envia nada.

Args:
  - numbers (string[]): Numeros no formato internacional ou IDs de grupo

Returns:
  Lista com, para cada item: query, jid, lid, isInWhatsapp, verifiedName, groupName, error`,
      inputSchema: CheckNumbersSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const data = await apiRequest<unknown>("chat/check", "POST", { numbers: params.numbers });
        const text = truncateIfNeeded(JSON.stringify(data, null, 2));
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 12. Chat Details ───

  const ChatDetailsSchema = z.object({
    number: z.string()
      .min(1)
      .describe("Numero do telefone ou ID do chat/grupo (ex: 5511999999999@s.whatsapp.net)"),
    preview: z.boolean()
      .default(true)
      .describe("true (padrao) pede a foto em tamanho menor; false pede a original")
  });

  server.registerTool(
    "uazapi_chat_details",
    {
      title: "Detalhes do Chat",
      description: `Retorna os detalhes de um chat: nomes conhecidos, telefone, foto (URL), estado (arquivado, bloqueado), dados de lead, nome comercial e grupos em comum. Somente leitura.

Campos gigantes (data URI, base64 enorme) sao removidos da saida.

Args:
  - number (string): Numero ou ID do chat
  - preview (boolean): Foto em tamanho menor (padrao true)`,
      inputSchema: ChatDetailsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const data = await apiRequest<unknown>("chat/details", "POST", {
          number: params.number,
          preview: params.preview
        });
        const text = truncateIfNeeded(JSON.stringify(stripHeavy(data), null, 2));
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 13. History Sync ───

  const HistorySyncSchema = z.object({
    number: z.string()
      .min(1)
      .describe("JID completo do chat (ex: 5511999999999@s.whatsapp.net)"),
    count: z.number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Quantidade desejada de mensagens (1 a 100; padrao da API 50)"),
    messageid: z.string()
      .optional()
      .describe("ID da mensagem de referencia: busca mensagens mais antigas que ela. Sem isso usa a mais antiga conhecida do chat")
  });

  server.registerTool(
    "uazapi_history_sync",
    {
      title: "Pedir Historico ao Celular",
      description: `Pede ao WhatsApp (celular) mensagens antigas de um chat, para tras a partir de uma mensagem de referencia.

ASSINCRONO: a resposta traz so o request_id do pedido. As mensagens chegam DEPOIS (ate cerca de 2 minutos) e ficam salvas; releia com uazapi_find_messages no mesmo chatid. A recuperacao pode so acontecer depois de abrir o WhatsApp no celular ou deixa-lo ativo em segundo plano. Nao envia nada ao contato.

Args:
  - number (string): JID do chat
  - count (number, opcional): ate 100
  - messageid (string, opcional): mensagem de referencia (traz as anteriores a ela)`,
      inputSchema: HistorySyncSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const body: Record<string, unknown> = { number: params.number };
        if (params.count !== undefined) body.count = params.count;
        if (params.messageid) body.messageid = params.messageid;
        const data = await apiRequest<unknown>("message/history-sync", "POST", body);
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 14. Edit Message ───

  const EditMessageSchema = z.object({
    id: z.string()
      .min(1)
      .describe("ID da mensagem enviada pela instancia (id completo ou so o messageid)"),
    text: z.string()
      .min(1)
      .describe("Novo texto da mensagem")
  });

  server.registerTool(
    "uazapi_edit_message",
    {
      title: "Editar Mensagem Enviada",
      description: `Edita o texto de uma mensagem ja enviada pela propria instancia (edicao nativa do WhatsApp). O contato ve a mensagem alterada.

So funciona em mensagem enviada pela instancia, dentro do prazo que o WhatsApp permite para editar.

Args:
  - id (string): ID da mensagem (id completo ou messageid)
  - text (string): Novo texto`,
      inputSchema: EditMessageSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const data = await apiRequest<unknown>("message/edit", "POST", {
          id: params.id,
          text: params.text
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  // ─── 15. Group Participants ───

  const GroupParticipantsSchema = z.object({
    groupjid: z.string()
      .regex(/@g\.us$/, "groupjid precisa terminar em @g.us")
      .describe("JID do grupo (ex: 120363000000000000@g.us)"),
    action: z.enum(["add", "remove", "promote", "demote", "approve", "reject"])
      .describe("add/remove: entrar ou sair; promote/demote: admin; approve/reject: pedidos de entrada"),
    participants: z.array(z.string().min(1))
      .min(1)
      .describe("Numeros com DDI, sem + e sem espacos (ex: 5511999999999), ou JIDs")
  });

  server.registerTool(
    "uazapi_group_participants",
    {
      title: "Gerenciar Participantes do Grupo",
      description: `Adiciona, remove, promove ou rebaixa participantes de um grupo, e aprova ou recusa pedidos de entrada (endpoint group/updateParticipants). Os membros do grupo veem a alteracao.

A instancia precisa ser admin do grupo. No add, quem a privacidade bloqueia volta com Error 403 e um AddRequest (Code e Expiration) para mandar convite individual; Error 0 e sucesso.

Args:
  - groupjid (string): JID do grupo (@g.us)
  - action (string): add, remove, promote, demote, approve ou reject
  - participants (string[]): numeros com DDI ou JIDs`,
      inputSchema: GroupParticipantsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params) => {
      try {
        const data = await apiRequest<{ groupUpdated?: unknown; needs_refresh?: unknown }>("group/updateParticipants", "POST", {
          groupjid: params.groupjid,
          action: params.action,
          participants: params.participants
        });
        // So o resultado por participante: o objeto do grupo inteiro e grande e ja sai no uazapi_group_info.
        const text = JSON.stringify({ groupUpdated: data?.groupUpdated, needs_refresh: data?.needs_refresh }, null, 2);
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleError(error) }] };
      }
    }
  );

  return mcp;
}
