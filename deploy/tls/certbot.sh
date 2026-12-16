#!/bin/sh
set -eu

while :; do
    if certbot certonly --non-interactive --agree-tos --email "$ACME_EMAIL" \
        --webroot --webroot-path /var/www/acme --cert-name workspace \
        --domains "$PUBLIC_HOSTNAME" --keep-until-expiring; then
        sleep 43200
    else
        sleep 900
    fi
done
