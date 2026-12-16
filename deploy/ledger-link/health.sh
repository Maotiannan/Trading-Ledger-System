#!/bin/sh
set -eu
ca=/data/caddy/pki/authorities/local/root.crt
echo "$LINK_ROOT_SHA256  $ca" | sha256sum -c - >/dev/null
test -s "${ca%.crt}.key"
if [ "${1:-}" = start ]; then
  exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
fi

# BusyBox date, using the English UTC timestamps from openssl x509 / curl.
now=$(date -u +%s)
check_expiry() {
  until_epoch=$(date -u -D '%b %d %H:%M:%S %Y %Z' -d "$1" +%s)
  if [ "$until_epoch" -le "$((now + $2))" ]; then
    echo "Ledger link: $3 renewal overdue" >&2
    exit 1
  fi
}
check_expiry "$LINK_ROOT_EXPIRY" 7776000 root
# Deliberately denied locally: no upstream requests or staff credentials.
report=$(curl --silent --show-error --max-time 4 --noproxy '*' --cacert "$ca" \
  --resolve ledger-link:8443:127.0.0.1 --output /dev/null --write-out '%{response_code}\n%{certs}' \
  https://ledger-link:8443/)
test "$(echo "$report" | head -1)" = 403
dates=$(echo "$report" | sed -n 's/^Expire date://p')
check_expiry "$(echo "$dates" | sed -n '1p')" 3600 leaf
check_expiry "$(echo "$dates" | sed -n '2p')" 86400 intermediate
if [ -n "${LEDGER_BACKEND_CIDR:-}" ]; then
  code=$(curl --silent --show-error --max-time 2 --noproxy '*' --cacert "$ca" \
    --resolve ledger-link:8444:127.0.0.1 --output /dev/null --write-out '%{response_code}' \
    https://ledger-link:8444/)
  test "$code" = 403
fi
