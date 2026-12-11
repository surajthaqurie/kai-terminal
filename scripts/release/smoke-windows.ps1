<#
Installer smoke test for one Windows installer (CI2-02), on a fresh GitHub-hosted runner.

  pwsh scripts/release/smoke-windows.ps1 -Format nsis|msi -Installer <file> -Version <x.y.z>
      [-RequireSignature -ExpectedThumbprint <sha1> | -ExpectedSubject <subject>] [-SignatureOnly]

Uses the real release artifact and checks, in order:
  1. the installer's Authenticode signature: with -RequireSignature (the release workflow
     passes it whenever signing is required) it must be Valid AND made by the expected signer,
     the pinned certificate thumbprint (pfx mode) or certificate subject (Azure Trusted
     Signing, whose certificate is renewed daily). Any valid signature from someone else
     fails. -SignatureOnly stops after this check (nothing is installed);
  2. it installs silently (NSIS: per-user /S; MSI: per-machine msiexec /qn);
  3. kai.exe, the bundled Node.js and the bundled CLI are in the install folder, and
     the uninstall entry is registered (kai.exe signature checked with -RequireSignature);
  4. `kai.exe --version` reports exactly the expected version;
  5. the GUI starts, shows its "Kai Terminal" window and keeps running;
  6. it uninstalls silently, the files and the uninstall entry are gone, and no process
     from the install folder is left running.
Prints the failing step and diagnostics (msiexec log, processes) and exits 1 on failure.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('nsis', 'msi')][string]$Format,
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$Version,
  [switch]$RequireSignature,
  [string]$ExpectedThumbprint = '',
  [string]$ExpectedSubject = '',
  [switch]$SignatureOnly,
  [int]$WindowTimeout = 90,
  [int]$StayUp = 10
)
$ErrorActionPreference = 'Stop'
$script:MsiLog = Join-Path ([IO.Path]::GetTempPath()) "kai-smoke-msi-$PID.log"

function Write-Step([string]$Text) { Write-Host ""; Write-Host "==> $Text" }

function Stop-Smoke([string]$Reason) {
  Write-Host ""
  Write-Host "SMOKE TEST FAILED ($Format, $(Split-Path -Leaf $Installer)): $Reason"
  if (Test-Path -LiteralPath $script:MsiLog) {
    Write-Host '--- msiexec log (last 60 lines) ---'
    Get-Content -LiteralPath $script:MsiLog -Tail 60 | ForEach-Object { Write-Host $_ }
  }
  Write-Host '--- kai and WebView2 processes ---'
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(kai|msedgewebview2)$' } |
    Format-Table Id, ProcessName, Path -AutoSize | Out-String | Write-Host
  exit 1
}

function Get-KaiUninstallEntry {
  $roots = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  )
  foreach ($root in $roots) {
    if (-not (Test-Path $root)) { continue }
    foreach ($key in Get-ChildItem $root -ErrorAction SilentlyContinue) {
      $p = Get-ItemProperty $key.PSPath -ErrorAction SilentlyContinue
      if ($p -and $p.DisplayName -eq 'kai') { return $p }
    }
  }
  return $null
}

$ExpectedThumbprint = ($ExpectedThumbprint -replace '[\s:]', '').ToUpperInvariant()
$ExpectedSubject = $ExpectedSubject.Trim()

function Assert-Signed([string]$Path) {
  $sig = Get-AuthenticodeSignature -LiteralPath $Path
  $cert = $sig.SignerCertificate
  Write-Host "$(Split-Path -Leaf $Path): signature $($sig.Status) $($cert.Subject) $($cert.Thumbprint)"
  if (-not $RequireSignature) { return }
  $name = Split-Path -Leaf $Path
  if ($sig.Status -ne 'Valid') {
    Stop-Smoke "$name is not validly signed ($($sig.Status)): signing is required for this build"
  }
  if (-not $ExpectedThumbprint -and -not $ExpectedSubject) {
    Stop-Smoke 'signing is required, but no expected signer was given (-ExpectedThumbprint or -ExpectedSubject; repository variable WINDOWS_SIGNER_THUMBPRINT or WINDOWS_SIGNER_SUBJECT)'
  }
  if ($ExpectedThumbprint -and $cert.Thumbprint.ToUpperInvariant() -ne $ExpectedThumbprint) {
    Stop-Smoke "$name is signed by certificate $($cert.Thumbprint), not the expected $ExpectedThumbprint"
  }
  if ($ExpectedSubject -and $cert.Subject -ne $ExpectedSubject) {
    Stop-Smoke "$name is signed by '$($cert.Subject)', not the expected '$ExpectedSubject'"
  }
}

function Get-InstallProcesses([string]$Dir) {
  Get-Process -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and $_.Path.StartsWith($Dir, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
  }
}

if (-not (Test-Path -LiteralPath $Installer)) { Stop-Smoke "installer not found: $Installer" }
$Installer = (Resolve-Path -LiteralPath $Installer).Path

Write-Step 'Signature of the installer'
Assert-Signed $Installer
if ($SignatureOnly) {
  Write-Host "SIGNATURE CHECK PASSED: $(Split-Path -Leaf $Installer) (nothing installed: -SignatureOnly)"
  exit 0
}

Write-Step 'Clean machine'
if (Get-KaiUninstallEntry) { Stop-Smoke 'Kai is already installed on this runner; the test needs a clean machine' }

