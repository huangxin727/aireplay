# 光谱云诊 AI 客服 · 云端部署与自动运维指南（Ubuntu 24.04 · 2核 2GiB）

本指南适用于 **阿里云 ECS（Ubuntu 24.04 · 2 核 2 GiB，已配置 Docker 与 SWAP）**，采用 **无头 Chromium + 容器内存隔离 + 单端口鉴权 + SQLite 持久化 + GitHub Actions 自动测试部署** 方案，保障稳定运行且不覆盖云端知识库与学习成果。

---

## 一、云端目录与持久化卷架构

服务器端部署目录为 `/opt/crm-aireqlay`，`docker-compose.yml` 已做好资源限额（`mem_limit: 950m`、`cpus: '1.5'`）与卷隔离：

| 宿主机路径 | 容器路径 | 说明 |
|---|---|---|
| `./knowledge` | `/app/knowledge` | 正式知识库文档、FAQ 与已审核纠正（发版保护，不被覆盖） |
| `./data` | `/app/data` | SQLite 会话与转接库 `console-records.db`、接管状态 `session-state.json`、动态配置 `runtime-config.json`、7日趋势 `metrics-daily.json`、三层解决率 `resolution-ledger.json`、人工经验队列 `handoff-learning-queue.json` |
| `./.rpa-profile` | `/app/.rpa-profile` | Chromium 持久化登录档案（保存七鱼 Cookie 与简体中文设置） |
| `./sessions_data` | `/app/sessions_data` | 七鱼历史导出会话目录（供云端按需开启案例审核台使用） |
| `./drafts` | `/app/drafts` | 评测回放与离线导出报告 |

---

## 二、首次初始化服务器配置 `.env.cloud`

登录服务器，基于模板创建 `.env.cloud`：

```bash
mkdir -p /opt/crm-aireqlay && cd /opt/crm-aireqlay
cp .env.cloud.example .env.cloud
nano .env.cloud
```

重点检查以下配置项：
1. `CONSOLE_AUTH_USER` / `CONSOLE_AUTH_PASSWORD`：务必设置强密码，保护控制台页面、API 及内置 noVNC 隧道。
2. `LLM_API_KEY` / `VISION_API_KEY`：填入阿里云百炼 Token Plan Key（`sk-sp-...`），默认采用异构极速均衡组合（`deepseek-v4.1-flash` + `qwen3.8-flash` + `qwen3.7-plus`）。
3. `STATE_FILE_PATH=./data/session-state.json`、`CONSOLE_DB_PATH=./data/console-records.db`、`RUNTIME_CONFIG_PATH=./data/runtime-config.json`、`METRICS_FILE_PATH=./data/metrics-daily.json`：确保全部落在 `./data` 卷。
4. `RPA_DRY_RUN=true`、`RPA_AUTO_ONLINE=false`：首次上线建议先演练模式，稳定后直接在控制台一键切换全自动。
5. `ALERT_WEBHOOK_URL`（推荐）：填入企业微信 / 钉钉 / 飞书机器人 `https://` Webhook，异常自动推送具体现象与处理指引，恢复自动发闭环通知（也可在控制台「机器人配置」随时修改并测试）。
6. `ENABLE_VNC_LOGIN=false`：日常保持 `false` 节省内存；需要人工验证时直接在控制台一键按需开启即可。

首次构建启动：
```bash
docker compose up -d --build
docker compose logs -f --tail=80
```

---

## 三、登录云端七鱼坐席与安全验证（两种方式）

### 方式 A：控制台内置 noVNC 安全隧道（推荐，无需 SSH）
1. 浏览器访问 `http://<你的服务器IP>:3000/console` 并登录控制台。
2. 点击「概览 → 七鱼坐席开关 → **登录七鱼**」：
   - 弹窗即时展示云端七鱼浏览器实时画面；
   - 普通账密登录可直接输入账号密码并点「立即登录七鱼」；
   - 若遇到网易易盾 **「点击完成验证」**、滑块或二维码，点击右上角 **「启动 noVNC 远程验证」**，等待 3～6 秒后直接在弹窗画布（或新窗口全屏）中亲自完成验证并登录进入 `/chat/`；
   - 登录完成后点击 **「完成验证 · 关闭画布省内存」**，系统自动保留 Cookie 并热切回低内存无头模式（15 分钟无操作亦会自动回收）。
3. 回到概览点击 **「上线」** 即可。

### 方式 B：备用 SSH 隧道直连（适用于控制台不可达时）
```powershell
# 1. 临时开启容器启动项 VNC
ssh root@<你的服务器IP> "cd /opt/crm-aireqlay && sed -i 's/^ENABLE_VNC_LOGIN=.*/ENABLE_VNC_LOGIN=true/' .env.cloud && docker compose up -d --force-recreate"

# 2. 本机建立 SSH 隧道（6080 仅绑定服务器 127.0.0.1，绝不暴露公网）
ssh -N -L 6080:127.0.0.1:6080 root@<你的服务器IP>
# 浏览器打开 http://127.0.0.1:6080/vnc.html 完成登录

# 3. 完成后关回无头低内存模式
ssh root@<你的服务器IP> "cd /opt/crm-aireqlay && sed -i 's/^ENABLE_VNC_LOGIN=.*/ENABLE_VNC_LOGIN=false/' .env.cloud && docker compose up -d --force-recreate"
```

---

## 四、自动持续部署（GitHub Actions CI/CD）

