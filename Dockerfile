# ─── Runtime image for the SAP Cloud ALM Test Case Generator agent ────────
# The app ships as a SELF-CONTAINED esbuild bundle (testcase-generator/tcgen.mjs)
# with NO npm dependencies — package.json declares none — plus the mupdf WASM and
# the prebuilt browser UI beside it. So there is no `npm ci` step: we just drop the
# folder into a Node runtime and run it. tcgen.mjs locates mupdf-wasm.wasm and ui/
# RELATIVE to itself, so they must sit next to it in the workdir.
FROM node:22-alpine
WORKDIR /app

# The whole application folder (tcgen.mjs + mupdf-wasm.wasm + ui/ + package.json).
COPY testcase-generator/ ./

# Server defaults. The app listens on PORT/HOST and serves its UI at "/".
# Behind the approuter the backend trusts the gateway for auth (AUTH_MODE=none),
# and is never exposed outside the cluster (ClusterIP + NetworkPolicy).
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0

EXPOSE 8080
USER node

CMD ["node", "tcgen.mjs"]
