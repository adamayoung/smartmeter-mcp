#!/usr/bin/env bash
# Creates or updates everything smartmeter-mcp runs on. Run it from a clone of the repo, signed
# in to the Azure CLI as an Owner of the subscription and to the GitHub CLI as a repo admin:
#
#   PLAN_ID=/subscriptions/.../resourceGroups/<rg>/providers/Microsoft.Web/serverfarms/<plan> \
#   ALERT_EMAIL=you@example.com \
#   ALLOWED_USERS=glowmarkt:you@example.com \
#     ./infra/setup.sh
#
# It:
#   1. creates the resource group (default rg-smartmeter-mcp, in the plan's region)
#   2. creates an Entra app registration + service principal for GitHub Actions, with one
#      federated credential: this repo's "production" environment, using GitHub's
#      immutable-ID subject (repo:<owner>@<id>/<repo>@<id>:environment:production)
#   3. deploys infra/main.bicep: web app on the EXISTING plan, app identity, Key Vault, Log
#      Analytics, Application Insights uptime test and alert, and Website Contributor for the
#      GitHub principal on the web app only
#   4. writes a random "oauth-token-key" into Key Vault if there isn't one (ROTATE=1 replaces it)
#   5. creates the GitHub "production" environment (main branch only) and sets the repo
#      secrets and variables the Deploy workflow reads
#
# Safe to re-run. A re-run keeps the image CI last deployed, and keeps CUSTOM_DOMAIN (once
# infra/custom-domain.sh has added it to the app), ALLOWED_USERS and OAUTH_REDIRECT_URIS when they
# aren't set in the environment; set one to an empty string to clear it. If a live value can't be
# read, it stops rather than overwrite it. Once the custom domain is bound, re-run it to switch
# PUBLIC_URL and the uptime test to the domain.
set -euo pipefail

: "${PLAN_ID:?set PLAN_ID to the resource ID of the existing Linux App Service plan}"
RESOURCE_GROUP="${RESOURCE_GROUP:-rg-smartmeter-mcp}"
APP_REG_NAME="${APP_REG_NAME:-smartmeter-mcp-github-deploy}"
GH_ENVIRONMENT="${GH_ENVIRONMENT:-production}"
REPO="${REPO:-$(git remote get-url origin | sed -E 's#\.git$##; s#^.*github\.com[:/]##')}"
SECRET_NAME="oauth-token-key"
cd "$(dirname "$0")/.."

retry() { # retry a command while new role assignments propagate
  for i in $(seq 1 12); do
    if "$@" 2>/dev/null; then return 0; fi
    [[ $i -lt 12 ]] || { "$@"; return 1; }
    sleep 10
  done
}

SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
TENANT_ID="$(az account show --query tenantId -o tsv)"
ME="$(az ad signed-in-user show --query id -o tsv)"
LOCATION="$(az resource show --ids "$PLAN_ID" --query location -o tsv | tr -d ' ' | tr '[:upper:]' '[:lower:]')"
echo "Subscription: $(az account show --query name -o tsv)"
echo "Plan:         $PLAN_ID ($LOCATION)"

# Deploy runs, oldest start first, as "<run id>:<attempt> <status> <conclusion>".
deploy_runs() {
  gh run list --repo "$REPO" --workflow deploy.yml --limit 100 \
    --json databaseId,attempt,status,conclusion,startedAt \
    --jq 'sort_by(.startedAt) | .[] | "\(.databaseId):\(.attempt) \(.status) \(.conclusion)"'
}

# Wait until no Deploy run is queued or running, leaving the list of runs in RUNS.
wait_for_deploys() {
  for i in $(seq 1 80); do
    RUNS="$(deploy_runs)"
    grep -qv ' completed ' <<<"${RUNS:-none completed }" || return 0
    [[ $i -gt 1 ]] || echo "==> Waiting for the Deploy workflow to finish"
    sleep 15
  done
  echo "a Deploy run is still queued or in progress after 20 minutes" >&2
  return 1
}

live_image() { az webapp config show -g "$RESOURCE_GROUP" -n "$APP_NAME" --query linuxFxVersion -o tsv; }

echo "==> Resource providers"
for ns in Microsoft.Web Microsoft.ManagedIdentity Microsoft.KeyVault Microsoft.OperationalInsights Microsoft.Insights Microsoft.AlertsManagement; do
  az provider register --namespace "$ns" --wait >/dev/null
done

echo "==> Resource group $RESOURCE_GROUP"
az group create --name "$RESOURCE_GROUP" --location "$LOCATION" -o none

echo "==> App registration $APP_REG_NAME"
CLIENT_ID="$(az ad app list --display-name "$APP_REG_NAME" --query '[0].appId' -o tsv)"
if [[ -z "$CLIENT_ID" ]]; then
  CLIENT_ID="$(az ad app create --display-name "$APP_REG_NAME" --sign-in-audience AzureADMyOrg --query appId -o tsv)"
fi
SP_ID="$(az ad sp show --id "$CLIENT_ID" --query id -o tsv 2>/dev/null || true)"
if [[ -z "$SP_ID" ]]; then
  SP_ID="$(az ad sp create --id "$CLIENT_ID" --query id -o tsv)"
