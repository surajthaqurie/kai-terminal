<#
Windows Authenticode signing for release builds.

  pwsh scripts/release/windows-sign.ps1 -Prepare               # in the bundle step, before `tauri bundle`
  pwsh scripts/release/windows-sign.ps1 -Sign <path>            # Tauri's signCommand, per file
  pwsh scripts/release/windows-sign.ps1 -Verify <dir>           # after the bundle step
  pwsh scripts/release/windows-sign.ps1 -Cleanup                # always(): removes decoded credentials

Two signing modes (RELEASE_GUIDE.md, section 1.1), picked by the repository variable
WINDOWS_SIGNING_MODE, or inferred from which secrets exist when it is unset:

  pfx                     an exportable code-signing .pfx: secrets WINDOWS_CERTIFICATE (base64)
                          and WINDOWS_CERTIFICATE_PASSWORD, variable WINDOWS_SIGNER_THUMBPRINT
                          (the certificate's SHA-1 thumbprint; the .pfx must have exactly it).
  azure-trusted-signing   Azure Trusted Signing (Microsoft "Artifact Signing"), whose key never
                          leaves Microsoft's HSM: secrets AZURE_SIGNING_TENANT_ID,
                          AZURE_SIGNING_CLIENT_ID, AZURE_SIGNING_CLIENT_SECRET (an Entra app with
                          the "Trusted Signing Certificate Profile Signer" role), variables
                          AZURE_SIGNING_ENDPOINT, AZURE_SIGNING_ACCOUNT, AZURE_SIGNING_PROFILE and
                          WINDOWS_SIGNER_SUBJECT (the certificate subject; Trusted Signing renews
                          the certificate daily, so the subject, not a thumbprint, is pinned).
                          signtool loads Microsoft's signing dlib (NuGet package
                          Microsoft.ArtifactSigning.Client, pinned version and SHA-256 below).

-Prepare decides whether this build signs. Signing is REQUIRED when KAI_REQUIRE_SIGNING is
1/true or GITHUB_REF is a release tag; then a missing credential fails here (names only, never
values), unless KAI_ALLOW_UNSIGNED_INSTALLERS is 1/true and no Windows credential is set at all:
then the release ships unsigned Windows installers. A mode that is only partly configured always
fails. With credentials it sets up the
mode, finds signtool.exe (the Windows SDK is not on PATH on GitHub runners) and writes a Tauri
config whose bundle.windows.signCommand makes `tauri bundle` call this script for every file it
signs: the app's kai.exe, the NSIS installer and its uninstaller, and the MSI, in the order the
bundler builds them (the inner executable is signed before it is packed).

Credentials stay in the process that runs -Prepare and `tauri bundle` (one workflow step):
only the non-secret results go to GITHUB_ENV for -Verify (KAI_WINDOWS_SIGNING,
KAI_WINDOWS_SIGNING_MODE and the signer pin). The decoded .pfx is written to a fixed path in
RUNNER_TEMP, readable by the runner account only, and -Cleanup (an always() step) deletes it.

-Sign signs one file (SHA-256, RFC 3161 timestamp, retried on a timestamp-server hiccup) and
checks the result is validly signed BY THE PINNED SIGNER. -Verify checks the same for every
installer under <dir> when this build signs.
#>
param(
  [switch]$Prepare,
  [string]$Sign,
  [string]$Verify,
  [switch]$Cleanup
)
$ErrorActionPreference = 'Stop'
$PfxTimestamp = 'http://timestamp.digicert.com'
$AzureTimestamp = 'http://timestamp.acs.microsoft.com'
# Microsoft's signing dlib for Trusted Signing / Artifact Signing. The SHA-256 was taken from the
# package downloaded from nuget.org and cross-checked against the SHA-512 nuget.org's catalog
# publishes for it (catalog entry 2026.11.03.23.59.51). Change both together.
$DlibPackage = 'microsoft.artifactsigning.client'
$DlibVersion = '1.0.151'
$DlibSha256 = '35375a4bc4e1102da729fc3d8d9925f774c3baae6b8b7ff6398d948ca9ab0d8a'
# Fixed path, so the always() cleanup step finds it even when -Prepare failed half-way.
$PfxName = 'kai-codesign.pfx'

