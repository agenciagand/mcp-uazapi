# Imagem do MCP da UAZAPI por HTTP. Versões fixas, nunca latest.
FROM node:24.13.1-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npx tsc

FROM node:24.13.1-alpine
LABEL org.opencontainers.image.source="https://github.com/agenciagand/mcp-uazapi"
LABEL org.opencontainers.image.description="MCP server for the UAZAPI WhatsApp API over HTTP"
ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD wget -qO- "http://127.0.0.1:${PORT}/saude" || exit 1
CMD ["node", "dist/http.js"]