fi

# GitHub's immutable-ID subject survives renaming the owner or repo, so a re-created repo
# with the same name can't inherit the trust.
read -r OWNER_ID REPO_ID < <(gh api "repos/$REPO" --jq '"\(.owner.id) \(.id)"')
SUBJECT="repo:${REPO%%/*}@$OWNER_ID/${REPO#*/}@$REPO_ID:environment:$GH_ENVIRONMENT"
echo "==> Federated credential $SUBJECT"
if [[ -z "$(az ad app federated-credential list --id "$CLIENT_ID" --query "[?subject=='$SUBJECT'].name" -o tsv)" ]]; then
  az ad app federated-credential create --id "$CLIENT_ID" -o none --parameters "{
    \"name\": \"github-$GH_ENVIRONMENT\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"$SUBJECT\",
    \"audiences\": [\"api://AzureADTokenExchange\"],
    \"description\": \"GitHub Actions deploys from $REPO ($GH_ENVIRONMENT environment)\"
  }"
fi

# The Deploy workflow and this script both write the web app; overlapping, the later write can
# restore a stale image or stale app settings. So wait for Deploy just before reading what's live,
# and check below for any that started since.
wait_for_deploys
RUNS_BEFORE="$RUNS"

# Keep what's live on a re-run. Each lookup is a plain assignment, so a failed one stops the
# script (set -e) instead of looking like an empty value and being written back.
APP_NAME="$(az webapp list -g "$RESOURCE_GROUP" --query '[0].name' -o tsv)"
params=("planId=$PLAN_ID" "deployerObjectId=$ME" "githubPrincipalId=$SP_ID")
BOUND=false
OLD_IMAGE=""
if [[ -n "$APP_NAME" ]]; then
  OLD_IMAGE="$(live_image)"
  [[ "$OLD_IMAGE" == DOCKER\|* ]] || { echo "can't tell which image $APP_NAME runs (got '$OLD_IMAGE'); stopping" >&2; exit 1; }
  params+=("appName=$APP_NAME" "image=${OLD_IMAGE#DOCKER|}")

  SETTINGS="$(az webapp config appsettings list -g "$RESOURCE_GROUP" -n "$APP_NAME" -o json)"
  setting() { # print a live app setting; fail if it isn't there at all (empty is fine)
    python3 -c '
import json, sys
name = sys.argv[1]
values = [s["value"] for s in json.load(sys.stdin) if s["name"] == name]
if not values:
    sys.exit(f"{name} is missing from the live app settings; set {name} to the value you want (may be empty) and re-run")
print(values[0] or "")' "$1" <<<"$SETTINGS"
  }
  [[ -n "${ALLOWED_USERS+set}" ]] || ALLOWED_USERS="$(setting ALLOWED_USERS)"
  [[ -n "${OAUTH_REDIRECT_URIS+set}" ]] || OAUTH_REDIRECT_URIS="$(setting OAUTH_REDIRECT_URIS)"

  if [[ -z "${CUSTOM_DOMAIN+set}" ]]; then
    CUSTOM_DOMAIN="$(az webapp config hostname list -g "$RESOURCE_GROUP" --webapp-name "$APP_NAME" \
      --query "[?!ends_with(name, '.azurewebsites.net')].name" -o tsv)"
    [[ "$CUSTOM_DOMAIN" != *$'\n'* ]] || { echo "$APP_NAME has several custom domains; set CUSTOM_DOMAIN to the one to use" >&2; exit 1; }
  fi
  if [[ -n "$CUSTOM_DOMAIN" ]]; then
    BOUND_NAME="$(az webapp config hostname list -g "$RESOURCE_GROUP" --webapp-name "$APP_NAME" \
      --query "[?name=='$CUSTOM_DOMAIN' && sslState=='SniEnabled'].name" -o tsv)"
    [[ -z "$BOUND_NAME" ]] || BOUND=true
  fi
else
  params+=("image=ghcr.io/$(tr '[:upper:]' '[:lower:]' <<<"$REPO"):latest")
fi
CUSTOM_DOMAIN="${CUSTOM_DOMAIN:-}"
echo "Domain:       ${CUSTOM_DOMAIN:-none} (bound: $BOUND)"
params+=("customDomain=$CUSTOM_DOMAIN" "customDomainBound=$BOUND" "allowedUsers=${ALLOWED_USERS:-}" "oauthRedirectUris=${OAUTH_REDIRECT_URIS:-}")
# The uptime alert waits for a deployed app, so a fresh setup doesn't email about a container
# that hasn't been pushed yet. ENABLE_ALERT=1 forces it on.
if [[ -n "${ALERT_EMAIL:-}" && ( -n "$APP_NAME" || "${ENABLE_ALERT:-}" == "1" ) ]]; then
  params+=("alertEmail=$ALERT_EMAIL")
fi

