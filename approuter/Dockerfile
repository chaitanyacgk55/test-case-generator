FROM node:22-alpine

WORKDIR /app

# Install only the approuter runtime.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Routing + auth config (also overlaid from a ConfigMap at runtime so it can be
# changed without rebuilding the image — see k8s/approuter.yaml).
COPY xs-app.json ./

ENV PORT=5000
EXPOSE 5000

CMD ["npm", "start"]