仓库已内置 [`.github/workflows/deploy-ecs.yml`](.github/workflows/deploy-ecs.yml)，每次推送 `main` 分支都会自动完成完整验证与安全增量上线：

1. **自动质量门禁（`verify`）**：
   - 校验 `console.html` / `quality.html` 内联脚本语法；
   - 执行 `npm run typecheck`、`npm test`（无 `knowledge/` CI 兼容全量测试）与 `npm run build`；
   - 仅打包程序代码与前端静态文件（**绝不打包覆盖云端 `.env.cloud`、`./knowledge`、`./data` 与 `./.rpa-profile`**）。
2. **云端自动备份与更新（`deploy`）**：
   - 上传前自动对云端 `/opt/crm-aireqlay/data` 与配置做滚动备份（保留最近 7 份）；
   - 解压覆盖程序代码并重启容器（优雅停机不触发误报，SQLite 自动恢复全部已转接/待人工记录）；
   - 自动探测 `/health` 接口确认容器健康启动。

### 企业微信部署成功通知

在客服控制台的「机器人配置 → 异常告警 Webhook 地址」填写企业微信群机器人地址，勾选云端持久化并保存。通知通过同机运行的 `guangpu-ai-rpa` 容器读取 `ALERT_WEBHOOK_URL`，持久化配置优先。无需在 GitHub 重复保存地址。清空此配置也会关闭原有异常告警。

| 部署操作 | 发送条件 |
| --- | --- |
| 客服工作流或 `deploy-to-ecs.ps1` | 容器启动且 `/health` 检查通过 |
| 日报入口工作流 | 入口更新或已是当前版本，定时任务唯一且补跑日期未变 |
| `deploy-daily-report.ps1` 正式部署 | 业务包已安装，Cron 服务和定时计划通过校验 |

每个成功流程发送一条通知，标题下方显示「本次更新」，随后列出验收结果、北京时间及提交短号或手动部署标记。两个工作流都成功时会收到两条。失败、跳过、仅重启容器和日报 `-DryRun` 均不发。日报内容仍由独立的 `WECOM_WEBHOOK` 发送，部署通知不会触发日报。

**如何写更新主题**

- 推送到 `main` 时默认取最后一条提交的首行，自动去掉常见的 `fix:`、`feat:` 等前缀和 `[deploy-daily-report]` 标记。用一句话说明用户能感受到的变化。请勿包含客户资料、地址或凭据。
- 同时更新两个模块时，可在提交正文中分行写出各自的主题。以下示例只控制通知文案，日报工作流仍需满足原有触发条件。

  ```text
  Service-Update: 修复客户已发截图时仍被重复追问的问题
  Report-Update: 修复附件发送失败后补跑日期提前推进的问题
  ```

- 从 Actions 手动发布时，填写「更新主题」可覆盖上述内容。使用 PowerShell 部署时，可向任一部署脚本附加 `-UpdateTopic '修复日报附件命名'`。本地脚本未填写时使用模块默认说明。
- 群通知只展示一行，最多 80 个字符。没有可用主题、检测到网址或常见密钥赋值时，改用模块默认说明。

在 Actions 的运行注释或手动部署日志查看结果。只有企微返回 `errcode=0` 才记录「部署通知已获企业微信确认」。容器不可用、地址缺失或非企微地址、接口拒收和超时均不改变部署结果。通知不自动重试，请先核对目标群及配置，避免为补发通知而重新部署。

### GitHub Repository Secrets 配置项
在 GitHub 仓库 `Settings → Secrets and variables → Actions` 中配置：
- `ECS_HOST`：服务器公网 IP
- `ECS_USER`：登录用户名（默认 `root`）
- `ECS_SSH_KEY` 或 `ECS_PASSWORD`：SSH 私钥（推荐）或登录密码

### 本地手动增量部署脚本（备用）
如需从本地同步文档或回拉云端学习成果，可使用 [`deploy/deploy-to-ecs.ps1`](deploy/deploy-to-ecs.ps1)：
```powershell
.\deploy\deploy-to-ecs.ps1 -Mode code          # 仅更新程序代码（保护云端知识库与学习数据）
.\deploy\deploy-to-ecs.ps1 -Mode docs          # 同步本地基础知识库文档（不覆盖人工纠正与审核案例）
.\deploy\deploy-to-ecs.ps1 -PullLearning       # 从云端回拉已审核学习成果与配置备份到本地
```

---

## 五、安全组与日常运维建议

1. **端口安全**：阿里云安全组仅放行 TCP `3000`（强烈建议限制来源为办公出口 IP，或前置 Nginx HTTPS 反代）；**切勿放行 `6080` 与 `3015` 端口**。
2. **独立坐席账号**：建议在七鱼后台为云端 AI 分配独立坐席子账号，避免与本地电脑互相挤号频繁触发人机验证。
3. **健康探针与监控**：
   - `GET /health`：返回 6 项细分健康状态 JSON；
   - `GET /health/ready`：业务未就绪时返回 HTTP `503`，可直接接入外部存活监控。
4. **内存观察与可选定时重启**：
   ```bash
   free -h && docker stats --no-stream guangpu-ai-rpa
   ```
   2C2G 环境下可选配置凌晨 04:30 定时重启释放浏览器内存（接管状态、SQLite 转接记录与登录态均完整保留）：
   ```bash
   30 4 * * * cd /opt/crm-aireqlay && docker compose restart ai-rpa >/dev/null 2>&1
   ```
