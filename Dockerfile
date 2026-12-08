# Node 22 (active LTS) — matches the package.json `engines` constraint and CI.
FROM node:22-alpine

WORKDIR /app

# Production by default: CSRF enforcement, Secure cookies, the Postgres session
# store, mandatory SESSION_SECRET and no dev-user seeding all key off this.
# docker-compose overrides it to development for local use.
ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --only=production

COPY src/ ./src/
COPY public/ ./public/
# Ship operator utilities (e.g. scripts/account-security.js) in the runtime image
# so they can be run over `railway ssh`. Never invoked at build or boot.
COPY scripts/ ./scripts/

EXPOSE 3000

CMD ["node", "src/server.js"]
