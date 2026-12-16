#!/usr/bin/env bash
# Two disposable processes sharing only an empty loopback namespace. No site configuration.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
image=$(awk '/^    image: / {print $2}' compose.yaml)
lab=$(mktemp -d)
relay=''
cleanup() {
  if [[ -n "$relay" ]]; then docker stop "$relay" >/dev/null; fi
  rm -rf -- "$lab"
}
trap cleanup EXIT
relay=$(docker run --rm -d --pull never --network none --read-only --cap-drop ALL --cap-add NET_BIND_SERVICE \
  --security-opt no-new-privileges:true --memory 64m --cpus 0.5 --user "$(id -u):$(id -g)" \
  --add-host app:127.0.0.1 -e LINK_CIDR=127.0.0.1/32 -v "$lab:/data" \
  -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$PWD/health.sh:/opt/health.sh:ro" "$image")
ca="$lab/caddy/pki/authorities/local/root.crt"
for _ in {1..30}; do [[ -s "$ca" ]] && break; sleep 0.25; done
docker exec -e LINK_ROOT_SHA256="$(shasum -a 256 "$ca" | cut -d' ' -f1)" \
  -e LINK_ROOT_EXPIRY="$(openssl x509 -noout -enddate -in "$ca" | cut -d= -f2-)" "$relay" sh /opt/health.sh
docker run --rm --pull never --network "container:$relay" --read-only --memory 64m --cpus 0.5 --cap-drop ALL \
  -v "$ca:/ca.pem:ro" -v "$PWD/probe.mjs:/probe.mjs:ro" node:22-alpine node /probe.mjs
