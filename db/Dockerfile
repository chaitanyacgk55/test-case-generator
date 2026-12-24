# Deployer image for the shared HDI container content (the three log/metrics tables).
# Built in-cluster by k8s/build/kaniko-db.yaml with --context-sub-path=db, so the
# build-context root is this db/ folder. Run once as a Job (k8s/hdi-deploy-job.yaml):
# it connects to the bound growActive-tools-hdi container and deploys the tables,
# then exits.
#
# node:20-slim (glibc) — @sap/hdi-deploy and its deps run cleanly here.
FROM node:20-slim
WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# HDI content: src/ (.hdiconfig, .hdinamespace, *.hdbtable). Dotfiles included.
COPY . ./

# Run from the MODULE ROOT (/app): @sap/hdi-deploy deploys the `src/` subfolder and
# ignores files directly in the working dir, so package.json/Dockerfile at /app are
# harmless. --no-auto-undeploy guarantees existing tables from other tools in the
# SHARED container are never removed. The hdi-deploy Job overrides this CMD to first
# build VCAP_SERVICES from the binding Secret.
CMD ["sh", "-c", "cd /app && exec node /app/node_modules/@sap/hdi-deploy/deploy.js --no-auto-undeploy"]
