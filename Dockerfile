# THE Travel Club - production image
# No build step and one pure-JavaScript dependency, so a single stage is enough.
#
# The digest fixes exactly what is built, so it also has to be moved by hand to
# pick up security fixes: see "Updating the base image" in docs/deployment.md.
FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

# Fail fast and predictably in production.
ENV NODE_ENV=production
ENV PORT=3000

WORKDIR /app

# Install dependencies first for better layer caching. A failed install must fail
# the build: without the Postgres driver the image cannot reach its database.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy the rest of the application source.
COPY . .

# Drop privileges: the base image ships a non-root "node" user.
# Ensure the app directory is owned by that user so runtime file writes
# (optional JSONL stores under ./data) do not fail on permissions. A new volume
# mounted at ./data starts as a copy of this directory, ownership included.
RUN mkdir -p data && chown -R node:node /app
USER node

EXPOSE 3000

# Liveness: hit the app's own /health endpoint using the built-in fetch.
# No curl/wget needed; exits non-zero when the server is unhealthy.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
