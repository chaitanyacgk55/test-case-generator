FROM node:22-alpine
WORKDIR /app

# Only the pure-JS `hdb` HANA driver — no native build, works on alpine.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js ./

ENV AUDIT_PORT=8080
EXPOSE 8080
USER node

CMD ["node", "server.js"]
