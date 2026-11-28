# mcp-uazapi

MCP server for [UAZAPI](https://uazapi.com), a WhatsApp API widely used by businesses and developers in Brazil. It lets Claude, Codex and any other MCP client read and send WhatsApp messages, manage chats, contacts and groups through your own UAZAPI instance.

*Servidor MCP para a UAZAPI. Documentação em português abaixo.*

## Tools

| Tool | What it does |
|---|---|
| `uazapi_instance_status` | Instance connection status |
| `uazapi_send_text` | Send a text message (mentions, reply, link preview) |
| `uazapi_send_media` | Send image, video, audio or document by URL, base64 or local file path (stdio only, up to 20 MB) |
| `uazapi_edit_message` | Edit a sent message |
| `uazapi_find_messages` | Search messages in a chat |
| `uazapi_find_chats` | List chats, with unread and "waiting for reply" filters |
| `uazapi_chat_details` | Details of a chat |
| `uazapi_mark_read` | Mark a chat as read |
| `uazapi_list_contacts` | List contacts |
| `uazapi_check_numbers` | Check which numbers are on WhatsApp |
| `uazapi_list_groups` | List groups |
| `uazapi_group_info` | Group details |
| `uazapi_group_participants` | Add, remove, promote, demote, approve or reject group participants |
| `uazapi_download_media` | Download media from a message |
| `uazapi_history_sync` | Ask the phone for older history (async) |

## Setup

Requires Node.js 18+.

```bash
npm ci
npx tsc
```

### Local (stdio)

```json
{
  "mcpServers": {
    "uazapi": {
      "command": "node",
      "args": ["/path/to/mcp-uazapi/dist/index.js"],
      "env": {
        "UAZAPI_BASE_URL": "https://your-subdomain.uazapi.com",
        "UAZAPI_TOKEN": "your-instance-token"
      }
    }
  }
}
```

### Hosted (Streamable HTTP)

One container per WhatsApp number. The endpoint is `/mcp`, authenticated with `Authorization: Bearer <MCP_TOKEN>`. `GET /saude` is the health check.

| Variable | Required | |
|---|---|---|
| `UAZAPI_BASE_URL` | yes | Your UAZAPI server |
| `UAZAPI_TOKEN` | yes | Instance token |
| `MCP_TOKEN` | yes | Full-access key (strong, no spaces) |
| `MCP_TOKEN_LEITURA` | no | Read-only key: clients using it only see the read tools and can never send |
| `PORT` | no | Default `3000` |

```bash
docker build -t mcp-uazapi .
docker run -p 3000:3000 \
  -e UAZAPI_BASE_URL=https://your-subdomain.uazapi.com \
  -e UAZAPI_TOKEN=... -e MCP_TOKEN=... mcp-uazapi
```

In hosted mode, local file paths are refused and `uazapi_download_media` only returns the link, so a client can never read files from the container.

## Tests

```bash
npx tsc && npm test
```

The tests never call a real UAZAPI: they run against a local fake server.

## Português

Servidor MCP que conecta Claude, Codex e outros clientes MCP à sua instância da UAZAPI. Roda local por stdio ou hospedado por HTTP (um contêiner por número), com chave completa e chave opcional só de leitura. Configure `UAZAPI_BASE_URL` e `UAZAPI_TOKEN` (e `MCP_TOKEN` no modo HTTP) como mostrado acima.

## License

MIT
