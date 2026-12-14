FROM mcr.microsoft.com/playwright:v1.66.0-noble

WORKDIR /app

COPY capture-worker/package.json ./package.json
RUN npm install --omit=dev

COPY capture-worker/server.mjs ./server.mjs

ENV NODE_ENV=production
ENV PORT=10000

CMD ["node", "server.mjs"]
