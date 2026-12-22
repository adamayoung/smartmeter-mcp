#!/usr/bin/env bash
# Runs infra/setup.sh against fake az and gh commands and checks what it would deploy.
# Touches nothing real: every az, gh and sleep call hits the stubs below.
set -euo pipefail
cd "$(dirname "$0")/../.."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/bin"

cat >"$WORK/bin/az" <<'EOT'
#!/usr/bin/env bash
echo "az $*" >>"$STATE/calls"
if [[ -n "${FAIL_ON:-}" && "$*" == *"$FAIL_ON"* ]]; then echo "fake az failure" >&2; exit 1; fi
case "$*" in
  "webapp list "*) cat "$STATE/app" ;;
  "webapp config show "*) cat "$STATE/image" ;;
  "webapp config appsettings list "*) cat "$STATE/settings" ;;
  "webapp config hostname list "*SniEnabled*) cat "$STATE/bound" ;;
  "webapp config hostname list "*) cat "$STATE/hostnames" ;;
  "keyvault secret list "*"--query"*) cat "$STATE/key" ;;
  "deployment group create "*)
    printf '%s\n' "$@" >"$STATE/params"
    # A Deploy that swaps the image just before Bicep writes the old one back, or just after.
    case "${OVERLAP:-}" in
      before) echo "2:1 completed failure" >>"$STATE/runs" ;;
      after) echo "2:1 completed success" >>"$STATE/runs"; echo "DOCKER|ghcr.io/o/r:new" >"$STATE/image" ;;
      skipped) echo "2:1 completed skipped" >>"$STATE/runs" ;;
    esac
    [[ -z "${BICEP_FAILS:-}" ]] || exit 1
    echo '{"appName":{"value":"app"},"keyVaultName":{"value":"kv"},"defaultHostName":{"value":"app.azurewebsites.net"},"mcpUrl":{"value":"https://x/mcp"},"customDomainVerificationId":{"value":"v"}}' ;;
  *"--query location "*) echo uksouth ;;
  *"-o tsv"*) echo stub ;;
esac
EOT
cat >"$WORK/bin/gh" <<'EOT'
#!/usr/bin/env bash
echo "gh $*" >>"$STATE/calls"
case "$*" in
  "run list "*)
    cat "$STATE/runs"
    # A run that's waiting its turn finishes by the next look.
    sed 's/ queued $/ completed success/' "$STATE/runs" >"$STATE/runs.next"
    mv "$STATE/runs.next" "$STATE/runs" ;;
  *deployment-branch-policies*) echo main ;;
  "api repos/o/r "*) echo "1 2" ;;
