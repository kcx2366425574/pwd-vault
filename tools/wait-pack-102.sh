#!/bin/bash
# 轮询云打包状态，完成后自动下载 v1.0.2 APK
# 关键：pack status 会列出所有历史任务，只解析最新的第一段（锚定提交时间 01:18:14）
export MSYS_NO_PATHCONV=1
cd /d/code/password-vault || exit 1
CLI="/d/download/HBuilderX/cli.exe"
LOG="tests/pack102-watch.log"
OUT="dist/release/apk/pwd-v1.0.2-102.apk"
TASK_TIME="2026-12-17 01:18:14"   # 本次提交的打包任务时间戳
mkdir -p dist/release/apk

for i in $(seq 1 45); do
  # 确保 HBuilderX GUI 在运行（会话切换可能关掉它）
  if ! tasklist 2>/dev/null | grep -qi HBuilderX; then
    "$CLI" open >/dev/null 2>&1
    sleep 12
  fi

  FULL=$(timeout 40 "$CLI" pack status --project "D:/code/password-vault" 2>&1)
  echo "===== $(date '+%F %T') 第 $i 次 =====" >> "$LOG"
  echo "$FULL" >> "$LOG"

  # 只取包含本次任务时间戳的那一行（最新任务），避免误判历史记录
  LINE=$(echo "$FULL" | grep -F "$TASK_TIME" | head -1)

  if [ -z "$LINE" ]; then
    echo "本次任务记录消失，可能已出结果，检查下载链接" >> "$LOG"
  fi

  # 当前任务是否失败（只看这一行）
  if echo "$LINE" | grep -q "打包失败"; then
    echo "PACK FAILED at attempt $i (本次任务失败)" >> "$LOG"
    break
  fi

  # 当前任务是否成功（只看这一行）
  if echo "$LINE" | grep -q "打包成功"; then
    echo "PACK SUCCESS at attempt $i" >> "$LOG"
  fi

  # 只认 build/download 下载地址（从整个输出里找，成功才会出现）
  URL=$(echo "$FULL" | grep -oE 'https?://app\.liuyingyong\.cn/build/download/[^ ]*' | head -1)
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