Write-Step "Install ($Format, silent)"
if ($Format -eq 'nsis') {
  $p = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru
} else {
  $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', "`"$Installer`"", '/qn', '/norestart', '/l*v', "`"$script:MsiLog`"") -Wait -PassThru
}
Write-Host "installer exit code $($p.ExitCode)"
if ($p.ExitCode -ne 0) { Stop-Smoke "the installer failed with exit code $($p.ExitCode)" }
$entry = $null
for ($i = 0; $i -lt 60 -and -not $entry; $i++) { $entry = Get-KaiUninstallEntry; if (-not $entry) { Start-Sleep -Milliseconds 500 } }
if (-not $entry) { Stop-Smoke 'no uninstall entry named kai was registered' }
Write-Host "registered: $($entry.DisplayName) $($entry.DisplayVersion) ($($entry.PSChildName))"
if ($entry.DisplayVersion -ne $Version) { Stop-Smoke "uninstall entry has version '$($entry.DisplayVersion)', expected '$Version'" }

Write-Step 'Installed files'
$dir = if ($Format -eq 'nsis') { Join-Path $env:LOCALAPPDATA 'kai' } else { Join-Path $env:ProgramFiles 'kai' }
if ($entry.InstallLocation) { $dir = $entry.InstallLocation.Trim('"').TrimEnd('\') }
$exe = Join-Path $dir 'kai.exe'
$node = Join-Path $dir 'resources\node\node.exe'
$cli = Get-ChildItem -LiteralPath $dir -Recurse -Filter 'index.js' -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match '\\dist\\cli\\index\.js$' } | Select-Object -First 1
Write-Host "install folder: $dir"
foreach ($f in @($exe, $node)) { if (-not (Test-Path -LiteralPath $f)) { Stop-Smoke "missing after install: $f" } }
if (-not $cli) { Stop-Smoke 'the bundled kai CLI (dist\cli\index.js) is missing' }
$nodeVersion = & $node --version
if ($LASTEXITCODE -ne 0) { Stop-Smoke 'the bundled Node.js does not run' }
Write-Host "bundled Node.js $nodeVersion"
Assert-Signed $exe

Write-Step 'kai.exe --version'
# kai.exe is a GUI-subsystem program: run it with its output redirected to a file.
$out = Join-Path ([IO.Path]::GetTempPath()) "kai-smoke-version-$PID.txt"
$v = Start-Process -FilePath $exe -ArgumentList '--version' -RedirectStandardOutput $out -Wait -PassThru -NoNewWindow
$text = (Get-Content -LiteralPath $out -Raw)
Write-Host $text
if ($text -notmatch "(?m)^kai-desktop $([regex]::Escape($Version))\r?$") { Stop-Smoke "expected 'kai-desktop $Version' (exit code $($v.ExitCode))" }

Write-Step 'Launch the GUI'
$app = Start-Process -FilePath $exe -WorkingDirectory $dir -PassThru
$deadline = (Get-Date).AddSeconds($WindowTimeout)
$title = ''
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
  $app.Refresh()
  if ($app.HasExited) { Stop-Smoke "the app exited during start-up (exit code $($app.ExitCode))" }
  if ($app.MainWindowHandle -ne 0 -and $app.MainWindowTitle) { $title = $app.MainWindowTitle; break }
}
if ($title -ne 'Kai Terminal') { Stop-Smoke "no 'Kai Terminal' window within $WindowTimeout s (main window title: '$title')" }
Write-Host "window shown: '$title' (pid $($app.Id))"
Start-Sleep -Seconds $StayUp
$app.Refresh()
if ($app.HasExited) { Stop-Smoke "the app exited within $StayUp s of showing its window (exit code $($app.ExitCode))" }
Write-Host "still running after $StayUp s"

Write-Step 'Close the app'
$null = $app.CloseMainWindow()
if (-not $app.WaitForExit(10000)) { Stop-Process -Id $app.Id -Force -ErrorAction SilentlyContinue; $null = $app.WaitForExit(10000) }
for ($i = 0; $i -lt 30 -and (Get-InstallProcesses $dir); $i++) { Start-Sleep -Milliseconds 500 }
Get-InstallProcesses $dir | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }

Write-Step "Uninstall ($Format, silent)"
if ($Format -eq 'nsis') {
  $uninstaller = Join-Path $dir 'uninstall.exe'
  if (-not (Test-Path -LiteralPath $uninstaller)) { Stop-Smoke "no uninstaller at $uninstaller" }
  $u = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru
} else {
  $u = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/x', "`"$Installer`"", '/qn', '/norestart', '/l*v', "`"$script:MsiLog`"") -Wait -PassThru
}
Write-Host "uninstaller exit code $($u.ExitCode)"
if ($u.ExitCode -ne 0) { Stop-Smoke "the uninstaller failed with exit code $($u.ExitCode)" }
# The NSIS uninstaller re-runs itself from a temporary copy: wait for the files to go.
for ($i = 0; $i -lt 120 -and (Test-Path -LiteralPath $exe); $i++) { Start-Sleep -Milliseconds 500 }
if (Test-Path -LiteralPath $exe) { Stop-Smoke "kai.exe is still there after uninstalling: $exe" }
if (Test-Path -LiteralPath $node) { Stop-Smoke "the bundled Node.js is still there after uninstalling: $node" }
if (Get-KaiUninstallEntry) { Stop-Smoke 'the uninstall entry is still registered' }
$left = Get-InstallProcesses $dir
if ($left) { Stop-Smoke "processes from the install folder are still running: $(($left | ForEach-Object { $_.Id }) -join ', ')" }

Write-Host ""
Write-Host "SMOKE TEST PASSED: $(Split-Path -Leaf $Installer) ($Format) installs, runs, shows its window and uninstalls cleanly."
