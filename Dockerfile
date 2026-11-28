# Build the SPA and the server, and run the server tests.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm test && rm -rf dist-server/test && npm prune --omit=dev

# Run the Node server: it serves the SPA and is the OIDC client (see server/app.ts).
# Config file: /etc/giskard-ui/config.yaml. Secrets: OIDC_CLIENT_SECRET, optional SESSION_SECRET.
FROM node:22-alpine
ENV NODE_ENV=production STATIC_DIR=/app/dist PORT=8080
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
# uid 1000: non-root, works with a read-only root filesystem.
USER node
EXPOSE 8080
CMD ["node", "dist-server/main.js"]
