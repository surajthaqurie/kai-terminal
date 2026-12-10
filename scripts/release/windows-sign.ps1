<#
Windows Authenticode signing for release builds.

  pwsh scripts/release/windows-sign.ps1 -Prepare               # once per job, before the build
  pwsh scripts/release/windows-sign.ps1 -Sign <path>            # Tauri's signCommand, per file
  pwsh scripts/release/windows-sign.ps1 -Verify <dir>           # after the build

-Prepare decides whether this build signs. Signing is REQUIRED when KAI_REQUIRE_SIGNING
is 1/true or GITHUB_REF is a release tag; then a missing WINDOWS_CERTIFICATE or
WINDOWS_CERTIFICATE_PASSWORD fails here (names only, never values). With the certificate it
decodes it into a private temporary file, finds signtool.exe for this machine's
architecture (the Windows SDK is not on PATH on GitHub runners) and writes a Tauri config
that makes the bundler call this script for every file it signs: the app's kai.exe, the
NSIS installer and its uninstaller, and the MSI, in the order the bundler builds them (the
inner executable is signed before it is packed). Outputs (GITHUB_ENV): KAI_WINDOWS_SIGNING
(1/0), KAI_SIGN_PFX, KAI_SIGNTOOL, KAI_TAURI_SIGN_CONFIG.

-Sign signs one file (SHA-256, RFC 3161 timestamp, retried on a timestamp-server hiccup)
and verifies the result. -Verify checks every installer under <dir> carries a valid
signature, when this build signs.

The certificate is a password-protected .pfx in a GitHub secret. Code-signing certificates
issued since June 2023 keep their key in hardware (CA/Browser Forum), which a .pfx secret
cannot hold: for such a certificate, replace the signtool call in Invoke-KaiSign with the
provider's signer (Azure Trusted Signing, a cloud HSM); everything else stays.
#>
param(
  [switch]$Prepare,
  [string]$Sign,
  [string]$Verify
)
$ErrorActionPreference = 'Stop'
$Timestamp = 'http://timestamp.digicert.com'

function Test-SigningRequired {
  $flag = "$env:KAI_REQUIRE_SIGNING".Trim().ToLowerInvariant()
  return ($flag -in @('1', 'true', 'yes')) -or ("$env:GITHUB_REF" -like 'refs/tags/v*')
}

function Find-SignTool {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $onPath = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($onPath) { return $onPath.Source }
  $kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  $found = Get-ChildItem -Path $kits -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.Directory.Name -eq $arch } |
    Sort-Object { [version]($_.Directory.Parent.Name -replace '[^0-9.]', '') } -Descending |
    Select-Object -First 1
  if (-not $found) { throw "signtool.exe ($arch) not found under $kits" }
  return $found.FullName
}

function Add-GithubEnv([string]$Name, [string]$Value) {
  if ($env:GITHUB_ENV) { "$Name=$Value" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8 }
  Set-Item -Path "Env:$Name" -Value $Value
}

function Invoke-KaiSign([string]$Path) {
  $signtool = $env:KAI_SIGNTOOL
  if (-not $signtool -or -not $env:KAI_SIGN_PFX) { throw 'windows-sign.ps1 -Sign runs only after -Prepare enabled signing' }
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    & $signtool sign /f $env:KAI_SIGN_PFX /p $env:WINDOWS_CERTIFICATE_PASSWORD /fd sha256 /tr $Timestamp /td sha256 $Path | Out-Host
    if ($LASTEXITCODE -eq 0) { break }
    if ($attempt -eq 3) { throw "signtool could not sign $Path (exit $LASTEXITCODE)" }
    Write-Host "signing $Path failed (attempt $attempt of 3, often the timestamp server); retrying in 10 s"
    Start-Sleep -Seconds 10
  }
  & $signtool verify /pa /tw $Path | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "the signature on $Path does not verify" }
  Write-Host "signed and verified: $Path"
}

if ($Prepare) {
  $required = Test-SigningRequired
  $missing = @('WINDOWS_CERTIFICATE', 'WINDOWS_CERTIFICATE_PASSWORD') | Where-Object { -not (Get-Item "Env:$_" -ErrorAction SilentlyContinue).Value }
  if ($missing.Count -eq 2 -and -not $required) {
    Write-Host '::warning::No Windows signing certificate and signing is not required: building UNSIGNED installers (development build).'
    Add-GithubEnv 'KAI_WINDOWS_SIGNING' '0'
    exit 0
  }
  if ($missing.Count -gt 0) {
    $why = if ($required) { 'signing is required for this build' } else { 'the certificate is only partly configured' }
    Write-Host "::error::Windows signing: $why, but these secrets are not set: $($missing -join ', ') (RELEASE_GUIDE.md, section 1.1)."
    exit 1
  }
  $pfx = Join-Path $env:RUNNER_TEMP 'kai-codesign.pfx'
  try { [IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:WINDOWS_CERTIFICATE)) }
  catch { Write-Host '::error::Windows signing: WINDOWS_CERTIFICATE is not base64.'; exit 1 }
  # Readable by the runner's user only.
  icacls $pfx /inheritance:r /grant:r "$($env:USERNAME):(R,W,D)" | Out-Null
  $signtool = Find-SignTool
  Write-Host "signtool: $signtool"
  # One merged config for the bundler: the bundled-Node resources plus the sign command.
  $base = Get-Content -Raw -Path (Join-Path $PSScriptRoot '..\..\src-tauri\tauri.bundled-node.conf.json') | ConvertFrom-Json
  $script = (Resolve-Path (Join-Path $PSScriptRoot 'windows-sign.ps1')).Path
  $base.bundle | Add-Member -NotePropertyName windows -NotePropertyValue ([pscustomobject]@{
      signCommand = "pwsh -NoProfile -NonInteractive -File $script -Sign %1"
    }) -Force
  $config = Join-Path $env:RUNNER_TEMP 'tauri.windows-sign.conf.json'
  $base | ConvertTo-Json -Depth 10 | Out-File -FilePath $config -Encoding utf8
  Add-GithubEnv 'KAI_WINDOWS_SIGNING' '1'
  Add-GithubEnv 'KAI_SIGN_PFX' $pfx
  Add-GithubEnv 'KAI_SIGNTOOL' $signtool
  Add-GithubEnv 'KAI_TAURI_SIGN_CONFIG' $config
  Write-Host 'Windows signing enabled: the bundler signs kai.exe, the installers and the uninstaller.'
  exit 0
}

if ($Sign) {
  Invoke-KaiSign $Sign
  exit 0
}

if ($Verify) {
  if ("$env:KAI_WINDOWS_SIGNING" -ne '1') {
    if (Test-SigningRequired) { Write-Host '::error::Windows signing is required, but this build did not sign.'; exit 1 }
    Write-Host 'Unsigned development build: nothing to verify.'
    exit 0
  }
  $files = Get-ChildItem -Path $Verify -Recurse -Include *.exe, *.msi -File
  if (-not $files) { Write-Host "::error::No Windows installers under $Verify."; exit 1 }
  $bad = 0
  foreach ($f in $files) {
    $sig = Get-AuthenticodeSignature -LiteralPath $f.FullName
    Write-Host "$($f.Name): $($sig.Status) $($sig.SignerCertificate.Subject)"
    if ($sig.Status -ne 'Valid') { $bad++ }
  }
  if ($bad -gt 0) { Write-Host "::error::$bad installer(s) are not validly signed."; exit 1 }
  Write-Host 'Every installer is validly signed.'
  exit 0
}

Write-Host 'usage: windows-sign.ps1 -Prepare | -Sign <path> | -Verify <dir>'
exit 2