$Modes = [ordered]@{
  'pfx'                   = @{
    Secrets = @('WINDOWS_CERTIFICATE', 'WINDOWS_CERTIFICATE_PASSWORD')
    Vars    = @('WINDOWS_SIGNER_THUMBPRINT')
  }
  'azure-trusted-signing' = @{
    Secrets = @('AZURE_SIGNING_TENANT_ID', 'AZURE_SIGNING_CLIENT_ID', 'AZURE_SIGNING_CLIENT_SECRET')
    Vars    = @('AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE', 'WINDOWS_SIGNER_SUBJECT')
  }
}

function Get-EnvValue([string]$Name) { "$((Get-Item "Env:$Name" -ErrorAction SilentlyContinue).Value)".Trim() }
function Test-EnvSet([string]$Name) { (Get-EnvValue $Name) -ne '' }
function Get-ModeNames([string]$Mode) { @($Modes[$Mode].Secrets) + @($Modes[$Mode].Vars) }

function Test-SigningRequired {
  $flag = (Get-EnvValue 'KAI_REQUIRE_SIGNING').ToLowerInvariant()
  return ($flag -in @('1', 'true', 'yes')) -or ("$env:GITHUB_REF" -like 'refs/tags/v*')
}

# Set in release.yml until a certificate exists. Covers only a run with no Windows credential at all.
function Test-UnsignedAllowed {
  return (Get-EnvValue 'KAI_ALLOW_UNSIGNED_INSTALLERS').ToLowerInvariant() -in @('1', 'true', 'yes')
}

function Find-SignTool([string]$Arch) {
  $onPath = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($onPath -and -not $Arch) { return $onPath.Source }
  if (-not $Arch) { $Arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' } }
  # Unset off Windows: there is no Windows SDK to look in.
  if (-not ${env:ProgramFiles(x86)}) { throw "signtool.exe ($Arch) not found: this machine has no Windows SDK" }
  $kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  $found = Get-ChildItem -Path $kits -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.Directory.Name -eq $Arch } |
    Sort-Object { [version]($_.Directory.Parent.Name -replace '[^0-9.]', '') } -Descending |
    Select-Object -First 1
  if (-not $found) { throw "signtool.exe ($Arch) not found under $kits" }
  return $found.FullName
}

# Non-secret results that -Verify (a later step) needs.
function Add-GithubEnv([string]$Name, [string]$Value) {
  if ($env:GITHUB_ENV) { "$Name=$Value" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8 }
  Set-Item -Path "Env:$Name" -Value $Value
}
# Everything else stays in this process and the bundler it starts.
function Set-ProcessEnv([string]$Name, [string]$Value) { Set-Item -Path "Env:$Name" -Value $Value }

function Stop-Prepare([string]$Message) {
  Write-Host "::error::Windows signing: $Message"
  Remove-KaiCredentials
  exit 1
}

function Remove-KaiCredentials {
  if ($env:RUNNER_TEMP) {
    $pfx = Join-Path $env:RUNNER_TEMP $PfxName
    if (Test-Path -LiteralPath $pfx) { Remove-Item -LiteralPath $pfx -Force -ErrorAction SilentlyContinue }
  }
}

<#
The mode this environment means: $null (nothing configured), or a mode name. Exits with an error
for an unknown WINDOWS_SIGNING_MODE, credentials of two modes, or another mode's leftovers.
Variables alone (a signer pin) do not configure a mode: they are visible to runs that get no
secrets (scripts/release/signing-preflight.mjs decides the same way).
#>
function Resolve-SigningMode {
  $explicit = (Get-EnvValue 'WINDOWS_SIGNING_MODE').ToLowerInvariant()
  if ($explicit) {
    if (-not $Modes.Contains($explicit)) {
      Stop-Prepare "WINDOWS_SIGNING_MODE is '$explicit'; it must be one of $($Modes.Keys -join ', ')."
    }
    $mode = $explicit
  } else {
    $touched = @($Modes.Keys | Where-Object { @($Modes[$_].Secrets | Where-Object { Test-EnvSet $_ }).Count -gt 0 })
    if ($touched.Count -gt 1) {
      Stop-Prepare "credentials for more than one mode are set ($($touched -join ', ')); set WINDOWS_SIGNING_MODE to the one to use and remove the others."
    }
    if ($touched.Count -eq 0) { return $null }
    $mode = $touched[0]
  }
  if (@($Modes[$mode].Secrets | Where-Object { Test-EnvSet $_ }).Count -eq 0) { return $null }
  $foreign = @($Modes.Keys | Where-Object { $_ -ne $mode } | ForEach-Object { Get-ModeNames $_ } | Where-Object { Test-EnvSet $_ })
  if ($foreign.Count -gt 0) {
    Stop-Prepare "mode $mode is in use, but $($foreign -join ', ') (another mode's settings) are also set; remove them."
  }
  return $mode
}

