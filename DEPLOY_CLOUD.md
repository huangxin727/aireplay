# 光谱云诊 AI 客服 · 云端 RPA 部署指南（Ubuntu 24.04 · 2核 2GiB）

本指南针对 **2 核 2 GiB（已安装 Docker 与 SWAP）** 的阿里云 ECS，采用 **无头 Chromium + 内存上限隔离 + 单端口密码鉴权 + 人工接管状态持久化** 方案，避免影响服务器上原有业务。

---

## 一、上传项目与知识库到服务器

建议在服务器上建一个目录，例如 `/opt/crm-aireqlay`：

```bash
ssh root@你的服务器IP
mkdir -p /opt/crm-aireqlay
```

在本地 Windows PowerShell 中，将项目代码与 `knowledge/` 上传（不需要上传 `node_modules/`、`dist/`、`sessions_data/`）：

```powershell
# 可用 WinSCP / FinalShell / scp 上传以下内容到 /opt/crm-aireqlay：
# - package.json、package-lock.json、tsconfig.json
# - Dockerfile、.dockerignore、docker-compose.yml、.env.cloud.example
# - src/、scripts/docker-entrypoint.sh
# - knowledge/（你的知识库文档与已审核案例）
# - drafts/（可选，保留已有回放记录）
```

---

## 二、准备云端配置 `.env.cloud`

登录服务器，复制模板并填写密钥和控制台密码：

```bash
cd /opt/crm-aireqlay
cp .env.cloud.example .env.cloud
nano .env.cloud
```

重点检查这 4 项：
1. `CONSOLE_AUTH_PASSWORD`：务必改为强密码（开启后访问控制台需输入账号 `admin` 和此密码）。
2. `LLM_API_KEY` 与 `VISION_API_KEY`：填入你的阿里云百炼 Token Plan Key（`sk-sp-...`）。
3. `RPA_DRY_RUN=true`、`RPA_AUTO_ONLINE=false`：首次上线保持「演练/待命」模式，确认登录和回复准确后再到控制台切为「全自动发送」。
4. `KB_VECTOR_ENABLED=false`：2G 机器不装 Ollama，先用 BM25 + 规则重排；如果后续想启用云端语义向量，填上百炼常规 Key 即可（`text-embedding-v4`）。

---

## 三、构建并启动容器

```bash
cd /opt/crm-aireqlay
docker compose up -d --build
```

查看启动日志与内存占用：

```bash
docker compose logs -f --tail=80
docker stats --no-stream guangpu-ai-rpa
```

看到 `七鱼客服 AI 控制台已启动` 即代表服务起来了。

---

## 四、首次登录网易七鱼坐席（两种方式任选）

### 方式 A：通过临时 SSH 隧道 + noVNC 远程登录（推荐，可直接处理安全验证）

1. 在 `.env.cloud` 中临时将 `ENABLE_VNC_LOGIN=true`，重启容器：
   ```bash
   sed -i 's/^ENABLE_VNC_LOGIN=.*/ENABLE_VNC_LOGIN=true/' .env.cloud
   docker compose up -d
   ```
2. 在你本地 Windows PowerShell 建立安全 SSH 隧道（不会把 VNC 暴露到公网）：
   ```powershell
   ssh -L 6080:127.0.0.1:6080 root@你的服务器IP
   ```
3. 本地浏览器打开 `http://127.0.0.1:6080/vnc.html`，点击 **Connect**，在画面里正常登录七鱼账号、完成验证码并进入工作台会话页。
4. 登录态会自动保存在 `/opt/crm-aireqlay/.rpa-profile`。完成后把 `ENABLE_VNC_LOGIN` 改回 `false` 并重启，切回最省内存的纯无头模式：
   ```bash
   sed -i 's/^ENABLE_VNC_LOGIN=.*/ENABLE_VNC_LOGIN=false/' .env.cloud
   docker compose up -d
   ```

### 方式 B：直接复用本地登录态
也可以把本地 Windows 已登录好的 `.rpa-profile` 打包上传到 `/opt/crm-aireqlay/.rpa-profile`（跨系统若提示 Cookie 重新验证，切方式 A 扫码即可）。

---

## 五、安全组与公网访问

1. 在阿里云 ECS **安全组** 中放行 TCP `3000` 端口——**强烈建议把「授权对象」只设为你的办公出口 IP**（或者用 Nginx 挂域名 + HTTPS 反代到 `127.0.0.1:3000`）。
2. 不要放行 `6080` 或 `3015` 端口（`docker-compose.yml` 已将其限制为仅本机 `127.0.0.1` 可访问）。
3. 浏览器打开 `http://你的服务器IP:3000/console`，输入 `.env.cloud` 中的 `CONSOLE_AUTH_USER` / `CONSOLE_AUTH_PASSWORD` 即可进入控制台和「质量与学习」页。

---

## 六、日常运维建议

- **观察内存**：运行半天后执行 `free -h` 和 `docker stats --no-stream`，确认宿主机可用内存与 SWAP 健康。
- **定时释放浏览器内存**（可选）：2C2G 长期运行建议加一条凌晨无人咨询时的定时重启（利用已持久化的 `data/session-state.json` 不会丢人工接管状态）：
  ```bash
  # crontab -e 加入（每天凌晨 04:30 重启一次容器释放 Chromium 内存）
  30 4 * * * cd /opt/crm-aireqlay && docker compose restart ai-rpa >/dev/null 2>&1
  ```
- **扩容时机**：待正式全量托管稳定后，若同时保留这台机器上的其他业务，建议将 ECS 升配到 **2 核 4 GiB**。