esac
EOT
printf '#!/bin/sh\necho "sleep $*" >>"$STATE/calls"\n' >"$WORK/bin/sleep"
chmod +x "$WORK"/bin/*

FAILURES=0
start() { # a live app on a bound custom domain, with one past Deploy
  NAME="$1"
  export STATE="$WORK/state"
  rm -rf "$STATE"; mkdir "$STATE"
  : >"$STATE/calls"
  echo app >"$STATE/app"
  echo "DOCKER|ghcr.io/o/r:old" >"$STATE/image"
  echo '[{"name":"ALLOWED_USERS","value":"glowmarkt:user@example.com"},{"name":"OAUTH_REDIRECT_URIS","value":"https://a.example.com/cb"}]' >"$STATE/settings"
  echo mcp.example.com >"$STATE/hostnames"
  echo mcp.example.com >"$STATE/bound"
  echo key-id >"$STATE/key"
  echo "1:1 completed success" >"$STATE/runs"
}
setup() { # run setup.sh with the given VAR=value settings
  RC=0
  env -u ALLOWED_USERS -u OAUTH_REDIRECT_URIS -u CUSTOM_DOMAIN -u ALERT_EMAIL -u ROTATE \
    PATH="$WORK/bin:$PATH" REPO=o/r PLAN_ID=/plan "$@" ./infra/setup.sh >"$STATE/log" 2>&1 || RC=$?
}
check() { # check <what> <command...>
  local what="$1"; shift
  if "$@"; then echo "ok   $NAME: $what"; else
    echo "FAIL $NAME: $what"; sed 's/^/     | /' "$STATE/log"; FAILURES=$((FAILURES + 1))
  fi
}
passed() { [[ $RC -eq 0 ]]; }
stopped() { [[ $RC -ne 0 ]]; }
param() { grep -qxF -- "$1" "$STATE/params"; }
called() { grep -qF -- "$1" "$STATE/calls"; }
not() { ! "$@"; }

start "key rotation"
setup ROTATE=1
check "succeeds" passed
check "keeps the custom domain" param customDomain=mcp.example.com
check "keeps it as the public URL" param customDomainBound=true
check "keeps the allow-list" param allowedUsers=glowmarkt:user@example.com
check "keeps the redirect URIs" param oauthRedirectUris=https://a.example.com/cb
check "keeps the image" param image=ghcr.io/o/r:old
check "writes a key" called "keyvault secret set"
check "leaves Deploy alone" not called "run rerun"

start "plain re-run"
setup
check "succeeds" passed
check "doesn't replace the key" not called "keyvault secret set"

start "values set by the caller"
setup CUSTOM_DOMAIN= ALLOWED_USERS=glowmarkt:other@example.com OAUTH_REDIRECT_URIS=
check "succeeds" passed
check "clears the domain" param customDomain=
check "unbinds it" param customDomainBound=false
check "uses the given allow-list" param allowedUsers=glowmarkt:other@example.com
check "clears the redirect URIs" param oauthRedirectUris=

start "domain not on the app yet"
: >"$STATE/hostnames"; : >"$STATE/bound"
setup CUSTOM_DOMAIN=new.example.com
check "succeeds" passed
check "accepts the domain" param customDomain=new.example.com
check "isn't bound" param customDomainBound=false
check "prints the DNS records" grep -q "asuid.new" "$STATE/log"

start "several custom domains"
echo other.example.com >>"$STATE/hostnames"
setup
check "stops" stopped
check "deploys nothing" not called "deployment group create"

start "first setup"
: >"$STATE/app"; : >"$STATE/runs"; : >"$STATE/key"
setup ALLOWED_USERS=glowmarkt:user@example.com
check "succeeds" passed
check "uses the latest image" param image=ghcr.io/o/r:latest
check "uses the given allow-list" param allowedUsers=glowmarkt:user@example.com
check "writes a key" called "keyvault secret set"

for lookup in "webapp list" "webapp config show" "webapp config appsettings list" "webapp config hostname list" "SniEnabled"; do
  start "failed lookup ($lookup)"
  setup FAIL_ON="$lookup"
  check "stops" stopped
  check "deploys nothing" not called "deployment group create"
done

start "allow-list missing from the live settings"
echo '[]' >"$STATE/settings"
setup
check "stops" stopped
check "deploys nothing" not called "deployment group create"

start "failed key lookup"
setup FAIL_ON="[?name=='oauth-token-key']"
check "stops" stopped
check "doesn't replace the key" not called "keyvault secret set"

start "Deploy waiting its turn"
echo "2:1 queued " >>"$STATE/runs"
setup
check "succeeds" passed
check "waits for it" called "sleep 15"
check "doesn't re-run it" not called "run rerun"

start "Deploy whose image was replaced"
setup OVERLAP=before
check "succeeds" passed
check "re-runs that Deploy" called "gh run rerun 2 "

start "Deploy whose image was replaced, then Bicep failed"
setup OVERLAP=before BICEP_FAILS=1
check "stops" stopped
check "re-runs that Deploy" called "gh run rerun 2 "

start "Deploy that wrote last"
setup OVERLAP=after
check "succeeds" passed
check "doesn't re-run it" not called "run rerun"

start "skipped Deploy"
setup OVERLAP=skipped
check "succeeds" passed
check "doesn't re-run it" not called "run rerun"

[[ $FAILURES -eq 0 ]] || { echo "$FAILURES failed" >&2; exit 1; }
echo "all passed"
