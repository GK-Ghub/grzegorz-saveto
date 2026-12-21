FROM node:20-alpine
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8787
ENV DATA_DIR=/data

COPY package*.json ./
RUN npm install --omit=dev

COPY server.js ./
COPY downloader.js ./
COPY logger.js ./
COPY media.js ./
COPY llm.js ./
COPY public ./public

RUN mkdir -p /data/downloads/done /data/downloads/in_progress
VOLUME /data
EXPOSE 8787

CMD ["node", "server.js"]
