# Build stage
FROM node:22-trixie-slim AS builder

# Build tools are needed to compile the native dependencies
# (sharp, node-av, node-datachannel, zeromq, better-sqlite3).
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json tsconfig.json drizzle.config.ts ./
COPY web/package.json ./web/package.json
RUN npm ci

COPY src ./src
COPY web ./web
COPY drizzle ./drizzle
COPY assets ./assets
RUN npm run build && npm prune --omit=dev

# Runtime stage
# Fedora/RPM Fusion provides a single FFmpeg build with OpenH264, ZeroMQ's
# azmq filter, NVENC and VAAPI. OpenH264 is the safe software H.264 fallback
# for Discord; libx264 remains present only for legacy placeholder compatibility.
FROM registry.fedoraproject.org/fedora-minimal:44

ARG TARGETARCH

RUN microdnf install -y \
        ca-certificates \
        https://mirrors.rpmfusion.org/free/fedora/rpmfusion-free-release-44.noarch.rpm \
        https://mirrors.rpmfusion.org/nonfree/fedora/rpmfusion-nonfree-release-44.noarch.rpm \
    && if [ "$TARGETARCH" = "amd64" ]; then \
        microdnf install -y --allowerasing \
            ffmpeg libva-utils mesa-va-drivers-freeworld intel-media-driver libva-intel-driver \
            libstdc++ libatomic openssl-libs tzdata; \
    else \
        microdnf install -y --allowerasing \
            ffmpeg libva-utils mesa-va-drivers-freeworld \
            libstdc++ libatomic openssl-libs tzdata; \
    fi \
    && microdnf clean all \
    && rm -rf /var/cache/dnf /var/cache/libdnf5

# Fail the image build if the runtime FFmpeg loses any encoder/filter the
# streaming pipeline depends on. The software test also verifies the actual
# OpenH264 shared library can encode, not just that its name appears in -encoders.
RUN set -eux; \
    encoders="$(ffmpeg -hide_banner -encoders 2>&1)"; \
    filters="$(ffmpeg -hide_banner -filters 2>&1)"; \
    printf '%s\\n' "$encoders" | grep -q 'libopenh264'; \
    printf '%s\\n' "$encoders" | grep -q 'h264_nvenc'; \
    printf '%s\\n' "$encoders" | grep -q 'h264_vaapi'; \
    printf '%s\\n' "$filters" | grep -q 'azmq'; \
    ffmpeg -hide_banner -loglevel error -f lavfi -i color=c=black:s=64x64:r=1 \
        -frames:v 1 -an -pix_fmt yuv420p -c:v libopenh264 -profile:v constrained_baseline -bf 0 -f null -

COPY --from=builder /usr/local/bin/node /usr/local/bin/node

WORKDIR /app

ENV NODE_ENV=production

COPY package.json ./
COPY --from=builder /app/node_modules ./node_modules

# Verify the Node binary and native modules built on Debian also load in the
# Fedora runtime image before publishing it.
RUN node --version \
    && node --input-type=module -e "await Promise.all([import('@dank074/discord-video-stream'), import('node-av'), import('zeromq'), import('better-sqlite3'), import('sharp')])"
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/web/dist ./web/dist
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/assets ./assets

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Metadata labels
LABEL maintainer="Zbejas <info@zbejas.io>"
LABEL description="A Discord IPTV and media streaming bot with a WebUI."
LABEL org.opencontainers.image.source="https://github.com/zbejas/orbiscast"
LABEL org.opencontainers.image.documentation="https://github.com/zbejas/orbiscast/blob/master/README.md"
LABEL org.opencontainers.image.authors="Zbejas"
LABEL org.opencontainers.image.licenses="GPL-3.0"
LABEL org.opencontainers.image.title="Orbiscast"

CMD ["node", "dist/index.js"]
