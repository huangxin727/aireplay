<#
.SYNOPSIS
    光谱云诊「每日会话质量日报」一键部署到阿里云 ECS（独立 Python venv + 每晚 21:10 Cron）

.DESCRIPTION
    将云函数部署包中的 7 个核心 Python 业务脚本上传到 ECS 的 /opt/spectrum-daily-report，
    自动安装匹配 Ubuntu Python 版本的独立 venv (pandas + openpyxl)、生成 .env 与运行脚本、
    设置北京时间 Asia/Shanghai 与每晚 21:10 定时任务（幂等不重复）。

.EXAMPLE
    # 先在临时目录中验证拉取与分析，不更新正式代码、补跑日期或定时任务，不推企微群
    .\deploy\deploy-daily-report.ps1 -DryRun
    # 验证成功后再部署
    .\deploy\deploy-daily-report.ps1

.EXAMPLE
    # 后续只更新 .py 规则脚本（保留云端 .env 密钥，跳过依赖安装）
    .\deploy\deploy-daily-report.ps1 -SkipDeps
#>

[CmdletBinding()]
param(
    [string]$ServerHost = '8.163.107.105',
    [string]$ServerUser = 'root',
    [string]$SourceDir = 'd:\workbuddy\2026-09-18-21-48-44\光谱云诊日报_云函数部署包_20261220\光谱云诊日报_云函数部署包_20261220',
    [string]$RemoteDir = '/opt/spectrum-daily-report',
    [string]$WecomWebhook = '',
    [string]$QiyuAppKey = '',
    [string]$QiyuAppSecret = '',
    [string]$CronExpr = '10 21 * * *',
    [switch]$SkipDeps,
    [switch]$DryRun,
    [ValidateLength(0, 200)][string]$UpdateTopic = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# 若命令行未显式传密钥，自动从本机被 .gitignore 排除的 .env.daily-report 读取（绝不把密钥写进 Git 脚本）
$projectRoot = Split-Path -Parent $PSScriptRoot
$localSecretFile = Join-Path $projectRoot '.env.daily-report'
if (Test-Path -LiteralPath $localSecretFile -PathType Leaf) {
    foreach ($rawLine in Get-Content -LiteralPath $localSecretFile -Encoding UTF8) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        $idx = $line.IndexOf('=')
        if ($idx -le 0) { continue }
        $k = $line.Substring(0, $idx).Trim()
        $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
        if ($k -eq 'WECOM_WEBHOOK' -and -not $WecomWebhook) { $WecomWebhook = $v }
        elseif ($k -eq 'QIYU_APP_KEY' -and -not $QiyuAppKey) { $QiyuAppKey = $v }
        elseif ($k -eq 'QIYU_APP_SECRET' -and -not $QiyuAppSecret) { $QiyuAppSecret = $v }
    }
}

$requiredFiles = @(
    'index.py',
    'daily_report.py',
    'quality_analysis.py',
    'auto_refund_risk.py',
    'topic_analysis.py',
    'self_check.py',
    'wecom_push.py'
)

Write-Host '=== 光谱云诊 · 每日会话质量日报 ECS 一键部署 ===' -ForegroundColor Cyan

if (-not (Test-Path -LiteralPath $SourceDir -PathType Container)) {
    throw "未找到源目录：$SourceDir`n请用 -SourceDir 指定包含 daily_report.py 的目录。"
}

foreach ($name in $requiredFiles) {
    $full = Join-Path $SourceDir $name
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
        throw "缺少必要文件：$full"
    }
}

$target = "$ServerUser@$ServerHost"
$tmpArchive = Join-Path ([System.IO.Path]::GetTempPath()) ("spectrum-daily-report-" + [Guid]::NewGuid().ToString('N').Substring(0, 8) + ".tar.gz")
$remoteArchive = '/tmp/' + [System.IO.Path]::GetFileName($tmpArchive)

try {
    Write-Host "[1/3] 打包 7 个核心 Python 脚本（跳过 Windows/SCF 旧依赖目录）..." -ForegroundColor Yellow
    $tarArgs = @('-czf', $tmpArchive, '-C', $SourceDir) + $requiredFiles + @('-C', $PSScriptRoot, 'report_runner.py', 'notify-deployment.mjs')
    & tar @tarArgs
    if ($LASTEXITCODE -ne 0) {
        throw "tar 打包失败（退出码 $LASTEXITCODE）"
    }

    Write-Host "[2/3] 上传代码包到 $target ..." -ForegroundColor Yellow
    & scp $tmpArchive "${target}:$remoteArchive"
    if ($LASTEXITCODE -ne 0) {
        throw "scp 上传失败（退出码 $LASTEXITCODE）"
    }

    # 用 Base64 安全传递含特殊字符的环境变量与 Cron，避免远程 Shell 转义问题
    $b64Webhook = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($WecomWebhook.Trim()))
    $b64AppKey = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($QiyuAppKey.Trim()))
    $b64AppSecret = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($QiyuAppSecret.Trim()))
    $b64Cron = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($CronExpr.Trim()))
    $skipDepsFlag = if ($SkipDeps) { '1' } else { '0' }
    $dryRunFlag = if ($DryRun) { '1' } else { '0' }

    $remoteScript = @'
