#!/usr/bin/env bash
# Bind a custom domain to the web app with a free App Service managed
# certificate. Run once, after the first deploy and after the DNS records exist.
#
#   RESOURCE_GROUP=rg-smartmeter-mcp APP_NAME=<web app name> \
#     ./infra/custom-domain.sh smartmeter.example.com
#
# DNS records needed first (if your DNS provider can proxy traffic, e.g. Cloudflare,
# set them to "DNS only"):
#   CNAME  smartmeter        -> <app>.azurewebsites.net (the app's default hostname)
#   TXT    asuid.smartmeter  -> the app's customDomainVerificationId
# This script prints both values if they're missing.
#
# Safe to re-run. The managed certificate renews itself while the CNAME stays
# pointed straight at the app.
set -euo pipefail

DOMAIN="${1:?usage: $0 <custom-domain>}"
RESOURCE_GROUP="${RESOURCE_GROUP:-rg-smartmeter-mcp}"
APP_NAME="${APP_NAME:-$(az webapp list -g "$RESOURCE_GROUP" --query '[0].name' -o tsv)}"
[[ -n "$APP_NAME" ]] || { echo "no web app found in $RESOURCE_GROUP; deploy first" >&2; exit 1; }

DEFAULT_HOST="$(az webapp show -g "$RESOURCE_GROUP" -n "$APP_NAME" --query defaultHostName -o tsv)"
VERIFICATION_ID="$(az webapp show -g "$RESOURCE_GROUP" -n "$APP_NAME" --query customDomainVerificationId -o tsv)"
SUB="${DOMAIN%%.*}"

cat <<EOT
App:   $APP_NAME
DNS records for $DOMAIN (not proxied, e.g. Cloudflare "DNS only"):
  CNAME  $SUB          $DEFAULT_HOST
  TXT    asuid.$SUB    $VERIFICATION_ID

EOT

if [[ -z "$(az webapp config hostname list -g "$RESOURCE_GROUP" --webapp-name "$APP_NAME" --query "[?name=='$DOMAIN'].name" -o tsv)" ]]; then
  echo "==> Adding hostname $DOMAIN (fails if the DNS records above aren't live yet)"
  az webapp config hostname add -g "$RESOURCE_GROUP" --webapp-name "$APP_NAME" --hostname "$DOMAIN" -o none
fi

# Look the managed certificate up by canonicalName or name: some Azure CLI
# versions (2.94) return it with subjectName and hostNames set to null.
find_cert() {
  az webapp config ssl list -g "$RESOURCE_GROUP" \
    --query "[?canonicalName=='$DOMAIN' || name=='$DOMAIN' || subjectName=='$DOMAIN'].thumbprint | [0]" -o tsv
}

THUMBPRINT="$(find_cert)"
if [[ -z "$THUMBPRINT" ]]; then
  echo "==> Creating managed certificate (can take a few minutes)"
  # Some CLI versions fail to parse the (empty) response even though the
  # certificate is created, so don't trust the exit code; poll for it instead.
  az webapp config ssl create -g "$RESOURCE_GROUP" -n "$APP_NAME" --hostname "$DOMAIN" -o none \
    || echo "    (az reported an error; checking whether the certificate was created anyway)"
  for _ in $(seq 1 40); do
    THUMBPRINT="$(find_cert)"
    [[ -n "$THUMBPRINT" ]] && break
    sleep 15
  done
  [[ -n "$THUMBPRINT" ]] || { echo "managed certificate for $DOMAIN did not appear within 10 minutes" >&2; exit 1; }
fi

# Bind with the ARM API directly: `az webapp config ssl bind` crashes on
# certificates whose hostNames is null.
echo "==> Binding certificate $THUMBPRINT (SNI)"
SITE_ID="$(az webapp show -g "$RESOURCE_GROUP" -n "$APP_NAME" --query id -o tsv)"
az rest --method put \
  --url "https://management.azure.com$SITE_ID/hostNameBindings/$DOMAIN?api-version=2024-04-01" \
  --body "{\"properties\":{\"siteName\":\"$APP_NAME\",\"hostNameType\":\"Verified\",\"customHostNameDnsRecordType\":\"CName\",\"sslState\":\"SniEnabled\",\"thumbprint\":\"$THUMBPRINT\"}}" \
  -o none

cat <<EOT

Done. Now re-run infra/setup.sh with CUSTOM_DOMAIN=$DOMAIN so PUBLIC_URL (the OAuth issuer)
and the uptime test switch to the domain.

MCP endpoint: https://$DOMAIN/mcp
EOT