echo "==> Deploying infra/main.bicep"
az bicep install >/dev/null 2>&1 || true
BICEP_OK=true
OUT="$(az deployment group create -g "$RESOURCE_GROUP" --name "setup-$(date +%Y%m%d%H%M%S)" \
  --template-file infra/main.bicep --parameters "${params[@]}" --query properties.outputs -o json)" || BICEP_OK=false

# A Deploy that ran alongside the Bicep deployment may have had its image replaced by the older one
# read above. If so, run it again: same commit, and it checks /healthz. Done even if Bicep failed,
# since it may have got as far as the web app.
if [[ -n "$OLD_IMAGE" ]]; then
  wait_for_deploys
  OVERLAPPED=""
  while read -r run _ conclusion; do
    [[ -n "$run" && "$conclusion" != skipped && "$conclusion" != cancelled ]] || continue
    grep -q "^$run " <<<"$RUNS_BEFORE" || OVERLAPPED="${run%%:*}"
  done <<<"$RUNS"
  if [[ -n "$OVERLAPPED" ]]; then
    NOW_IMAGE="$(live_image)"
    if [[ "$NOW_IMAGE" == "$OLD_IMAGE" ]]; then
      echo "==> A Deploy ran during this setup; re-running it so its image is the live one"
      gh run rerun "$OVERLAPPED" --repo "$REPO"
      echo "    Check it passes: https://github.com/$REPO/actions/runs/$OVERLAPPED"
    fi
  fi
fi
[[ "$BICEP_OK" == true ]] || { echo "the Bicep deployment failed (see above)" >&2; exit 1; }

out() { python3 -c "import json,sys; print(json.load(sys.stdin)['$1']['value'])" <<<"$OUT"; }
APP_NAME="$(out appName)"
KEY_VAULT_NAME="$(out keyVaultName)"

retry az keyvault secret list --vault-name "$KEY_VAULT_NAME" -o none
# Listed rather than shown, so a failed lookup can't pass for "no key yet" and replace it.
KEY_ID="$(az keyvault secret list --vault-name "$KEY_VAULT_NAME" --query "[?name=='$SECRET_NAME'].id" -o tsv)"
if [[ "${ROTATE:-}" == "1" || -z "$KEY_ID" ]]; then
  echo "==> Writing a new $SECRET_NAME"
  # Through a private temp file, so the key isn't on a command line or in shell history.
  TMP="$(umask 077 && mktemp)"
  trap 'rm -f "$TMP"' EXIT
  printf '%s' "$(openssl rand -base64 32)" >"$TMP"
  retry az keyvault secret set --vault-name "$KEY_VAULT_NAME" --name "$SECRET_NAME" \
    --file "$TMP" --encoding utf-8 --content-type "base64 AES-256 key" -o none
  rm -f "$TMP"
  # App Service caches Key Vault references for up to 24 hours and a plain restart may keep the
  # cached value, so ask it to fetch them again before restarting.
  retry az rest --method post -o none --url "https://management.azure.com/subscriptions/$SUBSCRIPTION_ID/resourceGroups/$RESOURCE_GROUP/providers/Microsoft.Web/sites/$APP_NAME/config/configreferences/appsettings/refresh?api-version=2022-03-01"
  az webapp restart -g "$RESOURCE_GROUP" -n "$APP_NAME" -o none
else
  echo "==> $SECRET_NAME already exists (ROTATE=1 to replace it; that signs everyone out)"
fi

echo "==> GitHub environment $GH_ENVIRONMENT (main branch only) and Actions settings"
gh api -X PUT "repos/$REPO/environments/$GH_ENVIRONMENT" --input - >/dev/null <<EOT
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOT
BRANCH_POLICIES="$(gh api "repos/$REPO/environments/$GH_ENVIRONMENT/deployment-branch-policies" --jq '.branch_policies[].name')"
if ! grep -qx main <<<"$BRANCH_POLICIES"; then
  gh api -X POST "repos/$REPO/environments/$GH_ENVIRONMENT/deployment-branch-policies" -f name=main -f type=branch >/dev/null
fi
gh secret set AZURE_CLIENT_ID --repo "$REPO" --body "$CLIENT_ID"
gh secret set AZURE_TENANT_ID --repo "$REPO" --body "$TENANT_ID"
gh secret set AZURE_SUBSCRIPTION_ID --repo "$REPO" --body "$SUBSCRIPTION_ID"
gh variable set AZURE_RESOURCE_GROUP --repo "$REPO" --body "$RESOURCE_GROUP"
gh variable set AZURE_APP_NAME --repo "$REPO" --body "$APP_NAME"

cat <<EOT

Done.
  Web app:  $APP_NAME ($(out defaultHostName))
  MCP URL:  $(out mcpUrl)
EOT
if [[ -n "$CUSTOM_DOMAIN" && "$BOUND" != "true" ]]; then
  SUB="${CUSTOM_DOMAIN%%.*}"
  cat <<EOT

DNS records for $CUSTOM_DOMAIN (not proxied, e.g. Cloudflare "DNS only"), then run
infra/custom-domain.sh and this script again:
  CNAME  $SUB          $(out defaultHostName)
  TXT    asuid.$SUB    $(out customDomainVerificationId)
EOT
fi
