FROM golang:1-bookworm AS go-toolchain

FROM node:24-bookworm-slim

COPY --from=go-toolchain /usr/local/go /usr/local/go
ENV PATH="/usr/local/go/bin:${PATH}"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    ffmpeg \
    git \
    python3 \
    curl \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod +x /usr/local/bin/yt-dlp \
    && rm -rf /var/lib/apt/lists/*

# /workspace mirrors the repository: VERSION, extension/ (the add-on) and sidekick/ (SideKick).
WORKDIR /workspace/extension

COPY VERSION /workspace/VERSION
COPY extension/package.json extension/tsconfig.json extension/esbuild.config.mjs extension/manifest.json ./
RUN npm install -g npm@latest && npm install

COPY extension/_locales ./_locales
COPY extension/bitmaps ./bitmaps
COPY extension/vendor ./vendor
COPY extension/src ./src
COPY extension/tests ./tests
COPY sidekick /workspace/sidekick

CMD ["sh", "-c", "npm run typecheck && npm run build && npm test && npm run lint && (cd ../sidekick && go test -v ./... && go build ./cmd/sidekick)"]
