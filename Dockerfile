# Zero-KVM unkernel-sandbox Worker Image (Node.js 26 LTS with native WebAssembly.Suspending JSPI)
FROM node:26-slim AS runtime

WORKDIR /app

# Install non-privileged rootfs packers (mkfs.erofs / mke2fs) for on-the-fly OCI image pull & caching
RUN apt-get update \
    && apt-get install -y --no-install-recommends erofs-utils e2fsprogs ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Built-in `node` user is uid=1000 / gid=1000, matching deploy/k8s/deployment.yaml runAsUser: 1000
RUN mkdir -p /tmp/unkernel-cache && chown -R node:node /app /tmp/unkernel-cache

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
    && node -e "import('unkernel').then(() => console.log('unkernel verified'))"

COPY bin ./bin
COPY src ./src
COPY types ./types
RUN chown -R node:node /app

USER node

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    SANDBOX_BACKEND=unkernel \
    UNKERNEL_CACHE_DIR=/tmp/unkernel-cache

EXPOSE 8080

ENTRYPOINT ["node", "/app/bin/unkernel-sandbox.js"]
CMD ["serve", "--port", "8080", "--backend", "unkernel", "--prewarm", "1"]
