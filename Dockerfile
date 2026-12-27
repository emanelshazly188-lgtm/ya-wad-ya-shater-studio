FROM node:24-slim

WORKDIR /app

COPY package.json ./
COPY database ./database
COPY backend ./backend
COPY frontend ./frontend
COPY docs ./docs

RUN mkdir -p /app/backend/storage/materials /app/backend/storage/videos

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["node", "backend/server.mjs"]
