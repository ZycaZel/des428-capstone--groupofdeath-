# Payments service image: small Node image, production deps only, non-root user.
FROM node:20-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
USER node
EXPOSE 3002
CMD ["node", "src/server.js"]
