#!/bin/sh
set -e

if [ "$(id -u)" = "0" ]; then
  if [ -d /app/data ]; then
    chown -R nextjs:nodejs /app/data || true
    find /app/data -type d -exec chmod 700 {} + || true
    find /app/data -type f -exec chmod 600 {} + || true
  fi
  exec su-exec nextjs "$@"
else
  exec "$@"
fi
