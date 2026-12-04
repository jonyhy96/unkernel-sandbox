# Zero-KVM unkernel-sandbox Worker Image (Node.js 24+ LTS with standard WebAssembly.Suspending JSPI)
FROM node:24-slim AS runtime

WORKDIR /app

# Create non-root user and writable temp dir for readOnlyRootFilesystem K8s pods
RUN groupadd -r sandbox && useradd -r -g sandbox -m sandbox \
    && mkdir -p /tmp/unkernel-cache && chown -R sandbox:sandbox /app /tmp/unkernel-cache

COPY package.json ./
# Install optional unkernel Wasm Linux runtime
RUN npm install --omit=dev unkernel

COPY bin ./bin
COPY src ./src
COPY types ./types

USER sandbox

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    SANDBOX_BACKEND=unkernel

EXPOSE 8080

# Node 24 supports standard WebAssembly.Suspending with --experimental-wasm-jspi (unflagged in Node 25+)
ENTRYPOINT ["node", "--experimental-wasm-jspi", "/app/bin/unkernel-sandbox.js"]
CMD ["serve", "--port", "8080", "--prewarm", "2"]
