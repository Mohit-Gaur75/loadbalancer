# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.backends.json ./
COPY src ./src
COPY backend-servers ./backend-servers

RUN npm run build && npm run build:backends

FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-backends ./dist-backends
COPY config ./config

RUN chown -R node:node /app
USER node

EXPOSE 8080 9090 9091

CMD ["node", "dist/index.js"]
