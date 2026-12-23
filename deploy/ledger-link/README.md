# Private Ledger service link

This is a separate relay project, not an override for the website. It publishes no
ports. Only the relay joins both the dedicated internal caller network and the
existing Ledger backend network. Only the authorized API and its file worker join
the caller side. No public proxy, browser, external collaboration service or other
worker joins it. Keep the caller network internal and explicitly choose a free
subnet after checking host routes, LAN/storage and all Docker subnets.

The forward origin is `https://ledger-link:8443`. Use the exported public root only
for this origin, not system trust. Check DNS name and chain; no environment proxy,
redirect, public fallback or cookies. The last hop is the existing private
`app:3000` backend. The Caddyfile matches the raw URI, caller subnet and method.
Only staff actions, invoice delivery, whole-invoice cancellation (preview, commit and receipt with staff session), prepayment operations and single-record credit GET/writeback POST
are routed, not lists, browser exchange, or arbitrary collaboration endpoints.
The relay holds no application tokens. Keep the staff bearer, credit read and
write credentials separate. Verify employee and customer scope before credit
reads; the service read token alone is not an employee grant. Writes still require
the session and owner headers. For Cont personal keys the only additional routes
are POST staff/delegationCreate and staff/delegationRevoke on the forward side.
The relay restricts X-Staff-Delegation to staff/introspect, staff/customers and
staff/customerDetail. The application also denies mixed session/delegation
headers. The reverse side rejects that header entirely. No additional reverse
routes, networks, CA or service credentials.
See [staff contract](../../tests/fixtures/staff-v1.md).
Do not cache authorization or treat timeouts as permission. Report only timings,
action classes and status counts, never request headers, IDs or bodies.

## Validation and provisioning

Run `bash deploy/ledger-link/test.sh` with the pinned relay and Node 22 Alpine
images already available. It uses no network except a disposable loopback and
no site settings. Use synthetic clients for load, revocation and outage tests.

After separate approval, stage these files outside the source checkout in a
versioned private directory; keep both versions for rollback. Use a dedicated
non-root UID and GID and an empty private directory (0700) outside the repository.
For **first issuance only**, from this directory with the stated variables set:

```sh
image=$(awk '/^    image: / {print $2}' compose.yaml)
test -z "$(ls -A "$LINK_DATA_DIR")" || exit 1
docker run --rm --network none --read-only --cap-drop ALL --cap-add NET_BIND_SERVICE \
  --security-opt no-new-privileges:true --user "$LINK_UID:$LINK_GID" --memory 64m --cpus 0.5 \
  -e LINK_CIDR -v "$LINK_DATA_DIR:/data" -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" "$image"
```

Stop this isolated issuer after the root and leaf exist. Do not bootstrap an
empty replacement for an existing installation. Verify the public root fingerprint
out of band, escrow the directory per the [recovery guide](../../docs/backup/muledger-local-backup.md),
and deliver only a copy of root.crt to the clients as a read-only CA file.
Record the PEM hash and UTC expiry separately, not by re-reading untrusted
replacement files at startup:

```sh
root="$LINK_DATA_DIR/caddy/pki/authorities/local/root.crt"
openssl x509 -in "$root" -fingerprint -sha256 -noout
LINK_ROOT_SHA256=$(shasum -a 256 "$root" | cut -d' ' -f1)
LINK_ROOT_EXPIRY=$(openssl x509 -in "$root" -enddate -noout | cut -d= -f2-)
```

Provide these two pinned values, LINK_UID, LINK_GID, LINK_DATA_DIR, LINK_CIDR,
LINK_NETWORK and LINK_BACKEND_NETWORK in the protected relay environment.
Check rendered settings, private network membership and image digest before
starting only this project's ledger-link service with no pulls or builds.
Check health before switching one client at a time. Keep the website on the
normal fixed-image release procedure. On failure stop the rollout, revert the
client configuration in the approved window, then revert the relay using the
same trusted root. Do not automatically retry over another origin.

Caddy renews leaves and intermediates using its private CA. Admin, public
issuance, HTTP redirects and trust installation are disabled. The local TLS
healthcheck expects a denied request, validates the private CA and DNS name,
and fails below 1h leaf, 24h intermediate or 90d root lifetime. Monitor Docker
health; unhealthy is not an automatic restart. For root rotation bootstrap a
second protected directory, verify and escrow it, deploy both roots to scoped
clients, switch the relay with the new pins, then remove old trust only after
all clients and the rollback window are clear.

## Two independent stages

Run the isolated probes with the pinned image available. No site settings, published
ports or external network are used. The client test uses installed npm dependencies.

```sh
bash deploy/ledger-link/test.sh
REVERSE=1 bash deploy/ledger-link/test.sh
CLIENT=1 bash deploy/ledger-link/test.sh
```

1. Stage the forward Caddyfile, health check and base Compose file in a new
   immutable directory. Keep the same project name, networks, CA state and pins.
   The base service does not mount the reverse route. On 8443 retain staff and
   credit routes; add invoice generation POST v1–3, preview/reserve/release POST
   and plan GET (one requestId or one ID) v2–3. Do not open legacy customer
   routes, order conflicts or invoice history. Use the existing delivery bearer,
   never an employee fallback. Confirm the caller's tests before its cutover.
2. Only after the Cont API owns the unique caller-side DNS alias
   `cont-link-api` on port 8000, layer `compose.reverse.yaml` after
   `compose.yaml` on the **same** relay. Set LEDGER_BACKEND_CIDR to the
   independently inspected, non-overlapping Ledger backend subnet. Never use
   an all-addresses range. Verify both rendered networks and the exact members.
   Only that backend range may call https://ledger-link:8444; the caller
   range is explicitly denied even with forged forwarding headers. Source
   filtering is not an app identity: Cont must authenticate the three distinct
   service bearers. Do not let any other service claim the API alias.
   Only order and invoice snapshot/event reads, current bill content, latest
   generation, per-batch deletion evidence, date reads and handover preview/execute/status are routed.
   No proxy retries or redirects; clients retain their own response deadlines.
   No change to the host diagnostic port or the external collaboration service.

Validate the rendered config and CA/health before each authorized step. Allow a
brief interruption for replacement of this single relay; drain in-flight writes,
do not replay a lost response. Confirm network isolation, both anonymous denials,
and DNS resolution after service replacement. Roll back callers first using their
approved prior settings, then remove the reverse overlay or revert the relay
version with the same state. Never replace the CA to recover connectivity.

The Cont service can POST the collaboration handle only to
`/api/integrations/mucont/v1/staff/collaborationIntrospect` on the forward
listener. The reverse listener denies that header. The independent
collaboration login and administration routes are not exposed by this relay.
Verify both directions offline with `REVERSE=1 bash deploy/ledger-link/test.sh`.
