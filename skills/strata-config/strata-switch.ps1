<#
.SYNOPSIS
    Toggle between the official Strata and the custom build (E:\StrataCustom),
    both of which serve the pi model API on port 18500.
.DESCRIPTION
    Detects which Strata is currently serving 18500, stops it, and launches the
    other via its strata-cli.ps1 launcher. Waits for the new instance to become
    healthy. Dev-loop safety net: if the CUSTOM build fails to come up within the
    timeout, it falls back to the OFFICIAL (known-good) build, so a broken engine
    edit never leaves you without a working server. pi's models.json already
    points at 18500, so nothing needs re-pointing.

    WARNING: this stops the Strata serving any live pi session on 18500. A
    connected session (including an agent) is interrupted for the switch duration.
.PARAMETER ToCustom
    Force the target to the custom build.
.PARAMETER ToOfficial
    Force the target to the official build.
.PARAMETER DryRun
    Report what would happen without stopping or launching anything.
.PARAMETER TimeoutSec
    Seconds to wait for the new instance to become healthy (default 180).
#>
param(
    [switch]$ToCustom,
    [switch]$ToOfficial,
    [switch]$DryRun,
    [int]$TimeoutSec = 180
)

$ErrorActionPreference = "Stop"
$Port             = 18500
$ApiKey           = "strata123"   # fixed key both launchers use; required for a true health signal
$OfficialLauncher = "$env:USERPROFILE\Desktop\strata-cli.ps1"   # live official CLI launcher
$CustomLauncher   = "E:\StrataCustom\strata-cli.ps1"             # dev-build launcher (edit if your custom Strata lives elsewhere)

function Get-PortOwnerProcess {
    $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $c) { return $null }
    return Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue
}

function Get-EngineChild {
    param($ParentProc)
    if (-not $ParentProc) { return $null }
    return Get-CimInstance Win32_Process -Filter "Name='strata.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ParentProcessId -eq $ParentProc.ProcessId } | Select-Object -First 1
}

function Test-PortUp {
    return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

function Stop-StrataOnPort {
    $py = Get-PortOwnerProcess
    if (-not $py) { Write-Host "  (nothing is listening on $Port)"; return }
    $eng = Get-EngineChild -ParentProc $py
    if ($eng) {
        Write-Host "  stopping engine  PID $($eng.ProcessId)"
        Stop-Process -Id $eng.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Write-Host "  stopping control PID $($py.ProcessId)"
    Stop-Process -Id $py.ProcessId -Force -ErrorAction SilentlyContinue
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-PortUp)) { break }
        Start-Sleep -Milliseconds 500
    }
}

function Start-Launcher {
    param([string]$Launcher)
    Write-Host "  launching: $Launcher"
    Start-Process powershell -ArgumentList @("-NoProfile","-ExecutionPolicy","Bypass","-File","`"$Launcher`"") -WindowStyle Minimized
}

function Test-StrataHealthy {
    if (-not (Test-PortUp)) { return $false }
    try {
        # Authenticated probe: a healthy server returns 200. Without the key a
        # live server answers 401, and a dead engine can still 401/500 — so the
        # key + 200 requirement is what proves the engine is actually serving.
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/v1/models" -Headers @{ Authorization = "Bearer $ApiKey" } -UseBasicParsing -TimeoutSec 5
        return ($r.StatusCode -eq 200)
    } catch {
        # 4xx/5xx or connection error = not (yet) serving; Wait-Healthy keeps polling.
        return $false
    }
}

function Wait-Healthy {
    param([int]$Seconds)
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 3
        if (Test-StrataHealthy) { return $true }
    }
    return $false
}

# ---- detect ----
$py         = Get-PortOwnerProcess
$eng        = Get-EngineChild -ParentProc $py
$enginePath = if ($eng) { $eng.ExecutablePath } else { $null }

if     ($enginePath -and $enginePath -like "*StrataCustom*") { $current = "custom" }
elseif ($enginePath)                                          { $current = "official" }
elseif ($py)                                                  { $current = "unknown" }
else                                                          { $current = "none" }

Write-Host "Strata on ${Port}: $current"
if ($enginePath) { Write-Host "  engine: $enginePath" }

# ---- target ----
if ($ToCustom)       { $target = "custom" }
elseif ($ToOfficial) { $target = "official" }
elseif ($current -eq "custom") { $target = "official" }
else                      { $target = "custom" }

$newLauncher = if ($target -eq "custom") { $CustomLauncher } else { $OfficialLauncher }

Write-Host "Target: $target"

if ($DryRun) {
    Write-Host ""
    Write-Host "[dry-run] plan: stop '$current' -> launch '$target' -> wait up to ${TimeoutSec}s."
    if ($target -eq "custom") {
        Write-Host "[dry-run] safety net: if the custom build fails to start, fall back to the OFFICIAL build."
    }
    Write-Host "[dry-run] launcher: $newLauncher"
    exit 0
}

# ---- switch ----
Write-Host "[1/3] stopping '$current'..."
Stop-StrataOnPort

Write-Host "[2/3] launching '$target'..."
Start-Launcher $newLauncher

Write-Host "[3/3] waiting for '$target' to come up (up to ${TimeoutSec}s)..."
if (Wait-Healthy -Seconds $TimeoutSec) {
    Write-Host "SUCCESS: '$target' is serving $Port." -ForegroundColor Green
    exit 0
}

Write-Host "FAILED: '$target' did not come up in ${TimeoutSec}s." -ForegroundColor Yellow

if ($target -eq "custom") {
    # Dev-loop safety net: a custom build that won't start must land on the
    # official (known-good) build, never on another custom build (in an
    # iterate-rebuild loop that would just be the same broken engine again).
    Write-Host "Falling back to the OFFICIAL build..." -ForegroundColor Yellow
    Stop-StrataOnPort
    Start-Launcher $OfficialLauncher
    if (Wait-Healthy -Seconds $TimeoutSec) {
        Write-Host "FALLBACK OK: official restored on $Port." -ForegroundColor Green
        exit 0
    } else {
        Write-Host "FALLBACK FAILED: official also did not come up. Manual intervention needed." -ForegroundColor Red
        exit 1
    }
} else {
    # Target was official and it failed to start. Official is the known-good
    # baseline, so there is no safer build to fall back to.
    Write-Host "The official build itself failed to start. Manual intervention needed." -ForegroundColor Red
    exit 1
}