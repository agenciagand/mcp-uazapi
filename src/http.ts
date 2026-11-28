#!/usr/bin/env node

import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { API_BASE_URL, API_TOKEN, criarServidor, VERSAO } from "./servidor.js";

// 20 MB: mídia em base64 de até uns 15 MB cabe no corpo do pedido JSON-RPC.
const LIMITE_CORPO = 20 * 1024 * 1024;
const TAMANHO_MINIMO_CHAVE = 32;

type Acesso = "completo" | "leitura";

function jsonRpcErro(code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null });
}

function responder(res: http.ServerResponse, status: number, corpo: string, tipo = "application/json", extra: http.OutgoingHttpHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": `${tipo}; charset=utf-8`, ...extra });
  res.end(corpo);
}

/** Resumo SHA-256: os dois lados ficam com 32 bytes, e o timingSafeEqual não depende do tamanho da chave enviada. */
function resumo(texto: string): Buffer {
  return createHash("sha256").update(texto, "utf8").digest();
}

/** Diz qual chave casou. As duas comparações rodam sempre, para o tempo não revelar qual chave existe. */
function acessoDaChave(authorization: string | undefined, completa: Buffer, leitura: Buffer | null): Acesso | null {
  const m = /^Bearer (\S+)$/.exec(authorization ?? "");
  if (!m) return null;
  const enviada = resumo(m[1]);
  const ehCompleta = timingSafeEqual(enviada, completa);
  const ehLeitura = leitura !== null && timingSafeEqual(enviada, leitura);
  if (ehCompleta) return "completo";
  if (ehLeitura) return "leitura";
  return null;
}

/** Lê o corpo até o fim. Passou do limite: para de guardar, mas continua lendo para poder responder 413. */
function lerCorpo(req: http.IncomingMessage): Promise<Buffer | null> {
  return new Promise((ok, falha) => {
    const partes: Buffer[] = [];
    let total = 0;
    let excedeu = false;
    req.on("data", (parte: Buffer) => {
      total += parte.length;
      if (total > LIMITE_CORPO) {
        excedeu = true;
        partes.length = 0;
        return;
      }
      partes.push(parte);
    });
    req.on("end", () => ok(excedeu ? null : Buffer.concat(partes)));
    req.on("error", falha);
  });
}

async function atenderMcp(req: http.IncomingMessage, res: http.ServerResponse, completa: Buffer, leitura: Buffer | null) {
  // A chave é conferida antes de ler o corpo.
  const acesso = acessoDaChave(req.headers.authorization, completa, leitura);
  if (acesso === null) {
    req.resume();
    responder(res, 401, jsonRpcErro(-32001, "Não autorizado"));
    return;
  }

  let corpo: unknown = undefined;
  if (req.method === "POST") {
    // Lê até o fim mesmo acima do limite (descartando o excesso): responder no meio do envio faz o cliente ver conexão cortada em vez de 413.
    const bruto = await lerCorpo(req);
    if (bruto === null) {
      responder(res, 413, jsonRpcErro(-32600, "Corpo maior que 20 MB"), "application/json", { Connection: "close" });
      return;
    }
    try {
      corpo = JSON.parse(bruto.toString("utf8"));
    } catch {
      responder(res, 400, jsonRpcErro(-32700, "Parse error"));
      return;
    }
  }

  // Sem sessão: servidor e transporte novos a cada requisição, fechados quando a resposta fecha.
  const servidor = criarServidor({ somenteLeitura: acesso === "leitura", hospedado: true });
  const transporte = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transporte.close().catch(() => {});
    servidor.close().catch(() => {});
  });
  await servidor.connect(transporte);
  await transporte.handleRequest(req, res, corpo);
}

/** Confere uma chave do ambiente. Devolve a mensagem de erro, ou null se está boa. */
function problemaNaChave(nome: string, valor: string): string | null {
  if (valor.length < TAMANHO_MINIMO_CHAVE) {
    return `${nome} com menos de ${TAMANHO_MINIMO_CHAVE} caracteres: o servidor não sobe com chave fraca.`;
  }
  if (/\s/.test(valor)) {
    return `${nome} com espaço ou quebra de linha (colada com sobra?): o servidor não sobe, porque nenhum pedido casaria com a chave.`;
  }
  return null;
}

function sair(mensagem: string): never {
  console.error(mensagem);
  process.exit(1);
}

async function main() {
  if (!API_BASE_URL) sair("UAZAPI_BASE_URL ausente: o servidor não sobe sem o endereço da sua UAZAPI.");
  if (!API_TOKEN) sair("UAZAPI_TOKEN ausente: o servidor não sobe sem o token da instância.");

  const token = process.env.MCP_TOKEN ?? "";
  if (!token) sair("MCP_TOKEN ausente: o servidor não sobe sem chave.");
  const problema = problemaNaChave("MCP_TOKEN", token);
  if (problema) sair(problema);

  // Vazia conta como ausente: só a chave completa entra.
  const tokenLeitura = process.env.MCP_TOKEN_LEITURA ?? "";
  if (tokenLeitura) {
    const problemaLeitura = problemaNaChave("MCP_TOKEN_LEITURA", tokenLeitura);
    if (problemaLeitura) sair(problemaLeitura);
    if (tokenLeitura === token) sair("MCP_TOKEN_LEITURA igual à MCP_TOKEN: a chave de leitura enviaria mensagens. O servidor não sobe.");
  }

  const completa = resumo(token);
  const leitura = tokenLeitura ? resumo(tokenLeitura) : null;

  const porta = Number(process.env.PORT || 3000);
  const app = http.createServer((req, res) => {
    // Sem new URL: alvo como "//[" faz o URL lançar fora de qualquer catch e derruba o processo.
    const rota = (req.url ?? "/").split("?")[0];
    if (rota === "/saude" && req.method === "GET") {
      responder(res, 200, "ok", "text/plain");
      return;
    }
    if (rota !== "/mcp") {
      req.resume();
      responder(res, 404, jsonRpcErro(-32601, "Rota inexistente"));
      return;
    }
    atenderMcp(req, res, completa, leitura).catch((e) => {
      console.error("Erro na requisição /mcp:", e instanceof Error ? e.message : e);
      responder(res, 500, jsonRpcErro(-32603, "Erro interno"));
    });
  });

  app.listen(porta, () =>
    console.error(`uazapi-mcp-server ${VERSAO} ouvindo HTTP na porta ${porta} (endpoint: ${API_BASE_URL}; chave de leitura ${leitura ? "ligada" : "desligada"})`)
  );

  // No contêiner o node é o processo 1 e só para no SIGTERM se tratar o sinal.
  const parar = () => app.close(() => process.exit(0));
  process.on("SIGTERM", parar);
  process.on("SIGINT", parar);
}

main().catch((error) => {
  console.error("Erro fatal:", error instanceof Error ? error.message : error);
  process.exit(1);
});
