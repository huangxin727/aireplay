param(
  [string]$ServerIp = "8.163.107.105",
  [string]$User = "root",
  [string]$RemoteDir = "/opt/crm-aireqlay",
  [int]$ConsolePort = 3000,
  [ValidateSet("code", "docs", "full")]
  [string]$Mode = "code",
  [switch]$SkipKnowledge,
  [switch]$PullLearning,
  [ValidateLength(0, 200)][string]$UpdateTopic = ''
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ArchivePath = Join-Path $env:TEMP "crm-aireqlay-deploy.tar.gz"
$LocalEnvPath = Join-Path $ProjectRoot ".env"

# 兼容旧习惯：传 -SkipKnowledge 时强制走仅程序更新模式
if ($SkipKnowledge) {
  $Mode = "code"
}

# === 专项模式：一键拉取云端人工学习成果与运行配置到本地备份 ===
if ($PullLearning) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $localBackupDir = Join-Path $ProjectRoot "backups\cloud-pull-$stamp"
  $localPullTar = Join-Path $env:TEMP "crm-aireqlay-learning-$stamp.tar.gz"
  New-Item -ItemType Directory -Force -Path $localBackupDir | Out-Null

  Write-Host "正在打包并拉取云端学习成果与配置 (${User}@${ServerIp}:${RemoteDir})..." -ForegroundColor Cyan
  $pullScript = @'
set -euo pipefail
cd __REMOTE_DIR__
ITEMS=()
[ -d data ] && ITEMS+=(data)
[ -d knowledge/.reviewed-cases ] && ITEMS+=(knowledge/.reviewed-cases)
[ -d knowledge/.console-rules ] && ITEMS+=(knowledge/.console-rules)
[ -f knowledge/人工现场补充知识库.xlsx ] && ITEMS+=(knowledge/人工现场补充知识库.xlsx)
for f in knowledge/.*.json; do
  [ -f "$f" ] && ITEMS+=("$f")
done
if [ ${#ITEMS[@]} -eq 0 ]; then
  echo "云端暂无学习成果文件" >&2
  exit 1
fi
tar -czf /tmp/crm-learning-pull.tar.gz "${ITEMS[@]}"
'@
  $pullScript = $pullScript.Replace("__REMOTE_DIR__", $RemoteDir)
  $pullScript -replace "`r`n", "`n" | ssh "${User}@${ServerIp}" "bash -s"
  if ($LASTEXITCODE -ne 0) { throw "云端打包学习成果失败" }

  scp "${User}@${ServerIp}:/tmp/crm-learning-pull.tar.gz" $localPullTar
  if ($LASTEXITCODE -ne 0) { throw "拉取学习成果失败" }
  ssh "${User}@${ServerIp}" "rm -f /tmp/crm-learning-pull.tar.gz" | Out-Null

  & tar -xzf $localPullTar -C $localBackupDir
  Remove-Item -Force $localPullTar -ErrorAction SilentlyContinue
  Write-Host "云端学习成果已安全拉取到：$localBackupDir" -ForegroundColor Green
  exit 0
}

function Get-LocalEnvValue([string]$Key) {
  if (-not (Test-Path $LocalEnvPath)) { return "" }
  foreach ($line in Get-Content $LocalEnvPath -Encoding UTF8) {
    if ($line -match "^${Key}=(.*)$") {
      return $Matches[1].Trim()
    }
  }
  return ""
}

$modeDesc = switch ($Mode) {
  "code" { "仅程序与前端更新（不动云端知识库与学习数据）" }
  "docs" { "程序 + 基础文档库更新（严格保护云端人工纠正与已审核案例）" }
  "full" { "全量初始化更新（含完整 knowledge/，覆盖前自动备份云端数据）" }
}
Write-Host "部署模式：[$Mode] $modeDesc" -ForegroundColor Yellow

Write-Host "1/4 本地编译 TypeScript（避免在 2C2G 服务器上编译占内存）..." -ForegroundColor Cyan
Push-Location $ProjectRoot
try {
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build 失败" }

  Write-Host "2/4 按分层规则打包部署文件..." -ForegroundColor Cyan
  if (Test-Path $ArchivePath) { Remove-Item -Force $ArchivePath }

  $packItems = @(
    "package.json",
    "package-lock.json",
    "Dockerfile",
    ".dockerignore",
    "docker-compose.yml",
    ".env.cloud.example",
    "deploy/notify-deployment.mjs",
    "dist",
    "src/rpa/console.html",
    "src/rpa/quality.html",
    "src/rpa/screen-panel.html",
    "src/rpa/screen-panel.js",
    "src/learning/review.html",
    "scripts/daily_sessions.py",
    "scripts/fetch_sessions.py",
    "scripts/docker-entrypoint.sh"
  )

  # 若本地有最新长对话评测报告（<30KB），一并同步到云端供 /quality 看板查看
  if (Test-Path (Join-Path $ProjectRoot "drafts/long-eval-run.json")) {
    $packItems += "drafts/long-eval-run.json"
  }

  $tarExcludes = @()
  if ($Mode -eq "docs" -and (Test-Path (Join-Path $ProjectRoot "knowledge"))) {
    # 仅同步基础文档库，严格排除云端学习成果文件，杜绝覆盖线上人工纠错与已审核案例
    $tarExcludes = @(
      "--exclude=knowledge/.reviewed-cases",
      "--exclude=knowledge/.console-rules",
      "--exclude=knowledge/.*.json",
      "--exclude=knowledge/.kb-images",
      "--exclude=knowledge/人工现场补充知识库.xlsx"
    )
    $packItems += "knowledge"
  } elseif ($Mode -eq "full" -and (Test-Path (Join-Path $ProjectRoot "knowledge"))) {
    $packItems += "knowledge"
  }

  & tar @tarExcludes -czf $ArchivePath @packItems
  if ($LASTEXITCODE -ne 0) { throw "tar 打包失败" }
} finally {
  Pop-Location
}

$llmApiKey = Get-LocalEnvValue "LLM_API_KEY"
$visionApiKey = Get-LocalEnvValue "VISION_API_KEY"
if (-not $visionApiKey) { $visionApiKey = $llmApiKey }
$workbenchUrl = Get-LocalEnvValue "RPA_WORKBENCH_URL"
if (-not $workbenchUrl) { $workbenchUrl = "https://ysb08.qiyukf.com/chat/" }

$sizeMb = [Math]::Round((Get-Item $ArchivePath).Length / 1MB, 2)
Write-Host "3/4 上传部署包 (${sizeMb} MB) 到 ${User}@${ServerIp}:${RemoteDir}..." -ForegroundColor Cyan
ssh "${User}@${ServerIp}" "mkdir -p ${RemoteDir}/data ${RemoteDir}/drafts ${RemoteDir}/.rpa-profile ${RemoteDir}/backups ${RemoteDir}/sessions_data"
if ($LASTEXITCODE -ne 0) { throw "SSH 创建目录失败" }

scp $ArchivePath "${User}@${ServerIp}:${RemoteDir}/app.tar.gz"
if ($LASTEXITCODE -ne 0) { throw "SCP 上传失败" }

$RemoteScript = @'
set -euo pipefail
cd __REMOTE_DIR__

# === 部署前自动备份云端数据与人工学习成果（滚动保留最近 7 份） ===
mkdir -p backups
BACKUP_STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP_FILE="backups/backup-${BACKUP_STAMP}.tar.gz"
BACKUP_ITEMS=()
[ -f .env.cloud ] && BACKUP_ITEMS+=(.env.cloud)
[ -d data ] && BACKUP_ITEMS+=(data)
[ -d knowledge/.reviewed-cases ] && BACKUP_ITEMS+=(knowledge/.reviewed-cases)
[ -d knowledge/.console-rules ] && BACKUP_ITEMS+=(knowledge/.console-rules)
[ -f knowledge/人工现场补充知识库.xlsx ] && BACKUP_ITEMS+=(knowledge/人工现场补充知识库.xlsx)
for f in knowledge/.*.json; do
  [ -f "$f" ] && BACKUP_ITEMS+=("$f")
done
if [ ${#BACKUP_ITEMS[@]} -gt 0 ]; then
  tar -czf "${BACKUP_FILE}" "${BACKUP_ITEMS[@]}"
  echo "已自动备份云端配置与学习成果：__REMOTE_DIR__/${BACKUP_FILE}"
  echo "（如需回滚配置与学习数据：tar -xzf __REMOTE_DIR__/${BACKUP_FILE} -C __REMOTE_DIR__ && docker compose restart）"
  ls -1t backups/backup-*.tar.gz 2>/dev/null | tail -n +8 | xargs -r rm -f || true
fi

tar -xzf app.tar.gz
rm -f app.tar.gz

echo "检查宿主机内存与端口占用..."
free -h
if ss -ltn | grep -q ":__CONSOLE_PORT__ "; then
  if ! docker ps --format '{{.Names}}' | grep -q '^guangpu-ai-rpa$'; then
    echo "错误：宿主机端口 __CONSOLE_PORT__ 已被其他进程占用，请更换 -ConsolePort 后重试！" >&2
    exit 1
  fi
fi

if [ ! -f .env.cloud ]; then
  CONSOLE_PW=$(openssl rand -base64 12 | tr -dc 'A-Za-z0-9' | head -c 16)
  cp .env.cloud.example .env.cloud
  sed -i "s|^CONSOLE_AUTH_PASSWORD=.*|CONSOLE_AUTH_PASSWORD=${CONSOLE_PW}|" .env.cloud
  if [ -n '__LLM_KEY__' ]; then
    grep -v '^LLM_API_KEY=' .env.cloud > .env.cloud.tmp && mv .env.cloud.tmp .env.cloud
    printf '\nLLM_API_KEY=%s\n' '__LLM_KEY__' >> .env.cloud
  fi
  if [ -n '__VISION_KEY__' ]; then
    grep -v '^VISION_API_KEY=' .env.cloud > .env.cloud.tmp && mv .env.cloud.tmp .env.cloud
    printf 'VISION_API_KEY=%s\n' '__VISION_KEY__' >> .env.cloud
  fi
  if [ -n '__WORKBENCH_URL__' ]; then
    grep -v '^RPA_WORKBENCH_URL=' .env.cloud > .env.cloud.tmp && mv .env.cloud.tmp .env.cloud
    printf 'RPA_WORKBENCH_URL=%s\n' '__WORKBENCH_URL__' >> .env.cloud
  fi
  echo "========================================================"
  echo "首次部署已自动生成 .env.cloud！"
  echo "控制台登录账号: admin"
  echo "控制台登录密码: ${CONSOLE_PW}"
  echo "（请妥善保存，随时可在 __REMOTE_DIR__/.env.cloud 查看或修改）"
  echo "========================================================"
else
  echo "检测到已有 .env.cloud，保留现网配置不覆盖（如需查看密码可运行: grep CONSOLE_AUTH_PASSWORD __REMOTE_DIR__/.env.cloud）。"
fi

echo "4/4 构建并启动 Docker 容器（限制内存 950m，保护原有轻记账服务）..."
CONSOLE_PORT=__CONSOLE_PORT__ docker compose up -d --build
docker image prune -f >/dev/null 2>&1 || true

echo "等待服务健康检查..."
HEALTH_OK=0
for i in $(seq 1 25); do
  if curl -fsS "http://127.0.0.1:__CONSOLE_PORT__/health" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  sleep 2
done

if [ "${HEALTH_OK}" != "1" ]; then
  echo "服务未在预期时间内通过健康检查，输出容器最近日志供排查：" >&2
  docker logs --tail=60 guangpu-ai-rpa >&2 || true
  exit 1
fi

curl -fsS "http://127.0.0.1:__CONSOLE_PORT__/health"
echo ""
docker stats --no-stream guangpu-ai-rpa || true
echo "部署完成！控制台地址: http://__SERVER_IP__:__CONSOLE_PORT__/console"
timeout 15s docker exec -i guangpu-ai-rpa node --input-type=module - service "" "__B64_TOPIC__" < deploy/notify-deployment.mjs || echo "客服部署通知未确认"
'@

$RemoteScript = $RemoteScript.
  Replace("__B64_TOPIC__", [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($UpdateTopic))).
  Replace("__REMOTE_DIR__", $RemoteDir).
  Replace("__SERVER_IP__", $ServerIp).
  Replace("__CONSOLE_PORT__", [string]$ConsolePort).
  Replace("__LLM_KEY__", $llmApiKey).
  Replace("__VISION_KEY__", $visionApiKey).
  Replace("__WORKBENCH_URL__", $workbenchUrl)

Write-Host "正在远程执行部署（请再输入一次 root 密码）..." -ForegroundColor Cyan
$RemoteScript -replace "`r`n", "`n" | ssh "${User}@${ServerIp}" "bash -s"
if ($LASTEXITCODE -ne 0) { throw "远程部署脚本执行失败" }

Remove-Item -Force $ArchivePath -ErrorAction SilentlyContinue
Write-Host "全部完成！访问控制台：http://${ServerIp}:${ConsolePort}/console （业务就绪探针：/health/ready）" -ForegroundColor Green
