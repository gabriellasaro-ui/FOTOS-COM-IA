FROM node:22-slim

# ffmpeg = transcrever os áudios | tzdata = horário de Brasília (follow-up e data dos comprovantes) | git = Codex CLI
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git ffmpeg tzdata \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @openai/codex@0.171.0

ENV TZ=America/Sao_Paulo \
    NODE_ENV=production \
    DATA_DIR=/app/data \
    PORT=3000 \
    EVENTOS=websocket

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .

# /app/data    = fotos, áudios, comprovantes e o modelo do Whisper (os leads ficam no Postgres)
# /root/.codex = login do ChatGPT no Codex CLI (rode "codex login --device-auth" uma vez no console)
VOLUME ["/app/data", "/root/.codex"]
EXPOSE 3000
CMD ["node", "src/server.js"]
