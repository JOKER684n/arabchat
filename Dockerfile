# ---- مرحلة البناء: تثبيت حزم التطبيق وحزم البوت ----
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       python3 make g++ ca-certificates pkg-config git unzip \
       libcairo2-dev libpango1.0-dev libjpeg62-turbo-dev libgif-dev librsvg2-dev \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# البوت بييجي كأرشيف واحد (songbot.zip) وبيتفك هنا في فولدره الجانبي.
COPY songbot.zip ./
RUN mkdir -p songbot && unzip -q songbot.zip -d songbot && rm songbot.zip
# حزم البوت (مش بتلمس حزم التطبيق)
RUN cd songbot && npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ---- مرحلة التشغيل ----
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/app/data
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates ffmpeg \
       libcairo2 libpango-1.0-0 libjpeg62-turbo libgif7 librsvg2-2 fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules ./node_modules
COPY . .
# البوت كامل (الكود + node_modules) من مرحلة البناء — قبل كده كنت بنسخ
# node_modules بس، فالكود ما كانش بيوصل لصورة التشغيل خالص.
COPY --from=build /app/songbot ./songbot
# yt-dlp (بييجي مع حزم البوت عن طريق youtube-dl-exec) على الـPATH كمان
RUN if [ -x /app/songbot/node_modules/youtube-dl-exec/bin/yt-dlp ]; then \
      ln -sf /app/songbot/node_modules/youtube-dl-exec/bin/yt-dlp /usr/local/bin/yt-dlp; \
    fi
RUN mkdir -p /app/data && chown -R node:node /app
USER node
EXPOSE 3000
# المشرف بيشغّل التطبيق أولًا، والبوت في عملية مستقلة تحته (لو متظبط).
CMD ["node", "supervise.js"]