function Get-NormalizedThumbprint([string]$Text) { ($Text -replace '[\s:]', '').ToUpperInvariant() }

<# Why a signature is not acceptable, or $null when it is: valid, and by the pinned signer. #>
function Get-SignerProblem($Signature) {
  if ($Signature.Status -ne 'Valid') { return "not validly signed ($($Signature.Status))" }
  $thumb = Get-NormalizedThumbprint (Get-EnvValue 'KAI_WINDOWS_SIGNER_THUMBPRINT')
  $subject = Get-EnvValue 'KAI_WINDOWS_SIGNER_SUBJECT'
  if (-not $thumb -and -not $subject) { return 'no expected signer is configured (WINDOWS_SIGNER_THUMBPRINT or WINDOWS_SIGNER_SUBJECT)' }
  $cert = $Signature.SignerCertificate
  if ($thumb -and $cert.Thumbprint.ToUpperInvariant() -ne $thumb) {
    return "signed by certificate $($cert.Thumbprint), not the expected $thumb"
  }
  if ($subject -and $cert.Subject -ne $subject) {
    return "signed by '$($cert.Subject)', not the expected '$subject'"
  }
  return $null
}

function Invoke-KaiSign([string]$Path) {
  $mode = $env:KAI_WINDOWS_SIGNING_MODE
  $signtool = $env:KAI_SIGNTOOL
  if (-not $signtool -or -not $mode) { throw 'windows-sign.ps1 -Sign runs only after -Prepare enabled signing' }
  if ($mode -eq 'pfx') {
    if (-not $env:KAI_SIGN_PFX) { throw 'windows-sign.ps1 -Sign: the certificate was not prepared' }
    $signArgs = @('sign', '/f', $env:KAI_SIGN_PFX, '/p', $env:WINDOWS_CERTIFICATE_PASSWORD, '/fd', 'sha256', '/tr', $PfxTimestamp, '/td', 'sha256', $Path)
  } else {
    if (-not $env:KAI_SIGN_DLIB -or -not $env:KAI_SIGN_METADATA) { throw 'windows-sign.ps1 -Sign: Trusted Signing was not prepared' }
    $signArgs = @('sign', '/v', '/fd', 'SHA256', '/tr', $AzureTimestamp, '/td', 'SHA256', '/dlib', $env:KAI_SIGN_DLIB, '/dmdf', $env:KAI_SIGN_METADATA, $Path)
  }
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    & $signtool @signArgs | Out-Host
    if ($LASTEXITCODE -eq 0) { break }
    if ($attempt -eq 3) { throw "signtool could not sign $Path (exit $LASTEXITCODE)" }
    Write-Host "signing $Path failed (attempt $attempt of 3, often the timestamp server); retrying in 10 s"
    Start-Sleep -Seconds 10
  }
  & $signtool verify /pa /tw $Path | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "the signature on $Path does not verify" }
  $problem = Get-SignerProblem (Get-AuthenticodeSignature -LiteralPath $Path)
  if ($problem) { throw "$Path is $problem" }
  Write-Host "signed and verified: $Path"
}

function Initialize-Pfx {
  $pfx = Join-Path $env:RUNNER_TEMP $PfxName
  try { [IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:WINDOWS_CERTIFICATE)) }
  catch { Stop-Prepare 'WINDOWS_CERTIFICATE is not base64.' }
  # Readable by the runner's user only.
  if ($env:OS -eq 'Windows_NT') { icacls $pfx /inheritance:r /grant:r "$($env:USERNAME):(R,W,D)" | Out-Null }
  else { chmod 600 $pfx }
  try {
    $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($pfx, $env:WINDOWS_CERTIFICATE_PASSWORD)
  } catch {
    Stop-Prepare 'WINDOWS_CERTIFICATE_PASSWORD does not open WINDOWS_CERTIFICATE (or it is not a .pfx).'
  }
  if (-not $cert.HasPrivateKey) { Stop-Prepare 'WINDOWS_CERTIFICATE holds no private key.' }
  $expected = Get-NormalizedThumbprint (Get-EnvValue 'WINDOWS_SIGNER_THUMBPRINT')
  if ($cert.Thumbprint.ToUpperInvariant() -ne $expected) {
    Stop-Prepare "the certificate in WINDOWS_CERTIFICATE has thumbprint $($cert.Thumbprint), not WINDOWS_SIGNER_THUMBPRINT ($expected). Update the variable only if this certificate is the intended new signer."
  }
  Write-Host "certificate: $($cert.Subject) ($($cert.Thumbprint)), valid until $($cert.NotAfter.ToString('yyyy-MM-dd'))"
  Set-ProcessEnv 'KAI_SIGN_PFX' $pfx
  Add-GithubEnv 'KAI_WINDOWS_SIGNER_THUMBPRINT' $cert.Thumbprint
  return (Find-SignTool $null)
}