#!/usr/bin/env bash
set -euo pipefail
umask 077

REMOTE_DIR="__REMOTE_DIR__"
SKIP_DEPS="__SKIP_DEPS__"
DRY_RUN="__DRY_RUN__"
WECOM_WEBHOOK_VAL="$(printf '%s' '__B64_WEBHOOK__' | base64 -d)"
QIYU_KEY_VAL="$(printf '%s' '__B64_APPKEY__' | base64 -d)"
QIYU_SECRET_VAL="$(printf '%s' '__B64_APPSECRET__' | base64 -d)"
CRON_EXPR="$(printf '%s' '__B64_CRON__' | base64 -d)"

PROD_DIR="$REMOTE_DIR"
ARCHIVE="__REMOTE_ARCHIVE__"
if [ "$DRY_RUN" = "1" ]; then
  REMOTE_DIR="$(mktemp -d /tmp/spectrum-report-test.XXXXXXXX)"
  readonly TEST_DIR="$REMOTE_DIR"
  trap '[[ "$TEST_DIR" == /tmp/spectrum-report-test.???????? ]] && rm -rf -- "$TEST_DIR"' EXIT
  if [ -f "$PROD_DIR/.env" ]; then cp "$PROD_DIR/.env" "$REMOTE_DIR/.env"; fi
  if [ -x "$PROD_DIR/.venv/bin/python" ] && [ -x "$PROD_DIR/.venv/bin/pip" ]; then
    ln -s "$PROD_DIR/.venv" "$REMOTE_DIR/.venv"
    SKIP_DEPS=1
  fi
elif ! command -v flock >/dev/null; then
  echo "[remote] 缺少 flock，未安装日报定时任务。" >&2
  exit 1
fi
mkdir -p "$REMOTE_DIR/out"
tar -xzf "$ARCHIVE" -C "$REMOTE_DIR"
rm -f -- "$ARCHIVE"

# 1. 配置独立 Python 虚拟环境（不污染系统 Python，不冲突 Docker）
if [ "$SKIP_DEPS" != "1" ] || [ ! -x "$REMOTE_DIR/.venv/bin/pip" ]; then
  echo "[remote] 安装/检查 python3-venv (ensurepip) 与 pandas / openpyxl..."
  if ! python3 -c "import ensurepip" >/dev/null 2>&1; then
    PY_VER="$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq </dev/null
    apt-get install -y -qq "python${PY_VER}-venv" </dev/null || apt-get install -y -qq python3-venv </dev/null
  fi
  if [ ! -x "$REMOTE_DIR/.venv/bin/pip" ]; then
    rm -rf "$REMOTE_DIR/.venv"
    python3 -m venv "$REMOTE_DIR/.venv" </dev/null
  fi
  "$REMOTE_DIR/.venv/bin/pip" install --quiet --upgrade pip -i https://mirrors.aliyun.com/pypi/simple/ </dev/null
  "$REMOTE_DIR/.venv/bin/pip" install --quiet -i https://mirrors.aliyun.com/pypi/simple/ pandas openpyxl </dev/null
fi

# 2. 幂等生成或增量更新 .env（未传参数时保留服务器上已有密钥）
ENV_FILE="$REMOTE_DIR/.env"
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<EOF
TZ=Asia/Shanghai
REPORT_OUT_DIR=$REMOTE_DIR/out
REPORT_STATE_FILE=$REMOTE_DIR/out/last_report_date.txt
WECOM_WEBHOOK=
EOF
fi

upsert_env() {
  local key="$1"
  local val="$2"
  if [ -z "$val" ]; then
    return 0
  fi
  python3 - "$ENV_FILE" "$key" "$val" <<'PYEOF'
import sys
path, key, val = sys.argv[1], sys.argv[2], sys.argv[3]
lines = []
found = False
with open(path, 'r', encoding='utf-8') as f:
    for raw in f:
        if raw.startswith(key + '='):
            lines.append(f'{key}={val}\n')
            found = True
        else:
            lines.append(raw)
if not found:
    lines.append(f'{key}={val}\n')
with open(path, 'w', encoding='utf-8') as f:
    f.writelines(lines)
PYEOF
}

