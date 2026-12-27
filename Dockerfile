FROM node:20-alpine

WORKDIR /app

COPY package.json ./
COPY server.js relay.js ./
COPY desktop ./desktop

ENV NODE_ENV=production
EXPOSE 10000

CMD ["node", "server.js"]