function Initialize-TrustedSigning {
  $endpoint = Get-EnvValue 'AZURE_SIGNING_ENDPOINT'
  if ($endpoint -notmatch '^https://[a-z0-9-]+\.codesigning\.azure\.net/?$') {
    Stop-Prepare 'AZURE_SIGNING_ENDPOINT must be https://<region>.codesigning.azure.net.'
  }
  $metadata = Join-Path $env:RUNNER_TEMP 'kai-trusted-signing.json'
  # EnvironmentCredential only (the three AZURE_* variables below): no managed identity, Azure CLI
  # login or interactive prompt can be picked up by accident.
  [ordered]@{
    Endpoint               = $endpoint
    CodeSigningAccountName = (Get-EnvValue 'AZURE_SIGNING_ACCOUNT')
    CertificateProfileName = (Get-EnvValue 'AZURE_SIGNING_PROFILE')
    ExcludeCredentials     = @('ManagedIdentityCredential', 'WorkloadIdentityCredential', 'SharedTokenCacheCredential',
      'VisualStudioCredential', 'VisualStudioCodeCredential', 'AzureCliCredential', 'AzurePowerShellCredential',
      'AzureDeveloperCliCredential', 'InteractiveBrowserCredential')
  } | ConvertTo-Json | Out-File -FilePath $metadata -Encoding ascii
  # Read by the dlib (Azure.Identity EnvironmentCredential) inside signtool, a child of this process.
  Set-ProcessEnv 'AZURE_TENANT_ID' (Get-EnvValue 'AZURE_SIGNING_TENANT_ID')
  Set-ProcessEnv 'AZURE_CLIENT_ID' (Get-EnvValue 'AZURE_SIGNING_CLIENT_ID')
  Set-ProcessEnv 'AZURE_CLIENT_SECRET' (Get-EnvValue 'AZURE_SIGNING_CLIENT_SECRET')
  Set-ProcessEnv 'KAI_SIGN_METADATA' $metadata
  Add-GithubEnv 'KAI_WINDOWS_SIGNER_SUBJECT' (Get-EnvValue 'WINDOWS_SIGNER_SUBJECT')

  # KAI_TRUSTED_SIGNING_DLIB: a dlib already installed on this machine (local signing).
  $dlib = Get-EnvValue 'KAI_TRUSTED_SIGNING_DLIB'
  if ($dlib) {
    if (-not (Test-Path -LiteralPath $dlib)) { Stop-Prepare "KAI_TRUSTED_SIGNING_DLIB names no file: $dlib" }
  } else {
    $runtimes = (& dotnet --list-runtimes 2>$null) -join "`n"
    if ($runtimes -notmatch 'Microsoft\.NETCore\.App (1[0-9]|[2-9][0-9])\.') {
      Stop-Prepare 'the Trusted Signing dlib needs the x64 .NET runtime 10 or newer, which this runner does not have.'
    }
    $dir = Join-Path $env:RUNNER_TEMP "artifact-signing-client-$DlibVersion"
    $zip = "$dir.zip"
    $url = "https://api.nuget.org/v3-flatcontainer/$DlibPackage/$DlibVersion/$DlibPackage.$DlibVersion.nupkg"
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
    if ($actual -ne $DlibSha256) { Stop-Prepare "the signing dlib package hashes to $actual, not the pinned $DlibSha256." }
    Expand-Archive -LiteralPath $zip -DestinationPath $dir -Force
    $dlib = Join-Path $dir 'bin\x64\Azure.CodeSigning.Dlib.dll'
    if (-not (Test-Path -LiteralPath $dlib)) { Stop-Prepare "the signing dlib package has no $dlib." }
  }
  Set-ProcessEnv 'KAI_SIGN_DLIB' $dlib
  # The dlib is x64 (the package has no ARM64 build): use the x64 signtool on every runner, which
  # Windows on ARM runs under emulation.
  return (Find-SignTool 'x64')
}

