// URL e token falsos antes do import: nada aqui fala com uma UAZAPI real.
process.env.UAZAPI_BASE_URL = "http://127.0.0.1:9";
process.env.UAZAPI_TOKEN = "token-falso";

import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// DIST_TESTE aponta para uma compilação de teste; sem ela, usa o dist/ de verdade.
const DIST = process.env.DIST_TESTE ? path.resolve(process.env.DIST_TESTE) : path.resolve(import.meta.dirname, "../dist");
const { criarServidor, FERRAMENTAS_DE_ESCRITA, VERSAO } = await import(pathToFileURL(path.join(DIST, "servidor.js")).href);

const ESCRITA = ["uazapi_send_text", "uazapi_send_media", "uazapi_edit_message", "uazapi_mark_read", "uazapi_group_participants", "uazapi_history_sync"];

async function listar(opcoes) {
  const [lado1, lado2] = InMemoryTransport.createLinkedPair();
  const servidor = criarServidor(opcoes);
  const cliente = new Client({ name: "teste", version: "1" });
  await servidor.connect(lado1);
  await cliente.connect(lado2);
  const { tools } = await cliente.listTools();
  const versao = cliente.getServerVersion();
  await cliente.close();
  await servidor.close();
  return { tools, versao };
}

test("FERRAMENTAS_DE_ESCRITA tem exatamente as 6 de escrita", () => {
  assert.deepEqual([...FERRAMENTAS_DE_ESCRITA].sort(), [...ESCRITA].sort());
});

test("criarServidor() registra as 15 ferramentas", async () => {
  const { tools, versao } = await listar();
  const nomes = tools.map((t) => t.name);
  assert.equal(tools.length, 15);
  for (const n of [...ESCRITA, "uazapi_instance_status", "uazapi_find_chats", "uazapi_find_messages"]) {
    assert.ok(nomes.includes(n), `falta ${n}`);
  }
  assert.equal(versao?.name, "uazapi-mcp-server");
  assert.equal(versao?.version, VERSAO);
  // versão do servidor igual à do package.json (a tag da imagem confere com ele no Actions)
  assert.equal(VERSAO, JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")).version);
});

test("somenteLeitura lista 9 ferramentas, nenhuma de escrita, todas com readOnlyHint", async () => {
  const { tools } = await listar({ somenteLeitura: true });
  assert.equal(tools.length, 9);
  for (const t of tools) {
    assert.ok(!FERRAMENTAS_DE_ESCRITA.includes(t.name), `${t.name} não deveria aparecer`);
    assert.equal(t.annotations?.readOnlyHint, true, `${t.name} sem readOnlyHint`);
  }
});

test("as ferramentas de escrita não têm readOnlyHint", async () => {
  const { tools } = await listar();
  for (const t of tools.filter((x) => ESCRITA.includes(x.name))) {
    assert.equal(t.annotations?.readOnlyHint, false, t.name);
  }
});

test("cada chamada cria um servidor novo", () => {
  assert.notEqual(criarServidor(), criarServidor());
});
