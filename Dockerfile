# NimGuard — local rate-limit proxy for NVIDIA NIM
# Build:  docker build -t nimgurad .
# Run:    docker run --env-file .env -p 8765:8765 nimgurad
#
# .env (containing NIM_API_KEY) is intentionally NOT copied into the image.
# Provide it at runtime with --env-file or a mounted volume.

FROM node:20-alpine

WORKDIR /app

# Install production dependencies (ink + react for the optional Ink dashboard).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application source and tooling.
COPY src ./src
COPY scripts ./scripts
COPY .env.example .env.example

# .env is intentionally omitted — it contains NIM_API_KEY secrets.
# Pass it at runtime: `docker run --env-file .env` or mount a volume to /app/.env.

EXPOSE 8765

ENV NODE_ENV=production

CMD ["node", "src/index.js"]
