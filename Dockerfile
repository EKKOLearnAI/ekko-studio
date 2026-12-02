# FIX H5: BASE_IMAGE must be pinned to an immutable @sha256 digest for production.
# The mutable ':latest' default is overridable for local/dev only; a non-fatal
# build-time guard (in the runtime stage) warns when it is not digest-pinned.
ARG BASE_IMAGE=nousresearch/hermes-agent:latest
FROM ${BASE_IMAGE} AS runtime

ARG NODE_VERSION=24.22.1
# Re-declare the global ARG so it is available to RUN in this stage.
ARG BASE_IMAGE

USER root

# FIX H5: non-fatal guard — warn (never fail) when BASE_IMAGE is not pinned to an
# @sha256 digest. Keeps builds working while nudging toward immutable bases.
RUN base="${BASE_IMAGE}"; \
    case "$base" in \
      *@sha256:*) echo "BASE_IMAGE is digest-pinned: $base" ;; \
      *:latest) echo "WARNING: BASE_IMAGE '$base' uses the mutable ':latest' tag; pin to an @sha256 digest for production." ;; \
      *@*) echo "BASE_IMAGE is digest-pinned: $base" ;; \
      *) echo "WARNING: BASE_IMAGE '$base' is not pinned to an @sha256 digest; pin it for production." ;; \
    esac

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

RUN ARCH=$(dpkg --print-architecture) \
    && if [ "$ARCH" = "amd64" ]; then NODE_ARCH="x64"; else NODE_ARCH="$ARCH"; fi \
    && echo "Downloading Node.js v${NODE_VERSION} for ${NODE_ARCH}" \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.gz" \
       -o /tmp/node.tar.gz \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
       /usr/local/bin/node /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    && tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1 \
    && rm -f /tmp/node.tar.gz \
    && node --version \
    && npm --version

WORKDIR /app

FROM runtime AS build
COPY package*.json ./
# Increase Node.js memory limit to prevent OOM during build
ENV NODE_OPTIONS=--max-old-space-size=4096
RUN npm ci --ignore-scripts && npm rebuild node-pty

COPY . .

RUN npm run build && npm prune --omit=dev
RUN npm run verify:sharp-runtime

FROM runtime
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/bin ./bin
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules

ENV NODE_ENV=production
ENV HOME=/home/agent
ENV HERMES_HOME=/home/agent/.hermes
ENV HERMES_WEB_UI_MANAGED_GATEWAY=1
ENV STUDIO_P2P_UDP_PORT_RANGE=50000-50127
# Keep runtime-installed coding agent CLIs in the existing Studio data volume.
ENV NPM_CONFIG_PREFIX=/home/agent/.hermes-web-ui/coding-agent/npm
ENV PATH=/home/agent/.hermes-web-ui/coding-agent/npm/bin:/opt/hermes/.venv/bin:$PATH

EXPOSE 6060
EXPOSE 50000-50127/udp

# 强制覆盖基础镜像的默认启动脚本，让镜像本身具备独立运行的能力
ENTRYPOINT ["/app/bin/start-studio-all.sh"]
CMD []