if ($Prepare) {
  $required = Test-SigningRequired
  $mode = Resolve-SigningMode
  if (-not $mode) {
    if ($required -and -not (Test-UnsignedAllowed)) {
      $options = ($Modes.Keys | ForEach-Object { "$_ ($((Get-ModeNames $_) -join ', '))" }) -join ' or '
      Stop-Prepare "signing is required for this build, but no signing mode is configured; set up one of: $options (RELEASE_GUIDE.md, section 1.1)."
    }
    if ($required) {
      Write-Host '::warning::No Windows signing credentials: building UNSIGNED installers for this release (KAI_ALLOW_UNSIGNED_INSTALLERS).'
    } else {
      Write-Host '::warning::No Windows signing credentials and signing is not required: building UNSIGNED installers (development build).'
    }
    Add-GithubEnv 'KAI_WINDOWS_SIGNING' '0'
    exit 0
  }
  $missing = @(Get-ModeNames $mode | Where-Object { -not (Test-EnvSet $_) })
  if ($missing.Count -gt 0) {
    $why = if ($required) { 'signing is required for this build' } else { "the $mode mode is only partly configured" }
    Stop-Prepare "$why, but these are not set: $($missing -join ', ') (RELEASE_GUIDE.md, section 1.1)."
  }
  if (-not $env:RUNNER_TEMP) { Stop-Prepare 'RUNNER_TEMP is not set.' }
  Write-Host "Windows signing mode: $mode"
  $signtool = if ($mode -eq 'pfx') { Initialize-Pfx } else { Initialize-TrustedSigning }
  Write-Host "signtool: $signtool"
  Set-ProcessEnv 'KAI_SIGNTOOL' $signtool
  # One merged config for the bundler: the bundled-Node resources plus the sign command.
  $base = Get-Content -Raw -Path (Join-Path $PSScriptRoot '..\..\src-tauri\tauri.bundled-node.conf.json') | ConvertFrom-Json
  $script = (Resolve-Path (Join-Path $PSScriptRoot 'windows-sign.ps1')).Path
  $base.bundle | Add-Member -NotePropertyName windows -NotePropertyValue ([pscustomobject]@{
      signCommand = "pwsh -NoProfile -NonInteractive -File $script -Sign %1"
    }) -Force
  $config = Join-Path $env:RUNNER_TEMP 'tauri.windows-sign.conf.json'
  $base | ConvertTo-Json -Depth 10 | Out-File -FilePath $config -Encoding utf8
  Set-ProcessEnv 'KAI_TAURI_SIGN_CONFIG' $config
  Add-GithubEnv 'KAI_WINDOWS_SIGNING_MODE' $mode
  Add-GithubEnv 'KAI_WINDOWS_SIGNING' '1'
  Write-Host 'Windows signing enabled: the bundler signs kai.exe, the installers and the uninstaller.'
  exit 0
}

if ($Sign) {
  Invoke-KaiSign $Sign
  exit 0
}

if ($Verify) {
  if ("$env:KAI_WINDOWS_SIGNING" -ne '1') {
    # Only -Prepare's explicit "0" (no credential configured) counts as an allowed unsigned build.
    $allowed = (Test-UnsignedAllowed) -and "$env:KAI_WINDOWS_SIGNING" -eq '0'
    if ((Test-SigningRequired) -and -not $allowed) { Write-Host '::error::Windows signing is required, but this build did not sign.'; exit 1 }
    Write-Host 'Unsigned build: nothing to verify.'
    exit 0
  }
  $files = Get-ChildItem -Path $Verify -Recurse -Include *.exe, *.msi -File
  if (-not $files) { Write-Host "::error::No Windows installers under $Verify."; exit 1 }
  $bad = 0
  foreach ($f in $files) {
    $sig = Get-AuthenticodeSignature -LiteralPath $f.FullName
    $problem = Get-SignerProblem $sig
    Write-Host "$($f.Name): $($sig.Status) $($sig.SignerCertificate.Subject) $($sig.SignerCertificate.Thumbprint)"
    if ($problem) { Write-Host "::error::$($f.Name) is $problem"; $bad++ }
  }
  if ($bad -gt 0) { Write-Host "::error::$bad installer(s) are not validly signed by the expected signer."; exit 1 }
  Write-Host 'Every installer is validly signed by the expected signer.'
  exit 0
}

if ($Cleanup) {
  Remove-KaiCredentials
  Write-Host 'Decoded signing credentials removed.'
  exit 0
}

Write-Host 'usage: windows-sign.ps1 -Prepare | -Sign <path> | -Verify <dir> | -Cleanup'
exit 2
