FROM node:18-alpine

# Set working directory
WORKDIR /app

# Install system dependencies & build tools for native modules (sqlite3)
RUN apk add --no-cache tzdata ffmpeg python3 py3-setuptools make g++

# Set Timezone to IST


# Set Timezone to IST
ENV TZ=Asia/Kolkata

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm install

# Copy SQLite database file (if you want to persist the DB image-to-image, otherwise remove this too)
# COPY database.sqlite ./ 

# Copy source code
COPY . .

# Build the application
RUN npm run build

# Expose port
EXPOSE 3000

# Set environment variables
ENV NODE_ENV=production

# Start the application
CMD ["npm", "start"]
