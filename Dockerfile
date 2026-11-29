# syntax=docker/dockerfile:1
#
# ps5rtmpbridge: headless PS5 Remote Play -> RTMP bridge
# Built locally by Dockhand / docker compose (build: .). No registry involved.
#
# Stages:
#   bridge  - compiles chiaki-ng's libchiaki (headless) + the ps5bridge C shim
#   web     - builds the React UI
#   server  - compiles the TypeScript backend and prunes dev dependencies
#   runtime - Node 22 + FFmpeg + the artifacts above

ARG DEBIAN_SUITE=trixie
ARG NODE_VERSION=22

############################################################
# 1. libchiaki + ps5bridge
############################################################
FROM debian:${DEBIAN_SUITE}-slim AS bridge

RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential cmake ninja-build git ca-certificates pkg-config \
        python3 python3-protobuf protobuf-compiler \
        libssl-dev libopus-dev libjson-c-dev libminiupnpc-dev libevent-dev \
        libavformat-dev libavcodec-dev libavutil-dev \
    && rm -rf /var/lib/apt/lists/*

# chiaki-ng source is its own layer so changes to the shim don't re-clone it
ARG CHIAKI_NG_REF=v1.10.1
RUN git clone --depth 1 --branch "${CHIAKI_NG_REF}" \
        --recurse-submodules --shallow-submodules \
        https://github.com/streetpea/chiaki-ng.git /src/chiaki-ng

COPY bridge/ /src/bridge/
RUN cmake -S /src/bridge -B /build -G Ninja \
        -DCMAKE_BUILD_TYPE=Release \
        -DCHIAKI_SOURCE_DIR=/src/chiaki-ng \
    && cmake --build /build --target ps5bridge \
    && strip /build/ps5bridge \
    && /build/ps5bridge --help

# Record which Debian packages provide ps5bridge's shared libraries, so the runtime
# stage installs exactly those (no hand-maintained, release-specific package names).
RUN ldd /build/ps5bridge | awk '/=> \//{print $3}' \
    | while read -r lib; do dpkg -S "*/$(basename "$lib")" | cut -d: -f1 | tr ',' '\n'; done \
    | sed 's/ //g' | grep -v -- '-dev$' | sort -u > /build/runtime-packages.txt \
    && cat /build/runtime-packages.txt

############################################################
# 2. Web UI
############################################################
FROM node:${NODE_VERSION}-${DEBIAN_SUITE}-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

############################################################
# 3. Backend
############################################################
FROM node:${NODE_VERSION}-${DEBIAN_SUITE}-slim AS server
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev

############################################################
# 4. Runtime
############################################################
FROM node:${NODE_VERSION}-${DEBIAN_SUITE}-slim AS runtime

COPY --from=bridge /build/runtime-packages.txt /tmp/runtime-packages.txt
RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg tini ca-certificates tzdata \
        $(cat /tmp/runtime-packages.txt) \
    && rm -rf /var/lib/apt/lists/* /tmp/runtime-packages.txt

COPY --from=bridge /build/ps5bridge /usr/local/bin/ps5bridge
COPY --from=server /app/node_modules /app/node_modules
COPY --from=server /app/dist /app/dist
COPY --from=server /app/package.json /app/package.json
COPY --from=web /web/dist /app/public

# fail the build early if a shared library is missing
RUN ldd /usr/local/bin/ps5bridge | (! grep "not found") && ps5bridge --help

ENV NODE_ENV=production \
    PORT=8088 \
    DATA_DIR=/data \
    WEB_DIR=/app/public \
    PS5BRIDGE_BIN=/usr/local/bin/ps5bridge \
    TZ=Europe/Berlin

WORKDIR /app
VOLUME ["/data"]
EXPOSE 8088

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8088)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
