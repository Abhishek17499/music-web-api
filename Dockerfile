FROM node:22-bookworm-slim

# Install Python, pip, and ffmpeg for yt-dlp
RUN apt-get update && apt-get install -y \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    && ln -sf /usr/bin/python3 /usr/bin/python \
    && rm -rf /var/lib/apt/lists/*

# Install yt-dlp globally
RUN pip3 install yt-dlp --break-system-packages && ln -sf /usr/local/bin/yt-dlp /usr/bin/yt-dlp

WORKDIR /app

# Install Node dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Copy application source
COPY . .

# Expose port (Render sets PORT env automatically)
ENV PORT=5000
EXPOSE 5000

CMD ["node", "server.js"]
