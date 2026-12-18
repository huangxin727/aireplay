#!/usr/bin/env sh
set -eu

# 清理可能残留的 Chromium 锁文件（容器异常重启后避免无法复用登录态目录）
PROFILE_DIR="${RPA_USER_DATA_DIR:-/app/.rpa-profile}"
rm -f "${PROFILE_DIR}/SingletonLock" "${PROFILE_DIR}/SingletonSocket" "${PROFILE_DIR}/SingletonCookie" 2>/dev/null || true

# 仅在首次登录或需要人工处理七鱼安全验证时开启轻量 noVNC（默认关闭，0 额外内存占用）
if [ "${ENABLE_VNC_LOGIN:-false}" = "true" ]; then
  export DISPLAY=:99
  export RPA_HEADLESS=false
  echo "[entrypoint] ENABLE_VNC_LOGIN=true，启动临时 Xvfb + x11vnc + noVNC (仅绑定本机 6080)..."
  Xvfb :99 -screen 0 1440x900x24 -ac +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &
  sleep 1
  x11vnc -display :99 -forever -shared -nopw -listen 127.0.0.1 -rfbport 5900 >/tmp/x11vnc.log 2>&1 &
  websockify --web=/usr/share/novnc 6080 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &
  echo "[entrypoint] 远程登录画布已就绪，请通过 SSH 隧道打开 http://127.0.0.1:6080/vnc.html"
fi

exec node --max-old-space-size="${NODE_MAX_OLD_SPACE_MB:-320}" dist/rpa/index.js
