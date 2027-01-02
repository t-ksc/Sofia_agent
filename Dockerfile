FROM mcr.microsoft.com/playwright:v1.64.0-noble

ARG INSTALL_HEAVY_APPS=false

WORKDIR /app

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    xvfb \
    xdotool \
    fluxbox \
    ffmpeg \
    x11-utils \
    xfce4-terminal \
    thunar \
 && if [ "$INSTALL_HEAVY_APPS" = "true" ]; then \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libreoffice-writer libreoffice-calc; \
    fi \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build \
 && node -e "const fs=require('node:fs'); const p=require('playwright').chromium.executablePath(); if (!fs.existsSync(p)) throw new Error('Playwright Chromium binary missing: '+p); console.log('Playwright Chromium ready:', p)" \
 && npm prune --omit=dev --no-audit --no-fund

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PORT=8080
ENV SOFIA_LIVE_CU=true
ENV SOFIA_CU_DESKTOP=false
ENV SOFIA_CU_SPEED=normal

EXPOSE 8080

CMD ["npm", "start"]
