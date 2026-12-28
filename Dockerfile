FROM mcr.microsoft.com/playwright:v1.65.2-noble

WORKDIR /app

# 安装轻量中文字体（避免无头模式与截图中文方块乱码）及按需使用的远程登录工具（默认不启动，0 常驻内存）
RUN apt-get update && apt-get install -y --no-install-recommends \
    fonts-wqy-zenhei \
    ffmpeg \
    xvfb \
    x11vnc \
    novnc \
    websockify \
    python3 \
    curl \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# 直接安装生产依赖（使用国内镜像源，跳过 TypeScript 编译，大幅降低 2C2G 服务器构建内存峰值）
RUN npm ci --omit=dev --registry=https://registry.npmmirror.com \
    && npm cache clean --force

# 复制本地预编译产物与运行时静态 HTML/JS 模板
COPY dist ./dist
COPY src/rpa/console.html src/rpa/quality.html src/rpa/screen-panel.html src/rpa/screen-panel.js ./src/rpa/
COPY src/learning/review.html ./src/learning/
COPY scripts/docker-entrypoint.sh ./scripts/docker-entrypoint.sh
COPY scripts/daily_sessions.py scripts/fetch_sessions.py ./scripts/

RUN sed -i 's/\r$//' /app/scripts/docker-entrypoint.sh \
    && chmod +x /app/scripts/docker-entrypoint.sh \
    && mkdir -p /app/knowledge /app/drafts /app/data /app/.rpa-profile

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    RPA_HEADLESS=true \
    RPA_LOW_MEMORY=true \
    RPA_BROWSER_CHANNEL= \
    LANG=zh_CN.UTF-8 \
    LANGUAGE=zh_CN:zh \
    TZ=Asia/Shanghai

EXPOSE 3000

ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