upsert_env "TZ" "Asia/Shanghai"
upsert_env "REPORT_OUT_DIR" "$REMOTE_DIR/out"
upsert_env "REPORT_STATE_FILE" "$REMOTE_DIR/out/last_report_date.txt"
upsert_env "WECOM_WEBHOOK" "$WECOM_WEBHOOK_VAL"
upsert_env "QIYU_APP_KEY" "$QIYU_KEY_VAL"
upsert_env "QIYU_APP_SECRET" "$QIYU_SECRET_VAL"
chmod 600 "$ENV_FILE"

if [ "$DRY_RUN" = "1" ]; then
  cd "$REMOTE_DIR"
  set -a
  source "$ENV_FILE"
  set +a
  REPORT_STATE_FILE="$PROD_DIR/out/last_report_date.txt" "$REMOTE_DIR/.venv/bin/python" "$REMOTE_DIR/report_runner.py" --dry-run </dev/null
  exit 0
fi

# 3. 生成定时运行入口脚本（nice -n 10 降低 CPU 优先级，不影响在线 RPA）
cat > "$REMOTE_DIR/run_daily.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
cd "$REMOTE_DIR"
set -a
source "$ENV_FILE"
set +a
echo "====== \$(date '+%F %T %Z') 启动光谱云诊日报 ======"
exec flock -n "$REMOTE_DIR/out/report.lock" nice -n 10 "$REMOTE_DIR/.venv/bin/python" "$REMOTE_DIR/report_runner.py"
EOF
chmod +x "$REMOTE_DIR/run_daily.sh"

# 4. 设置北京时区并幂等写入 crontab
if command -v timedatectl >/dev/null 2>&1; then
  timedatectl set-timezone Asia/Shanghai || true
fi

CRON_LINE="$CRON_EXPR $REMOTE_DIR/run_daily.sh >> $REMOTE_DIR/cron.log 2>&1"
(crontab -l 2>/dev/null | grep -v "$REMOTE_DIR/run_daily.sh" || true; echo "$CRON_LINE") | crontab -

systemctl is-active --quiet cron
crontab -l | grep -Fx -- "$CRON_LINE" >/dev/null
echo "[remote] 部署完成！当前服务器时间：$(date '+%F %T %Z')"
echo "[remote] 当前定时任务："
crontab -l | grep "$REMOTE_DIR/run_daily.sh" || true

if ! grep -qE '^WECOM_WEBHOOK=https://' "$ENV_FILE"; then
  echo "[remote][WARN] 注意：$ENV_FILE 中的 WECOM_WEBHOOK 尚未填写，当前将跳过企微推送！"
  echo "               请重新执行部署脚本传入 -WecomWebhook，或编辑 $ENV_FILE 补填。"
fi

timeout 15s docker exec -i guangpu-ai-rpa node --input-type=module - report-package "" "__B64_TOPIC__" < "$REMOTE_DIR/notify-deployment.mjs" || echo "日报业务包部署通知未确认"

'@

    $remoteScript = $remoteScript.
        Replace('__B64_TOPIC__', [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($UpdateTopic))).
        Replace('__REMOTE_DIR__', $RemoteDir).
        Replace('__REMOTE_ARCHIVE__', $remoteArchive).
        Replace('__SKIP_DEPS__', $skipDepsFlag).
        Replace('__DRY_RUN__', $dryRunFlag).
        Replace('__B64_WEBHOOK__', $b64Webhook).
        Replace('__B64_APPKEY__', $b64AppKey).
        Replace('__B64_APPSECRET__', $b64AppSecret).
        Replace('__B64_CRON__', $b64Cron).
        Replace("`r`n", "`n")

    if ($DryRun) {
        Write-Host '[3/3] 临时目录验证日报，不推送、不安装定时任务...' -ForegroundColor Yellow
    } else {
        Write-Host "[3/3] 远端安装依赖、配置 .env 与北京时间定时任务 ($CronExpr)..." -ForegroundColor Yellow
    }
    $remoteScript | & ssh $target 'bash -s'
    if ($LASTEXITCODE -ne 0) {
        throw "远端配置执行失败（退出码 $LASTEXITCODE）"
    }

    Write-Host ''
    if ($DryRun) {
        Write-Host '日报试跑完成，正式代码和定时任务未修改。' -ForegroundColor Green
        return
    }
    Write-Host '✅ 光谱云诊每日会话质量日报已部署完成！' -ForegroundColor Green
    Write-Host "   - 远端目录：$RemoteDir"
    Write-Host "   - 报告输出：$RemoteDir/out（自动保留最近 7 份）"
    Write-Host "   - 运行日志：$RemoteDir/cron.log"
    Write-Host "   - 定时计划：$CronExpr（Asia/Shanghai）"
}
finally {
    if (Test-Path -LiteralPath $tmpArchive) {
        Remove-Item -LiteralPath $tmpArchive -Force -ErrorAction SilentlyContinue
    }
}
