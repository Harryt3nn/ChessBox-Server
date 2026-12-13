FROM node:22-slim

# Prisma's schema engine (used by `migrate deploy`) needs OpenSSL, which slim omits.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# tsconfig.base.json: apps/api/tsconfig.json extends it, and prisma.config.ts fails to load without it
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/api/package.json ./apps/api/
COPY packages/shared/package.json ./packages/shared/

# NODE_ENV is set at runtime (compose), not here, so prisma and tsx devDependencies install.
RUN npm ci

COPY packages/shared/src ./packages/shared/src
COPY apps/api/prisma ./apps/api/prisma
COPY apps/api/prisma.config.ts apps/api/tsconfig.json ./apps/api/
COPY apps/api/src ./apps/api/src

# Generate after copying src so the client always matches the schema in this build.
RUN npx prisma generate --schema=apps/api/prisma/schema.prisma

WORKDIR /app/apps/api
USER node
EXPOSE 3001

# Exec form: node is PID 1 and receives SIGTERM directly (handled in src/index.ts).
CMD ["node", "--import", "tsx", "src/index.ts"]
