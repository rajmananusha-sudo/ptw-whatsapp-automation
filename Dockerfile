FROM node:22-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# Ensure writable data directory for non-root container runtimes (e.g. Hugging Face Spaces UID 1000)
RUN mkdir -p /app/data && chown -R 1000:1000 /app

USER 1000

ENV PORT=7860
ENV NODE_ENV=production
ENV AUTO_START_CLOUDFLARED=false

EXPOSE 7860
CMD ["npm", "start"]
