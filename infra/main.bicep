// Everything smartmeter-mcp runs on, in its own resource group, except the App Service plan:
// the web app joins an EXISTING Linux plan (planId), which may live in another resource group.
//
// Deployed by infra/setup.sh from a machine signed in as an Owner, not by CI. CI's identity
// only has Website Contributor on the web app, enough to swap the container image and restart.
//
// The custom domain's hostname binding and managed certificate are created once by
// infra/custom-domain.sh, not here: declaring them in Bicep makes every deploy briefly drop
// the certificate. Incremental deployments leave bindings they don't declare alone.
targetScope = 'resourceGroup'

@description('Azure region. Must match the App Service plan\'s region.')
param location string = resourceGroup().location

@description('Resource ID of the existing Linux App Service plan (Basic or higher) the app runs on.')
param planId string

@description('Globally unique web app name; becomes <name>.azurewebsites.net.')
param appName string = 'smartmeter-mcp-${uniqueString(resourceGroup().id)}'

@description('Container image. infra/setup.sh passes the one already running so a re-run doesn\'t roll back a CI deploy.')
param image string = 'ghcr.io/<owner>/smartmeter-mcp:latest'

@description('Custom domain clients use, e.g. smartmeter.example.com. Always accepted as a Host; becomes the public URL once bound.')
param customDomain string = ''

@description('True once infra/custom-domain.sh has bound customDomain with a certificate. Switches PUBLIC_URL and the uptime test to it.')
param customDomainBound bool = false

@description('Comma-separated "source:username" entries allowed to use the server, e.g. glowmarkt:you@example.com. Empty allows any account.')
@secure() // keeps usernames out of the deployment history
param allowedUsers string = ''

@description('Extra exact https redirect URIs OAuth clients may register, comma-separated (Claude and loopback are built in).')
param oauthRedirectUris string = ''

@description('Email address for uptime alerts. Empty skips the alert (the availability test still runs).')
@secure() // keeps the address out of the deployment history
param alertEmail string = ''

@description('Object ID of the person running setup: gets Key Vault Secrets Officer to write and rotate the token key.')
param deployerObjectId string

@description('Object ID of the GitHub Actions service principal (app registration). Gets Website Contributor on the web app only. Empty skips it.')
param githubPrincipalId string = ''

@description('Key Vault name (3-24 chars, globally unique).')
param keyVaultName string = 'kv-smartmtr-${take(uniqueString(resourceGroup().id), 10)}'

@description('Seconds between availability checks from each location. Each check is billed.')
@allowed([
  300
  600
  900
])
param availabilityTestFrequency int = 900

@description('Days to keep App Service logs (including the audit log) in Log Analytics.')
@minValue(30)
@maxValue(730)
param logRetentionDays int = 30

@description('Daily Log Analytics ingestion cap in GB, so a log storm cannot run up a bill.')
param logDailyCapGb string = '0.15'

var tokenSecretName = 'oauth-token-key'

// Built-in role definition IDs.
var roles = {
  keyVaultSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6'
  keyVaultSecretsOfficer: 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'
  websiteContributor: 'de139f84-1756-47ae-9be6-808fbbe84772'
}

// ---- Identity and secrets -------------------------------------------------------------------

// The web app's own identity. It can read Key Vault secrets and nothing else.
resource appIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'id-${appName}'
  location: location
}

// Holds one secret, "oauth-token-key": 32 random bytes that encrypt OAuth tokens. setup.sh
// generates it straight into the vault, so it never touches GitHub, CI or app settings.
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: keyVaultName
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    publicNetworkAccess: 'Enabled' // App Service resolves references over the public endpoint
  }
}

resource appReadsSecrets 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, appIdentity.id, roles.keyVaultSecretsUser)
  scope: vault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.keyVaultSecretsUser)
    principalId: appIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource deployerWritesSecrets 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, deployerObjectId, roles.keyVaultSecretsOfficer)
  scope: vault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.keyVaultSecretsOfficer)
    principalId: deployerObjectId
    principalType: 'User'
  }
}

// ---- Web app --------------------------------------------------------------------------------

resource app 'Microsoft.Web/sites@2024-04-01' = {
  name: appName
  location: location
  kind: 'app,linux,container'
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${appIdentity.id}': {}
    }
  }
  properties: {
    serverFarmId: planId
    keyVaultReferenceIdentity: appIdentity.id
    httpsOnly: true
    clientAffinityEnabled: false
    siteConfig: {
      // A public image, so App Service pulls it without registry credentials.
      linuxFxVersion: 'DOCKER|${image}'
      alwaysOn: true
      healthCheckPath: '/healthz'
      http20Enabled: true
      minTlsVersion: '1.2'
      scmMinTlsVersion: '1.2'
      ftpsState: 'Disabled'
    }
  }
}

var publicHost = customDomainBound && !empty(customDomain) ? customDomain : app.properties.defaultHostName

