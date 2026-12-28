FROM node:24-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates util-linux openssh-client \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/zorro
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY app ./app
COPY plugins ./plugins
COPY src ./src
COPY scripts ./scripts
COPY LICENSE README.md ./
ENV NODE_ENV=production HOME=/tmp
USER node
CMD ["node", "src/main.ts"]
