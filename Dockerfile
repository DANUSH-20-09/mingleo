FROM node:20-alpine AS builder
WORKDIR /app

COPY client/package*.json ./client/
RUN cd client && npm ci

COPY server/package*.json ./server/
RUN cd server && npm ci

COPY client/ ./client/
ARG VITE_SERVER_URL=""
ENV VITE_SERVER_URL=${VITE_SERVER_URL}
RUN cd client && npm run build

COPY server/ ./server/
RUN cd server && npm run build

FROM node:20-alpine AS runner
WORKDIR /app/server

ENV NODE_ENV=production
ENV PORT=8080
ENV SERVE_CLIENT=true

COPY server/package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/server/dist ./dist
COPY --from=builder /app/client/dist /app/client/dist

RUN adduser -D appuser && chown -R appuser:appuser /app
USER appuser

EXPOSE 8080
CMD ["node", "dist/index.js"]
