FROM node:22-alpine
WORKDIR /app

# The @sap/html5-app-deployer is published on the public npm registry.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# The HTML5 app content to upload: resources/<appId>/{manifest.json,xs-app.json,...}
COPY resources/ ./resources/

# On start the deployer reads the bound html5-apps-repo app-host instance (via
# @sap/xsenv / SERVICE_BINDING_ROOT), zips each app under resources/, uploads it,
# then exits — so it runs as a Kubernetes Job.
CMD ["npm", "start"]
