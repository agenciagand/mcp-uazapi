#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { API_BASE_URL, API_TOKEN, criarServidor } from "./servidor.js";

// ─── Start Server ───

async function main() {
  if (!API_BASE_URL) {
    console.error("ERRO: Variavel de ambiente UAZAPI_BASE_URL e obrigatoria.");
    console.error("Configure com: export UAZAPI_BASE_URL='https://sua-instancia.uazapi.com'");
    process.exit(1);
  }
  if (!API_TOKEN) {
    console.error("ERRO: Variavel de ambiente UAZAPI_TOKEN e obrigatoria.");
    console.error("Configure com: export UAZAPI_TOKEN='seu-token-aqui'");
    process.exit(1);
  }

  const transport = new StdioServerTransport();
  await criarServidor().connect(transport);
  console.error(`uazapi-mcp-server rodando via stdio (endpoint: ${API_BASE_URL})`);
}

main().catch((error) => {
  console.error("Erro fatal:", error);
  process.exit(1);
});
