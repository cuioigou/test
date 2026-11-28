FROM node:alpine3.20

WORKDIR /app

COPY package*.json ./

RUN apk update && apk upgrade && \
    apk add --no-cache openssl curl gcompat iproute2 coreutils bash unzip ca-certificates && \
    npm install --omit=dev

ARG XRAY_VERSION=v26.11.9
ARG CLOUDFLARED_VERSION=2026.11.2

RUN set -eu; \
    arch="$(uname -m)"; \
    if [ "$arch" = "aarch64" ] || [ "$arch" = "arm64" ]; then \
      xray_zip="Xray-linux-arm64-v8a.zip"; \
      xray_sha="64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be"; \
      cf_bin="cloudflared-linux-arm64"; \
      cf_sha="04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281"; \
    else \
      xray_zip="Xray-linux-64.zip"; \
      xray_sha="b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82"; \
      cf_bin="cloudflared-linux-amd64"; \
      cf_sha="56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf"; \
    fi; \
    curl -fsSL "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/${xray_zip}" -o /tmp/xray.zip; \
    echo "${xray_sha}  /tmp/xray.zip" | sha256sum -c -; \
    unzip -qo /tmp/xray.zip xray -d /usr/local/bin; \
    chmod 0755 /usr/local/bin/xray; \
    rm -f /tmp/xray.zip; \
    curl -fsSL "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${cf_bin}" -o /usr/local/bin/cloudflared; \
    echo "${cf_sha}  /usr/local/bin/cloudflared" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/cloudflared

COPY . .

EXPOSE 3000/tcp

CMD ["node", "index.js"]
