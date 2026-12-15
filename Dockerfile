FROM node:22-bookworm-slim

# Install Python, pip, and ffmpeg for yt-dlp
RUN apt-get update && apt-get install -y \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    && ln -sf /usr/bin/python3 /usr/bin/python \
    && rm -rf /var/lib/apt/lists/*

# Install yt-dlp[default] globally (includes bundled yt-dlp-ejs challenge solver)
RUN pip3 install -U "yt-dlp[default]" --break-system-packages && ln -sf /usr/local/bin/yt-dlp /usr/bin/yt-dlp

# Configure yt-dlp system-wide: use Node.js runtime and remote challenge solver script
RUN mkdir -p /etc/yt-dlp && \
    printf -- '--js-runtimes node\n--remote-components ejs:github\n' > /etc/yt-dlp/config && \
    cp /etc/yt-dlp/config /etc/yt-dlp.conf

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
