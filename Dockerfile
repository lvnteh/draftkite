# Node 22+ is required: @supabase/supabase-js v2 constructs a RealtimeClient in
# createClient() that needs a native global WebSocket (added in Node 21/22).
# On Node 20 the first Supabase Storage read throws "native WebSocket not found".
FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --only=production

COPY src/ ./src/
COPY public/ ./public/
# Ship the operator migration/recovery utility (scripts/migrate-storage-to-volume.js)
# in the runtime image so it can be run over `railway ssh` during the storage
# cutover. It is NOT invoked at build or boot — operators run it explicitly.
COPY scripts/ ./scripts/

EXPOSE 3000

CMD ["node", "src/server.js"]
