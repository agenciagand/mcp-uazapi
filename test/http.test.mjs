// Testes da entrada HTTP. Nada aqui fala com a UAZAPI real: UAZAPI_BASE_URL aponta sempre
// para um servidor falso local, que só registra o que recebeu.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const DIST = process.env.DIST_TESTE ? path.resolve(process.env.DIST_TESTE) : path.resolve(import.meta.dirname, "../dist");
const HTTP_JS = path.join(DIST, "http.js");

// chaves falsas, geradas a cada execução, com 40 caracteres
const CHAVE = randomBytes(30).toString("base64url");
const CHAVE_LEITURA = randomBytes(30).toString("base64url");
const TOKEN_INSTANCIA = "token-falso-" + randomBytes(8).toString("hex");
assert.equal(CHAVE.length, 40);

const ESCRITA = ["uazapi_send_text", "uazapi_send_media", "uazapi_edit_message", "uazapi_mark_read", "uazapi_group_participants", "uazapi_history_sync"];

function portaLivre() {
  return new Promise((ok, falha) => {
    const s = net.createServer();
    s.once("error", falha);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
}

/** Servidor falso da UAZAPI: guarda cada pedido e responde conforme `modo` (200, 500 ou 401). */
async function uazapiFalsa(t) {
  const falsa = { pedidos: [], modo: 200, base: "" };
  const s = http.createServer((req, res) => {
    const partes = [];
    req.on("data", (p) => partes.push(p));
    req.on("end", () => {
      const bruto = Buffer.concat(partes).toString("utf8");
      let corpo = null;
      try { corpo = bruto ? JSON.parse(bruto) : null; } catch { corpo = bruto; }
      falsa.pedidos.push({ metodo: req.method, rota: req.url, token: req.headers.token, corpo, bytes: bruto.length });
      res.setHeader("Content-Type", "application/json");
      if (falsa.modo !== 200) {
        res.statusCode = falsa.modo;
        res.end(JSON.stringify({ error: `falso ${falsa.modo}` }));
        return;
      }
      if (req.url === "/message/download") {
        res.end(JSON.stringify({ fileURL: `${falsa.base}/arquivo/midia.ogg`, mimetype: "audio/ogg" }));
        return;
      }
      res.end(JSON.stringify({ ok: true, rota: req.url }));
    });
  });
  await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
  falsa.base = `http://127.0.0.1:${s.address().port}`;
  t.after(() => new Promise((ok) => s.close(ok)));
  return falsa;
}

function ambiente(extra) {
  const env = { ...process.env, UAZAPI_BASE_URL: "http://127.0.0.1:9", UAZAPI_TOKEN: TOKEN_INSTANCIA, MCP_TOKEN: CHAVE, MCP_TOKEN_LEITURA: CHAVE_LEITURA, ...extra };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return env;
}

async function subir(t, extra = {}) {
  const porta = await portaLivre();
  const filho = spawn(process.execPath, [HTTP_JS], { env: ambiente({ PORT: String(porta), ...extra }), stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  filho.stderr.on("data", (d) => (stderr += d));
  t.after(() => filho.kill());
  const base = `http://127.0.0.1:${porta}`;
  const limite = Date.now() + 5000;
  while (Date.now() < limite) {
    if (filho.exitCode !== null) throw new Error(`http.js saiu com ${filho.exitCode}: ${stderr}`);
    try {
      const r = await fetch(`${base}/saude`);
      if (r.status === 200) return base;
    } catch { /* ainda subindo */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`http.js não respondeu /saude: ${stderr}`);
}

function saida(extra) {
  return new Promise((ok) => {
    const filho = spawn(process.execPath, [HTTP_JS], { env: ambiente({ PORT: "0", ...extra }), stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    filho.stderr.on("data", (d) => (stderr += d));
    const relogio = setTimeout(() => { filho.kill(); ok({ code: "ainda de pé depois de 3 s", stderr }); }, 3000);
    filho.on("exit", (code) => { clearTimeout(relogio); ok({ code, stderr }); });
  });
}

async function conectar(base, chave = CHAVE) {
  const cliente = new Client({ name: "teste-http", version: "1" });
  await cliente.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${chave}` } } }));
  return cliente;
}

const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } } });
const CABECALHOS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const NAO_AUTORIZADO = { jsonrpc: "2.0", error: { code: -32001, message: "Não autorizado" }, id: null };

test("GET /saude volta 200 e ok sem chave", async (t) => {
  const base = await subir(t);
  const r = await fetch(`${base}/saude`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "ok");
});

test("rota desconhecida volta 404", async (t) => {
  const base = await subir(t);
  assert.equal((await fetch(`${base}/qualquer`)).status, 404);
});

test("POST /mcp sem chave, com chave errada ou em outro formato volta 401", async (t) => {
  const base = await subir(t);
  const tentativas = [
    undefined,
    "Bearer errado",
    "Bearer ",
    `Bearer ${randomBytes(30).toString("base64url")}`,
    `Basic ${Buffer.from("usuario:" + CHAVE).toString("base64")}`,
    CHAVE,
    `Bearer ${CHAVE}x`,
    `Bearer ${CHAVE_LEITURA}x`,
    `Bearer ${TOKEN_INSTANCIA}`
  ];
  for (const auth of tentativas) {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { ...CABECALHOS, ...(auth ? { Authorization: auth } : {}) }, body: INIT });
    assert.equal(r.status, 401, `Authorization: ${auth}`);
    assert.deepEqual(await r.json(), NAO_AUTORIZADO);
  }
  for (const method of ["GET", "DELETE"]) {
    const r = await fetch(`${base}/mcp`, { method, headers: { Accept: "application/json, text/event-stream" } });
    assert.equal(r.status, 401, method);
  }
});

test("chave completa lista 15 ferramentas, e um segundo cliente depois também", async (t) => {
  const base = await subir(t);
  const c1 = await conectar(base);
  assert.equal((await c1.listTools()).tools.length, 15);
  await c1.close();
  const c2 = await conectar(base);
  assert.equal((await c2.listTools()).tools.length, 15);
  await c2.close();
});

test("chave de leitura lista 9 e uazapi_send_text volta erro sem pedido à UAZAPI", async (t) => {
  const falsa = await uazapiFalsa(t);
  const base = await subir(t, { UAZAPI_BASE_URL: falsa.base });
  const c = await conectar(base, CHAVE_LEITURA);
  const { tools } = await c.listTools();
  assert.equal(tools.length, 9);
  for (const n of ESCRITA) assert.ok(!tools.some((x) => x.name === n), `${n} apareceu na chave de leitura`);
  for (const n of ESCRITA) {
    const r = await c.callTool({ name: n, arguments: { number: "5562999999999", text: "não pode sair", id: "x", type: "image", file: "https://x/y.jpg", read: true, groupjid: "1@g.us", action: "add", participants: ["5562999999999"] } });
    assert.equal(r.isError, true, n);
    assert.match(r.content[0].text, /not found/, n);
  }
  assert.equal(falsa.pedidos.length, 0, "a chave de leitura chegou à UAZAPI");
  await c.close();
});

test("chave completa: uazapi_send_text chega ao servidor falso com o token da instância", async (t) => {
  const falsa = await uazapiFalsa(t);
  const base = await subir(t, { UAZAPI_BASE_URL: falsa.base });
  const c = await conectar(base);
  const r = await c.callTool({ name: "uazapi_send_text", arguments: { number: "5562999999999", text: "teste local" } });
  assert.notEqual(r.isError, true);
  assert.equal(falsa.pedidos.length, 1);
  const p = falsa.pedidos[0];
  assert.equal(p.metodo, "POST");
  assert.equal(p.rota, "/send/text");
  assert.equal(p.token, TOKEN_INSTANCIA);
  assert.equal(p.corpo.number, "5562999999999");
  assert.equal(p.corpo.text, "teste local");
  await c.close();
});

test("UAZAPI respondendo 500 ou 401: texto de erro e o processo segue de pé", async (t) => {
  const falsa = await uazapiFalsa(t);
  const base = await subir(t, { UAZAPI_BASE_URL: falsa.base });
  const c = await conectar(base);
  falsa.modo = 500;
  const r1 = await c.callTool({ name: "uazapi_instance_status", arguments: {} });
  assert.match(r1.content[0].text, /^Erro 500/);
  falsa.modo = 401;
  const r2 = await c.callTool({ name: "uazapi_instance_status", arguments: {} });
  assert.match(r2.content[0].text, /^Erro 401/);
  await c.close();
  assert.equal((await fetch(`${base}/saude`)).status, 200);
});

test("UAZAPI fora do ar: texto de erro e o processo segue de pé", async (t) => {
  const base = await subir(t);
  const c = await conectar(base);
  const r = await c.callTool({ name: "uazapi_instance_status", arguments: {} });
  assert.match(r.content[0].text, /^Erro/);
  await c.close();
  assert.equal((await fetch(`${base}/saude`)).status, 200);
});

test("mídia de 14 MB em base64 cabe no corpo e chega ao servidor falso", async (t) => {
  const falsa = await uazapiFalsa(t);
  const base = await subir(t, { UAZAPI_BASE_URL: falsa.base });
  const c = await conectar(base);
  const arquivo = randomBytes(14 * 1024 * 1024).toString("base64");
  const r = await c.callTool({ name: "uazapi_send_media", arguments: { number: "5562999999999", type: "document", file: arquivo, docName: "teste.pdf" } });
  assert.notEqual(r.isError, true);
  assert.equal(falsa.pedidos.length, 1);
  assert.equal(falsa.pedidos[0].corpo.file.length, arquivo.length);
  await c.close();
});

test("hospedado: caminho local no uazapi_send_media volta erro sem ler disco nem chamar a UAZAPI", async (t) => {
  const falsa = await uazapiFalsa(t);
  const base = await subir(t, { UAZAPI_BASE_URL: falsa.base });
  const c = await conectar(base);
  for (const file of ["~/../../proc/self/environ", "C:/Windows/win.ini", "C:\\Windows\\win.ini"]) {
    const r = await c.callTool({ name: "uazapi_send_media", arguments: { number: "5562999999999", type: "document", file } });
    assert.match(r.content[0].text, /^Erro: caminho de arquivo local/, file);
  }
  assert.equal(falsa.pedidos.length, 0);
  await c.close();
});

test("hospedado: uazapi_download_media devolve só o link, sem baixar nem gravar", async (t) => {
  const falsa = await uazapiFalsa(t);
  const base = await subir(t, { UAZAPI_BASE_URL: falsa.base });
  const c = await conectar(base, CHAVE_LEITURA);
  const r = await c.callTool({ name: "uazapi_download_media", arguments: { messageid: "ABC123" } });
  const j = JSON.parse(r.content[0].text);
  assert.equal(j.fileURL, `${falsa.base}/arquivo/midia.ogg`);
  assert.equal(j.mimetype, "audio/ogg");
  assert.equal(j.arquivo, undefined);
  assert.deepEqual(falsa.pedidos.map((p) => p.rota), ["/message/download"]);
  await c.close();
});

test("corpo de 21 MB volta 413 e o processo continua de pé", async (t) => {
  const base = await subir(t);
  const grande = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { x: "a".repeat(21 * 1024 * 1024) } });
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { ...CABECALHOS, Authorization: `Bearer ${CHAVE}` }, body: grande });
  assert.equal(r.status, 413);
  assert.equal((await fetch(`${base}/saude`)).status, 200);
});

test("corpo de 21 MB em partes (sem Content-Length) também volta 413", async (t) => {
  const base = await subir(t);
  const parte = new TextEncoder().encode("a".repeat(64 * 1024));
  let enviadas = 0;
  const corpo = new ReadableStream({
    pull(ctrl) {
      if (enviadas++ < 21 * 16) ctrl.enqueue(parte);
      else ctrl.close();
    }
  });
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { ...CABECALHOS, Authorization: `Bearer ${CHAVE}` }, body: corpo, duplex: "half" });
  assert.equal(r.status, 413);
  assert.equal((await fetch(`${base}/saude`)).status, 200);
});

test("corpo grande sem chave volta 401, sem ler o corpo como pedido válido", async (t) => {
  const base = await subir(t);
  const grande = "a".repeat(21 * 1024 * 1024);
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: CABECALHOS, body: grande });
  assert.equal(r.status, 401);
  assert.equal((await fetch(`${base}/saude`)).status, 200);
});

test("JSON inválido volta 400 com erro JSON-RPC", async (t) => {
  const base = await subir(t);
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { ...CABECALHOS, Authorization: `Bearer ${CHAVE}` }, body: "{nao e json" });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, -32700);
});

test("alvo de requisição inválido (GET //) não derruba o processo", async (t) => {
  const base = await subir(t);
  const { port } = new URL(base);
  for (const alvo of ["//", "//[", "//:99999"]) {
    const resposta = await new Promise((ok, falha) => {
      const s = net.connect(Number(port), "127.0.0.1", () => s.write(`GET ${alvo} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
      let dados = "";
      s.on("data", (d) => (dados += d));
      s.on("end", () => ok(dados));
      s.on("error", falha);
    });
    assert.match(resposta, /^HTTP\/1\.1 (400|404)/, `alvo ${alvo}`);
  }
  assert.equal((await fetch(`${base}/saude`)).status, 200);
});

test("sem MCP_TOKEN, com MCP_TOKEN curta ou com espaço o processo não sobe", async () => {
  for (const chave of [undefined, "", "curta", CHAVE + " ", CHAVE + "\n", " " + CHAVE]) {
    const { code, stderr } = await saida({ MCP_TOKEN: chave });
    assert.equal(typeof code, "number", JSON.stringify(chave));
    assert.notEqual(code, 0);
    assert.match(stderr, /MCP_TOKEN/);
  }
});

test("MCP_TOKEN_LEITURA curta, com espaço ou igual à completa: o processo não sobe", async () => {
  for (const chave of ["curta", CHAVE_LEITURA + " ", "\n" + CHAVE_LEITURA, CHAVE]) {
    const { code, stderr } = await saida({ MCP_TOKEN_LEITURA: chave });
    assert.equal(typeof code, "number", JSON.stringify(chave));
    assert.notEqual(code, 0);
    assert.match(stderr, /MCP_TOKEN_LEITURA/);
  }
});

test("sem MCP_TOKEN_LEITURA (ausente ou vazia) sobe só com a chave completa", async (t) => {
  for (const leitura of [undefined, ""]) {
    const base = await subir(t, { MCP_TOKEN_LEITURA: leitura });
    const c = await conectar(base);
    assert.equal((await c.listTools()).tools.length, 15);
    await c.close();
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { ...CABECALHOS, Authorization: `Bearer ${CHAVE_LEITURA}` }, body: INIT });
    assert.equal(r.status, 401);
  }
});

test("sem UAZAPI_TOKEN o processo não sobe", async () => {
  for (const token of [undefined, ""]) {
    const { code, stderr } = await saida({ UAZAPI_TOKEN: token });
    assert.equal(typeof code, "number");
    assert.notEqual(code, 0);
    assert.match(stderr, /UAZAPI_TOKEN/);
  }
});

test("hospedado: as descrições não oferecem arquivo local; com a chave de leitura também", async (t) => {
  const base = await subir(t);
  for (const chave of [CHAVE, CHAVE_LEITURA]) {
    const c = await conectar(base, chave);
    const { tools } = await c.listTools();
    const midia = tools.find((x) => x.name === "uazapi_send_media");
    if (midia) {
      assert.doesNotMatch(midia.description, /caminho (de arquivo )?local/i);
      assert.doesNotMatch(midia.inputSchema.properties.file.description, /local/i);
      assert.match(midia.inputSchema.properties.file.description, /URL ou base64/);
    }
    const baixar = tools.find((x) => x.name === "uazapi_download_media");
    assert.doesNotMatch(baixar.description, /arquivo local|pasta temporaria/i);
    assert.match(baixar.description, /fileURL/);
    await c.close();
  }
});

test("fila do espaçador tem teto: rajada acima de 5 s de espera volta erro em vez de enfileirar", async (t) => {
  const falsa = await uazapiFalsa(t);
  const base = await subir(t, { UAZAPI_BASE_URL: falsa.base });
  const c = await conectar(base, CHAVE_LEITURA);
  const respostas = await Promise.all(Array.from({ length: 60 }, () => c.callTool({ name: "uazapi_instance_status", arguments: {} })));
  const recusadas = respostas.filter((r) => /fila/i.test(r.content[0].text));
  assert.ok(recusadas.length > 0, "nenhuma chamada recusada");
  assert.equal(falsa.pedidos.length, 60 - recusadas.length);
  assert.ok(falsa.pedidos.length <= 50, `passaram ${falsa.pedidos.length}`);
  await c.close();
  // depois que a fila esvazia, volta a aceitar
  await new Promise((r) => setTimeout(r, 6000));
  const c2 = await conectar(base, CHAVE_LEITURA);
  const r = await c2.callTool({ name: "uazapi_instance_status", arguments: {} });
  assert.doesNotMatch(r.content[0].text, /fila/i);
  await c2.close();
});
