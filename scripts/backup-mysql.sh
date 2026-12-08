#!/bin/bash
# 阶段4 4.4：项目级每日数据库备份（与宝塔 04:00 全库备份互补）
#
# 为什么需要它：
#   宝塔已每日 04:00 备份 ai_anime 库，但只保留 3 份（3 天），且失败时无人知晓。
#   本脚本 04:30 跑，独立快照保留 30 天，并在失败/校验不通过时走项目 notify 告警通道。
#
# 安装（生产一次性）：
#   crontab -e 追加：30 4 * * * /home/www/ai-anime/scripts/backup-mysql.sh >> /home/www/ai-anime/logs/backup-mysql.log 2>&1
#
# 设计约束：
#   1. 密码从 backend/.env 读取（600 权限），不写进本脚本、不进 git。
#   2. mysqldump 必须 -h127.0.0.1（生产 grant 在 user@127.0.0.1，走 socket 会 1045）。
#   3. --no-tablespaces 绕开 PROCESS 权限告警（历史踩过）。
#   4. 告警失败绝不影响备份主流程。
set -u

# 路径可用同名环境变量覆盖，便于在本地用真实 DB 跑一遍验证（生产无需设置）
PROJECT_DIR="${PROJECT_DIR:-/home/www/ai-anime}"
BACKUP_DIR="$PROJECT_DIR/backup/mysql"
LOG_FILE="$PROJECT_DIR/logs/backup-mysql.log"
ENV_FILE="${ENV_FILE:-$PROJECT_DIR/backend/.env}"
KEEP_DAYS="${KEEP_DAYS:-30}"
ALERT_ENDPOINT="${ALERT_ENDPOINT:-http://127.0.0.1:3000/api/internal/backup-alert}"

mkdir -p "$BACKUP_DIR" "$(dirname "$LOG_FILE")"
TS=$(date +"%Y%m%d-%H%M%S")
OUT="$BACKUP_DIR/ai_anime_$TS.sql.gz"

log() { echo "[$(date '+%F %T')] $*" >> "$LOG_FILE"; }

alert() {
  # 告警双通道：
  #   1) 先走项目 notify 内部接口（本地回环 + 密钥）；
  #   2) 若后端恰好不可用（最需要告警的时候），用 python3 + smtplib 直连 SMTP 发信兜底。
  # 两条都失败也绝不阻断备份主流程。密钥/密码只从 .env 读取，不写进脚本。
  ALERT_TITLE="$1" ALERT_DETAIL="$2" ENV_FILE="$ENV_FILE" ALERT_ENDPOINT="$ALERT_ENDPOINT" \
    python3 - >>"$LOG_FILE" 2>&1 <<'PYEOF' || true
import os, re, json, ssl, smtplib, urllib.request
from email.message import EmailMessage

title  = os.environ.get('ALERT_TITLE', '')
detail = os.environ.get('ALERT_DETAIL', '')
env_file = os.environ.get('ENV_FILE', '')
endpoint = os.environ.get('ALERT_ENDPOINT', '')

env = {}
try:
    with open(env_file, encoding='utf-8') as f:
        for line in f:
            m = re.match(r'^([A-Za-z_][A-Z0-9_]*)=(.*)$', line.rstrip('\n'))
            if m:
                env[m.group(1)] = m.group(2)
except Exception as e:
    print('ALERT env read failed:', e)

channel = None
key = env.get('BACKUP_ALERT_KEY', '')
if key and endpoint:
    try:
        payload = json.dumps({'title': title, 'detail': detail}).encode('utf-8')
        req = urllib.request.Request(
            endpoint, data=payload, method='POST',
            headers={'X-Backup-Key': key, 'Content-Type': 'application/json'},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            if 200 <= resp.status < 300:
                channel = 'api'
    except Exception as e:
        print('ALERT api channel failed:', e)

if channel is None:
    user = env.get('SMTP_USER'); pwd = env.get('SMTP_PASS')
    to = env.get('BACKUP_ALERT_EMAIL') or user
    if user and pwd and to:
        try:
            host = env.get('SMTP_HOST') or 'smtp.qq.com'
            port = int(env.get('SMTP_PORT') or 465)
            msg = EmailMessage()
            msg['From'] = f'AI-Anime 运维 <{user}>'
            msg['To'] = to
            msg['Subject'] = '[AI-Anime 备份告警] ' + title[:60]
            msg.set_content(f'标题：{title}\n详情：{detail}\n主机：{os.uname().nodename}')
            with smtplib.SMTP_SSL(host, port, timeout=15, context=ssl.create_default_context()) as s:
                s.login(user, pwd)
                s.send_message(msg)
            channel = 'smtp-fallback'
        except Exception as e:
            print('ALERT smtp fallback failed:', e)

print('ALERT dispatched via', channel or 'NONE', '|', title)
PYEOF
  log "ALERT: $1 - $2"
}

# 读取 DB 凭据（不回显）
DB_USER=$(grep -m1 '^DB_USER=' "$ENV_FILE" | cut -d= -f2)
DB_PASS=$(grep -m1 '^DB_PASSWORD=' "$ENV_FILE" | cut -d= -f2)
DB_NAME=$(grep -m1 '^DB_NAME=' "$ENV_FILE" | cut -d= -f2)
if [ -z "${DB_USER:-}" ] || [ -z "${DB_PASS:-}" ] || [ -z "${DB_NAME:-}" ]; then
  alert "数据库备份失败" "无法从 .env 读取 DB 凭据"
  exit 1
fi

log "开始备份 $DB_NAME → $OUT"
if ! mysqldump --no-tablespaces -h127.0.0.1 -u"$DB_USER" -p"$DB_PASS" "$DB_NAME" 2>>"$LOG_FILE" | gzip > "$OUT"; then
  rm -f "$OUT"
  alert "数据库备份失败" "mysqldump 执行失败，详见 $LOG_FILE"
  exit 1
fi

# 校验：gzip 完整 + 至少 20 张 CREATE TABLE（低于此值视为备份不完整）
if ! gzip -t "$OUT" 2>>"$LOG_FILE"; then
  alert "数据库备份校验失败" "gzip 校验不通过：$OUT"
  exit 1
fi
TABLES=$(gzip -dc "$OUT" | grep -c 'CREATE TABLE' || true)
if [ "${TABLES:-0}" -lt 20 ]; then
  alert "数据库备份校验失败" "仅找到 $TABLES 张表（预期 >=20）：$OUT"
  exit 1
fi

# 保留策略：删除超过 KEEP_DAYS 天的快照
DELETED=$(find "$BACKUP_DIR" -maxdepth 1 -name 'ai_anime_*.sql.gz' -type f -mtime +"$KEEP_DAYS" -print -delete | wc -l)
SIZE=$(du -h "$OUT" | cut -f1)
log "备份完成：$OUT（$SIZE，$TABLES 张表），清理过期 $DELETED 份"

# 每天成功也发一条轻量通知（可选，默认关闭；设 BACKUP_SUCCESS_NOTIFY=1 开启）
if grep -q '^BACKUP_SUCCESS_NOTIFY=1' "$ENV_FILE" 2>/dev/null; then
  alert "数据库备份完成" "$OUT（$SIZE，$TABLES 张表）"
fi
exit 0
