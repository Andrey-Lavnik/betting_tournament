FROM node:22-alpine AS dev
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build
EXPOSE 3000
CMD ["sh", "-c", "npm run migration:run && node dist/main.js"]

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dev /app/package*.json ./
COPY --from=dev /app/node_modules ./node_modules
COPY --from=dev /app/dist ./dist
COPY --from=dev /app/config ./config
COPY --from=dev /app/src/database ./src/database
COPY --from=dev /app/tsconfig.json ./tsconfig.json
EXPOSE 3000
CMD ["sh", "-c", "npm run migration:run && node dist/main.js"]
