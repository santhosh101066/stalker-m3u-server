FROM node:20-alpine

# Set working directory
WORKDIR /app

# Install system dependencies & build tools for native modules (sqlite3)
RUN apk add --no-cache tzdata ffmpeg python3 py3-setuptools make g++

# Set Timezone to IST
ENV TZ=Asia/Kolkata

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm install

# Copy source code
COPY . .

# Build the application
RUN npm run build

# Ensure persistent data directories exist
RUN mkdir -p /app/data/uploads /app/data/downloads

# Persist SQLite DB, uploads, downloads, and .env overrides
VOLUME ["/app/data"]

# Expose port
EXPOSE 3000

# Set environment variables
ENV NODE_ENV=production \
    DATABASE_PATH=/app/data/database.sqlite

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/ >/dev/null 2>&1 || exit 1

# Start the application
CMD ["npm", "start"]
