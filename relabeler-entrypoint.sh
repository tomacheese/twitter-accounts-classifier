#!/bin/sh
set -eu

if [ "$#" -gt 0 ]; then
    exec "$@"
fi

cd /app/crawler

# サイクルのループとスリープは relabel-worker.js が持つ。
# exec にするのは、停止の合図 (SIGTERM) を Node のプロセスが直接受けて、実行中のサイクルを終えてから終了するため。
exec node dist/relabel-worker.js