resource appSettings 'Microsoft.Web/sites/config@2024-04-01' = {
  parent: app
  name: 'appsettings'
  properties: {
    WEBSITES_PORT: '3000'
    WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'false'
    DOCKER_REGISTRY_SERVER_URL: 'https://ghcr.io'
    NODE_ENV: 'production'
    HOST: '0.0.0.0'
    PORT: '3000'
    LOG_LEVEL: 'info'
    // One trusted hop: App Service's front end, which appends the client IP to X-Forwarded-For.
    TRUST_PROXY: '1'
    ALLOWED_HOSTS: empty(customDomain)
      ? app.properties.defaultHostName
      : '${app.properties.defaultHostName},${customDomain}'
    // The OAuth issuer and MCP URL clients see.
    PUBLIC_URL: 'https://${publicHost}'
    OAUTH_TOKEN_KEY: '@Microsoft.KeyVault(VaultName=${vault.name};SecretName=${tokenSecretName})'
    OAUTH_REDIRECT_URIS: oauthRedirectUris
    ALLOWED_USERS: allowedUsers
    AUTH_FAILURE_LIMIT: '10'
    AUTH_FAILURE_WINDOW_SECONDS: '900'
    // Per-account tool call limits (a runaway-agent safety net).
    READ_CALLS_PER_MINUTE: '120'
    READ_CALLS_PER_HOUR: '1500'
  }
  dependsOn: [
    appReadsSecrets
  ]
}

// Turn off basic-auth publishing (FTP and Kudu/SCM passwords).
resource ftpPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2024-04-01' = {
  parent: app
  name: 'ftp'
  properties: {
    allow: false
  }
}

resource scmPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2024-04-01' = {
  parent: app
  name: 'scm'
  properties: {
    allow: false
  }
}

// GitHub Actions may change this one web app (swap the image, restart) and nothing else.
resource githubDeploys 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(githubPrincipalId)) {
  name: guid(app.id, githubPrincipalId, roles.websiteContributor)
  scope: app
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.websiteContributor)
    principalId: githubPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// ---- Monitoring -----------------------------------------------------------------------------
// Console output (JSON request and audit log lines) goes to Log Analytics. Application Insights
// runs an availability test against /healthz and, when alertEmail is set, emails when it fails.

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${appName}-logs'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: logRetentionDays
    workspaceCapping: {
      dailyQuotaGb: json(logDailyCapGb)
    }
  }
}

resource appLogs 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'logs-to-workspace'
  scope: app
  properties: {
    workspaceId: logs.id
    logs: [
      {
        category: 'AppServiceConsoleLogs' // stdout: request log and audit lines
        enabled: true
      }
      {
        category: 'AppServicePlatformLogs' // container starts, image pulls, health check restarts
        enabled: true
      }
    ]
  }
}

resource insights 'Microsoft.Insights/components@2020-02-02' = {
  name: '${appName}-insights'
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logs.id
    // Only the availability test writes here; the app itself sends no telemetry.
    IngestionMode: 'LogAnalytics'
  }
}

// Three regions, so one region's blip doesn't page anyone; the alert needs two to fail.
var testLocations = [
  'emea-gb-db3-azr' // UK South
  'emea-nl-ams-azr' // West Europe
  'us-va-ash-azr' // East US
]

resource uptime 'Microsoft.Insights/webtests@2022-06-15' = {
  name: '${appName}-uptime'
  location: location
  kind: 'standard'
  tags: {
    'hidden-link:${insights.id}': 'Resource'
  }
  properties: {
    SyntheticMonitorId: '${appName}-uptime'
    Name: 'Smart meter MCP health'
    Kind: 'standard'
    Enabled: true
    Frequency: availabilityTestFrequency
    Timeout: 30
    RetryEnabled: true
    Locations: [for id in testLocations: { Id: id }]
    Request: {
      RequestUrl: 'https://${publicHost}/healthz'
      HttpVerb: 'GET'
      ParseDependentRequests: false
    }
    ValidationRules: {
      ExpectedHttpStatusCode: 200
      SSLCheck: true
      SSLCertRemainingLifetimeCheck: 7
      ContentValidation: {
        ContentMatch: '"status":"ok"'
        IgnoreCase: false
        PassIfTextFound: true
      }
    }
  }
}

resource alertGroup 'Microsoft.Insights/actionGroups@2023-01-01' = if (!empty(alertEmail)) {
  name: '${appName}-alerts'
  location: 'global'
  properties: {
    groupShortName: 'smartmeter'
    enabled: true
    emailReceivers: [
      {
        name: 'owner'
        emailAddress: alertEmail
        useCommonAlertSchema: true
      }
    ]
  }
}

resource downAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(alertEmail)) {
  name: '${appName}-down'
  location: 'global'
  properties: {
    description: 'The smart meter MCP server health check failed from 2 or more regions.'
    severity: 1
    enabled: true
    scopes: [
      uptime.id
      insights.id
    ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.WebtestLocationAvailabilityCriteria'
      webTestId: uptime.id
      componentId: insights.id
      failedLocationCount: 2
    }
    autoMitigate: true
    actions: [
      {
        actionGroupId: alertGroup.id
      }
    ]
  }
}

output appName string = app.name
output appId string = app.id
output defaultHostName string = app.properties.defaultHostName
// Value for the asuid.<subdomain> TXT record that proves you own the custom domain.
output customDomainVerificationId string = app.properties.customDomainVerificationId
output keyVaultName string = vault.name
output mcpUrl string = 'https://${publicHost}/mcp'
output logWorkspaceName string = logs.name
