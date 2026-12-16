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
caller=127.0.0.1/32
backend=127.0.0.2/32
if [[ -n "${CLIENT:-}" ]]; then
  REVERSE=1
  caller=127.0.0.2/32
  backend=127.0.0.1/32
fi
extra=()
if [[ -n "${REVERSE:-}" ]]; then
  extra=(-e LEDGER_BACKEND_CIDR="$backend" --add-host cont-link-api:127.0.0.1 -v "$PWD/reverse.caddy:/etc/caddy/optional/reverse.caddy:ro")
fi
relay=$(docker run --rm -d --pull never --network none --read-only --cap-drop ALL --cap-add NET_BIND_SERVICE \
  --security-opt no-new-privileges:true --memory 64m --cpus 0.5 --user "$(id -u):$(id -g)" \
  --add-host app:127.0.0.1 --add-host ledger-link:127.0.0.1 -e LINK_CIDR="$caller" ${extra[@]+"${extra[@]}"} -v "$lab:/data" \
  -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$PWD/health.sh:/opt/health.sh:ro" "$image")
ca="$lab/caddy/pki/authorities/local/root.crt"
for _ in {1..30}; do [[ -s "$ca" ]] && break; sleep 0.25; done
docker exec -e LINK_ROOT_SHA256="$(shasum -a 256 "$ca" | cut -d' ' -f1)" \
  -e LINK_ROOT_EXPIRY="$(openssl x509 -noout -enddate -in "$ca" | cut -d= -f2-)" "$relay" sh /opt/health.sh
if [[ -n "${CLIENT:-}" ]]; then
  ../../node_modules/.bin/esbuild client-probe.mjs --bundle --platform=node --target=node22 --outfile="$lab/client.cjs"
  docker restart "$relay" >/dev/null
  docker run --rm --pull never --network "container:$relay" --read-only --memory 96m --cpus 0.5 --cap-drop ALL \
    -e MUCONT_LINK_CA_SHA256="$(shasum -a 256 "$ca" | cut -d' ' -f1)" \
    -v "$ca:/run/secrets/ledger-link-ca.pem:ro" -v "$lab/client.cjs:/client.cjs:ro" node:22-alpine node /client.cjs
  exit
fi
docker run --rm --pull never --network "container:$relay" --read-only --memory 64m --cpus 0.5 --cap-drop ALL \
  -e REVERSE="${REVERSE:-}" -v "$ca:/ca.pem:ro" -v "$PWD/probe.mjs:/probe.mjs:ro" node:22-alpine node /probe.mjs
