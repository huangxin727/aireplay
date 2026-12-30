param(
  [string]$ServerIp = "8.163.107.105",
  [string]$User = "root",
  [string]$RemoteDir = "/opt/crm-aireqlay",
  [int]$ConsolePort = 3000,
  [bool]$UpdateCloudEnv = $true,
  [bool]$IncludeRepliesAndGuides = $true
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$ArchivePath = Join-Path $env:TEMP "crm-kb-json-sync-$Stamp.tar.gz"

# 严格白名单：仅同步 6 份纯 JSON 知识资产，及可选的常用语 Excel + 已复核图解指南（.png / .approved.json）
# 绝不触碰 .reviewed-cases / .console-rules / 人工现场补充知识库.xlsx / data
$TargetFiles = @(
  "knowledge/.manual-image-guides.json",
  "knowledge/.approved-playbooks.json",
  "knowledge/.code-facts.approved.json",
  "knowledge/.lookup-tables.json",
  "knowledge/.collect-handoff-flows.json",
  "knowledge/.similar-questions.json"
)

if ($IncludeRepliesAndGuides) {
  $TargetFiles += "knowledge/七鱼官方常用语知识库.xlsx"
  $FieldGuidesDir = Join-Path $ProjectRoot "knowledge/.field-guides"
  if (Test-Path $FieldGuidesDir -PathType Container) {
    $guideFiles = Get-ChildItem -Path $FieldGuidesDir -File | Where-Object {
      $_.Name -like "*.png" -or $_.Name -like "*.approved.json"
    } | Sort-Object Name
    foreach ($gf in $guideFiles) {
      $TargetFiles += ("knowledge/.field-guides/{0}" -f $gf.Name)
    }
  }
}

Write-Host "1/4 检查本地待同步的知识资产（白名单）..." -ForegroundColor Cyan
$ExistingItems = @()
foreach ($rel in $TargetFiles) {
  $abs = Join-Path $ProjectRoot $rel
  if (Test-Path $abs -PathType Leaf) {
    $kb = [Math]::Round((Get-Item $abs).Length / 1KB, 1)
    Write-Host ("  [OK] {0} ({1} KB)" -f $rel, $kb) -ForegroundColor Green
    $ExistingItems += $rel
  } else {
    Write-Host ("  [跳过] 本地不存在: {0}" -f $rel) -ForegroundColor DarkYellow
  }
}

if ($ExistingItems.Count -eq 0) {
  throw "本地未找到任何可同步的知识资产文件，已中止。"
}

Write-Host ("2/4 打包 {0} 份知识资产..." -f $ExistingItems.Count) -ForegroundColor Cyan
Push-Location $ProjectRoot
try {
  if (Test-Path $ArchivePath) { Remove-Item -Force $ArchivePath }
  & tar -czf $ArchivePath @ExistingItems
  if ($LASTEXITCODE -ne 0) { throw "tar 打包 JSON 知识资产失败" }
} finally {
  Pop-Location
}

$archiveKb = [Math]::Round((Get-Item $ArchivePath).Length / 1KB, 1)
Write-Host ("3/4 上传知识包 ({0} KB) 到 {1}@{2}:{3}..." -f $archiveKb, $User, $ServerIp, $RemoteDir) -ForegroundColor Cyan
ssh "${User}@${ServerIp}" "mkdir -p ${RemoteDir}/knowledge ${RemoteDir}/backups"
if ($LASTEXITCODE -ne 0) { throw "SSH 创建远端目录失败" }

scp $ArchivePath "${User}@${ServerIp}:${RemoteDir}/kb-json-sync.tar.gz"
if ($LASTEXITCODE -ne 0) { throw "SCP 上传知识包失败" }

$UpdateEnvFlag = if ($UpdateCloudEnv) { "1" } else { "0" }

$RemoteScript = @'
set -euo pipefail
cd __REMOTE_DIR__

# === 1. 自动备份云端现有 knowledge/.*.json、常用语表、.field-guides 与 .env.cloud（滚动保留最近 10 份） ===
mkdir -p backups knowledge
BACKUP_STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP_FILE="backups/kb-json-pre-sync-${BACKUP_STAMP}.tar.gz"
BACKUP_ITEMS=()
[ -f .env.cloud ] && BACKUP_ITEMS+=(.env.cloud)
for f in knowledge/.*.json; do
  [ -f "$f" ] && BACKUP_ITEMS+=("$f")
done
[ -f "knowledge/七鱼官方常用语知识库.xlsx" ] && BACKUP_ITEMS+=("knowledge/七鱼官方常用语知识库.xlsx")
[ -d "knowledge/.field-guides" ] && BACKUP_ITEMS+=("knowledge/.field-guides")
if [ ${#BACKUP_ITEMS[@]} -gt 0 ]; then
  tar -czf "${BACKUP_FILE}" "${BACKUP_ITEMS[@]}"
  echo "已自动备份云端原知识资产与 .env.cloud：__REMOTE_DIR__/${BACKUP_FILE}"
  ls -1t backups/kb-json-pre-sync-*.tar.gz 2>/dev/null | tail -n +11 | xargs -r rm -f || true
else
  echo "云端尚无旧知识资产或 .env.cloud，跳过备份。"
fi

# === 2. 仅解压白名单资产（绝不覆盖 .reviewed-cases / .console-rules / 人工现场补充知识库.xlsx / data） ===
tar -xzf kb-json-sync.tar.gz
rm -f kb-json-sync.tar.gz
echo "已更新云端知识资产："
ls -lh knowledge/.manual-image-guides.json knowledge/.approved-playbooks.json knowledge/.code-facts.approved.json knowledge/.lookup-tables.json knowledge/.collect-handoff-flows.json knowledge/.similar-questions.json "knowledge/七鱼官方常用语知识库.xlsx" 2>/dev/null || true
ls -lh knowledge/.field-guides/*.png knowledge/.field-guides/*.approved.json 2>/dev/null || true

# === 3. 可选：安全增量更新 .env.cloud 中的非敏感模型与检索项（严禁覆盖 Key/密码/Webhook） ===
upsert_env_key() {
  local file="$1"
  local key="$2"
  local val="$3"
  if grep -q "^${key}=" "$file"; then
    awk -v k="$key" -v v="$val" 'BEGIN{FS=OFS="="} $1==k{$0=k"="v} {print}' "$file" > "${file}.tmp"
    mv "${file}.tmp" "$file"
  else
    printf '\n%s=%s\n' "$key" "$val" >> "$file"
  fi
}

if [ "__UPDATE_ENV__" = "1" ]; then
  if [ -f .env.cloud ]; then
    echo "正在安全增量更新 .env.cloud 模型与检索参数（保留所有已有 Key/密码/Webhook 不变）..."
    upsert_env_key .env.cloud "LLM_MODEL" "qwen3.8-max"
    upsert_env_key .env.cloud "LLM_VERIFY_MODEL" "qwen3.8-flash"
    upsert_env_key .env.cloud "LLM_ROUTER_MODEL" "qwen3.8-flash"
    upsert_env_key .env.cloud "LLM_INLINE_VERIFY" "true"
    upsert_env_key .env.cloud "VISION_MODEL" "qwen3.8-max"
    upsert_env_key .env.cloud "ASR_MODEL" "qwen-audio-3.0-asr-flash"
    upsert_env_key .env.cloud "KB_VECTOR_ENABLED" "false"
    upsert_env_key .env.cloud "KB_CATALOG_ROUTING_ENABLED" "true"
    upsert_env_key .env.cloud "KB_MIN_SCORE" "0.30"
    upsert_env_key .env.cloud "KB_TOP_K" "6"
    upsert_env_key .env.cloud "RPA_SEND_HANDOFF_MESSAGE" "false"
    echo "当前已生效的模型/检索配置项（仅打印非敏感键）："
    grep -E '^(LLM_MODEL|LLM_VERIFY_MODEL|LLM_ROUTER_MODEL|LLM_INLINE_VERIFY|VISION_MODEL|ASR_MODEL|KB_VECTOR_ENABLED|KB_CATALOG_ROUTING_ENABLED|KB_MIN_SCORE|KB_TOP_K|RPA_SEND_HANDOFF_MESSAGE)=' .env.cloud || true
  else
    echo "警告：云端未找到 .env.cloud，跳过环境变量更新（请先运行 deploy-to-ecs.ps1 初始化）。" >&2
  fi
fi

# === 4. 重启/重载容器并探测 /health ===
if [ "__UPDATE_ENV__" = "1" ] && [ -f .env.cloud ]; then
  echo "正在重载容器以使新版 .env.cloud 与知识资产同步生效..."
  CONSOLE_PORT=__CONSOLE_PORT__ docker compose up -d --force-recreate ai-rpa
else
  echo "正在重启 guangpu-ai-rpa 容器以加载最新知识资产..."
  docker restart guangpu-ai-rpa
fi

echo "等待 /health 就绪探针..."
HEALTH_OK=0
for i in $(seq 1 25); do
  if curl -fsS "http://127.0.0.1:__CONSOLE_PORT__/health" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  sleep 2
done

if [ "${HEALTH_OK}" != "1" ]; then
  echo "错误：容器重启后未通过 /health 探针，输出最近 50 行日志供排查：" >&2
  docker logs --tail=50 guangpu-ai-rpa >&2 || true
  exit 1
fi

echo "健康探针返回："
curl -fsS "http://127.0.0.1:__CONSOLE_PORT__/health"
echo ""
'@

$RemoteScript = $RemoteScript.
  Replace("__REMOTE_DIR__", $RemoteDir).
  Replace("__CONSOLE_PORT__", [string]$ConsolePort).
  Replace("__UPDATE_ENV__", $UpdateEnvFlag)

Write-Host "4/4 正在云端执行备份、同步与容器重启..." -ForegroundColor Cyan
$RemoteScript -replace "`r`n", "`n" | ssh "${User}@${ServerIp}" "bash -s"
if ($LASTEXITCODE -ne 0) { throw "云端同步或重启失败" }

Remove-Item -Force $ArchivePath -ErrorAction SilentlyContinue
Write-Host ("同步完成！知识资产已生效，控制台：http://{0}:{1}/console" -f $ServerIp, $ConsolePort) -ForegroundColor Green
