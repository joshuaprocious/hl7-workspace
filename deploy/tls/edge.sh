#!/bin/sh
set -eu

case "$PUBLIC_HOSTNAME" in
    *[!A-Za-z0-9.-]*|.*|*.) echo "Invalid PUBLIC_HOSTNAME" >&2; exit 1 ;;
    *.*) ;;
    *) echo "PUBLIC_HOSTNAME must be a public DNS hostname" >&2; exit 1 ;;
esac

config=/etc/nginx/conf.d/default.conf
certificate=/etc/letsencrypt/live/workspace/fullchain.pem
cp /workspace-tls/http.conf "$config"

(
    previous=
    while :; do
        if [ -s "$certificate" ]; then
            current=$(sha256sum "$certificate" | cut -d ' ' -f 1)
            if [ "$current" != "$previous" ]; then
                cp "$config" "$config.backup"
                envsubst '${PUBLIC_HOSTNAME}' < /workspace-tls/https.conf.template > "$config"
                if nginx -t && nginx -s reload; then
                    previous=$current
                else
                    cp "$config.backup" "$config"
                fi
            fi
        fi
        sleep 15
    done
) &

exec nginx -g 'daemon off;'
