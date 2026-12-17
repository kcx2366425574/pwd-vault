#!/bin/bash
# 轮询 v1.0.3 云打包状态并自动下载 APK
# 用提交时间戳锚定最新任务，避免误判历史记录；中英文状态都识别
export MSYS_NO_PATHCONV=1
cd /d/code/password-vault || exit 1
CLI="/d/download/HBuilderX/cli.exe"
LOG="tests/pack103-watch.log"
OUT="dist/release/apk/pwd-v1.0.3-103.apk"
TASK_TIME="2026-12-17 22:17:52"
mkdir -p dist/release/apk

for i in $(seq 1 60); do
  if ! tasklist 2>/dev/null | grep -qi HBuilderX; then
    "$CLI" open >/dev/null 2>&1
    sleep 12
  fi

  FULL=$(timeout 40 "$CLI" pack status --project "D:/code/password-vault" 2>&1)
  echo "===== $(date '+%F %T') 第 $i 次 =====" >> "$LOG"
  echo "$FULL" >> "$LOG"

  LINE=$(echo "$FULL" | grep -F "$TASK_TIME" | head -1)

  # 失败检测（只针对本次任务行，中英文）
  if echo "$LINE" | grep -qiE "打包失败|packaging failed"; then
    echo "PACK FAILED at attempt $i" >> "$LOG"
    break
  fi

  # 关键：只从【本次任务行】提取下载链接，绝不能从全量输出找（历史成功任务的链接会误判）
  URL=$(echo "$LINE" | grep -oE 'https?://app\.liuyingyong\.cn/build/download/[^ ]*' | head -1)
  if [ -n "$URL" ]; then
    echo "FOUND URL: $URL" >> "$LOG"
    curl -L -A "Mozilla/5.0" -o "$OUT" "$URL" >> "$LOG" 2>&1
    SZ=$(stat -c%s "$OUT" 2>/dev/null || echo 0)
    HEAD=$(od -A n -t x1 -N 4 "$OUT" 2>/dev/null | tr -d ' \n')
    echo "DOWNLOADED size=$SZ head=$HEAD" >> "$LOG"
    if [ "$SZ" -gt 1000000 ] && [ "${HEAD:0:8}" = "504b0304" ]; then
      echo "SUCCESS: $OUT" >> "$LOG"
      break
    fi
  fi

  sleep 60
done
echo "WATCH DONE" >> "$LOG"
