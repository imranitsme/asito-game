param(
  [Parameter(Mandatory = $true)]
  [string]$WorkerUrl
)

$uri = $null
if (-not [Uri]::TryCreate($WorkerUrl, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -ne "https") {
  throw "WorkerUrl must be the HTTPS address printed by wrangler deploy."
}

$secureSecret = Read-Host "Enter the temporary SETUP_SECRET (input is hidden)" -AsSecureString
$secretPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureSecret)

try {
  $secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($secretPointer)
  $response = Invoke-RestMethod `
    -Method Post `
    -Uri ($WorkerUrl.TrimEnd("/") + "/api/setup-webhook") `
    -Headers @{ Authorization = "Bearer $secret" } `
    -ContentType "application/json"

  if (-not $response.ok) {
    throw "Webhook setup did not return success."
  }
  Write-Host "Telegram bot webhook configured successfully."
}
finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($secretPointer)
  $secret = $null
}
