<#
.SYNOPSIS
    Strata CLI brain — a self-checking, self-healing launcher for the
    qwen4-35b-a3b-ud-q4_k_m server, driven by the thin Desktop\strata-cli.bat.

.DESCRIPTION
    Run via Desktop\strata-cli.bat (everyday) or directly. On every run it:
      1. checks that Strata is installed;
      2. makes sure the base config matches the KNOB ($ModelName, below) and is
         current — re-derives it from your newest Strata instance when it is
         missing, belongs to a different model, or a newer instance exists;
      3. rebuilds the pinned config from the base — the "self-heal": points the
         vision engine at the CURRENT Strata version, re-asserts the GPU-vision
         + min-tokens + conversation-cache slots/mib + concurrent-requests tweaks, and sets the fixed api_key;
      4. makes sure the launcher bat exists (regenerates it when missing);
      5. TOGGLE ($PointPiAtCustom, on by default): makes sure pi's models.json
         points at http://127.0.0.1:18500/v1 with the fixed key (rewrites it
         only when it differs), or leaves pi untouched when off;
      6. refuses to start while port 18500 is already in use, and (when
         listening beyond localhost) makes sure a Windows firewall rule allows
         inbound TCP on the port - creates one when elevated, otherwise prints
         the exact command to run once as admin;
      7. starts the server in the foreground (keep the window open).

    The base + pinned configs live in %USERPROFILE%\.strata\cli — outside the
    desktop app's churny native-instances folder — so app restarts and updates
    can never undo them. Every path is resolved from the environment, so this
    works on any machine / username. Copy THIS file to a new computer, run it
    once, and it regenerates everything else (including the launcher bat).

.NOTES
    The vision image-cache cap is a Strata SOURCE tweak not covered here;
    re-apply it with the strata-config skill after a Strata update.
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File strata-cli.ps1
#>

$ErrorActionPreference = "Stop"

# ------------------------------------------------------------------ constants
# >>> Toggle: re-point pi's models.json at this CLI server ($true = everyday
# >>> behavior), or run standalone and leave pi's models.json untouched ($false).
$PointPiAtCustom = $true
# >>> THE KNOB: which installed model this server serves. Change it to another
# >>> model's exact model_name; the script re-derives the base config by itself.
$ModelName = "qwen4-35b-a3b-ud-q4_k_m"
$FixedKey  = "strata123"
$MinArg    = "--conversation-cache-min-tokens"
$MinVal    = "1024"
$SlotsArg  = "--conversation-cache-slots"
$SlotsVal  = "16"         # parked conversations held at once (engine default 4)
$CacheArg  = "--conversation-cache-mib"
$CacheVal  = "32768"      # RAM budget for parked K/V, MiB (32 GB; auto-sizing caps at 8192)
$Parallel  = 1          # concurrent requests: N decode together in the engine's batch slots (1 = one at a time)
$Port      = 18500
$ListenHost = "0.0.0.0" # bind address. 0.0.0.0 = all interfaces, so VMs / other
                        # machines on the LAN can reach the API (VM-side pi uses
                        # http://<this machine's LAN IP>:18500/v1). Set to
                        # "127.0.0.1" for local-only (old behavior).

# ------------------------------------------------------------------ paths (env-relative => portable)
$Control     = Join-Path $env:LOCALAPPDATA "Programs\Strata\control"
$Py          = Join-Path $Control "python\python.exe"
$VersionFile = Join-Path $Control "VERSION"
$EngineDir   = Join-Path $env:LOCALAPPDATA "Strata\components\shapes\q4_lite\engine"
$CliDir      = Join-Path $env:USERPROFILE ".strata\cli"
$InstDir     = Join-Path $env:USERPROFILE ".strata\data\native-instances"
$Desktop     = [Environment]::GetFolderPath("Desktop")
$BasePath    = Join-Path $CliDir "q4_k_m-base.json"
$PinnedPath  = Join-Path $CliDir "q4_k_m-pinned.json"
$BatPath     = Join-Path $Desktop "strata-cli.bat"
$ModelsJson  = Join-Path $env:USERPROFILE ".pi\agent\models.json"
$Utf8NoBom   = New-Object System.Text.UTF8Encoding($false)

function Fail([string]$Message) {
    Write-Host ""
    Write-Host "ERROR: $Message" -ForegroundColor Red
    exit 1
}

# Returns the newest instance config for $Model (by LastWriteTime), or $null.
function Get-LatestInstanceFor {
    param([string]$Model, [string]$Dir)
    if (-not (Test-Path $Dir)) { return $null }
    $cands = @()
    Get-ChildItem -Path $Dir -Filter *.json -File | ForEach-Object {
        try {
            $j = Get-Content $_.FullName -Raw | ConvertFrom-Json
            if ($j.model_name -eq $Model) {
                $cands += [PSCustomObject]@{ Path = $_.FullName; Name = $_.Name; Time = $_.LastWriteTime }
            }
        } catch { }
    }
    if ($cands.Count -eq 0) { return $null }
    return ($cands | Sort-Object Time -Descending | Select-Object -First 1)
}

Write-Host ""
Write-Host "=== Strata CLI (self-healing) ===" -ForegroundColor Cyan

# ------------------------------------------------------------------ 1. Strata installed?
if (-not (Test-Path $Py)) {
    Fail "Strata not found at: $Control`nInstall Strata first, then re-run."
}
Write-Host "[1/7] Strata found." -ForegroundColor Green

# ------------------------------------------------------------------ 2. ensure base config (the KNOB reacts here)
# Re-derive the base when: it's missing, it belongs to a different model than
# the knob, or a newer instance for the knob's model exists than the base.
$latest = Get-LatestInstanceFor $ModelName $InstDir

$baseNeedsDerive = $false
$deriveReason = ""
if (-not (Test-Path $BasePath)) {
    $baseNeedsDerive = $true
    $deriveReason = "base missing"
} else {
    $baseModel = $null
    try { $baseModel = (Get-Content $BasePath -Raw | ConvertFrom-Json).model_name } catch { }
    if ($baseModel -ne $ModelName) {
        $baseNeedsDerive = $true
        $deriveReason = "model switch (base was '$baseModel', knob is '$ModelName')"
    }
    elseif ($null -ne $latest -and $latest.Time -gt (Get-Item $BasePath).LastWriteTime) {
        $baseNeedsDerive = $true
        $deriveReason = "newer instance '$($latest.Name)' than base"
    }
}

if ($baseNeedsDerive) {
    if ($null -eq $latest) {
        Fail "no instance config for '$ModelName' found in $InstDir - install/set up that model in Strata first."
    }
    Write-Host "[2/7] Re-deriving base ($deriveReason)..." -ForegroundColor Yellow
    New-Item -ItemType Directory -Force -Path $CliDir | Out-Null
    Copy-Item $latest.Path $BasePath -Force
    Write-Host "      Base <- $($latest.Name) (model '$ModelName')" -ForegroundColor Green
} else {
    Write-Host "[2/7] Base present + current (model '$ModelName')." -ForegroundColor Green
}

# ------------------------------------------------------------------ 3. self-heal build (base -> pinned)
$cfg = Get-Content $BasePath -Raw | ConvertFrom-Json

# current Strata version (drives the vision-engine self-heal)
$version = $null
if (Test-Path $VersionFile) { $version = (Get-Content $VersionFile -Raw).Trim() }

# candidate vision engine paths: VERSION-matched dir first, then newest installed
$visionExe = $null
$cands = @()
if ($version) {
    $cands += (Join-Path $EngineDir "$version-windows-x86_64-cuda-cuda13\strata-vision.exe")
}
if (Test-Path $EngineDir) {
    $dirs = Get-ChildItem -Path $EngineDir -Directory | Where-Object {
        $_.Name -match '^\d+\.\d+\.\d+-' -and (Test-Path (Join-Path $_.FullName "strata-vision.exe"))
    }
    foreach ($d in ($dirs | Sort-Object { [Version]($_.Name.Split("-")[0]) } -Descending)) {
        $p = Join-Path $d.FullName "strata-vision.exe"
        if ($cands -notcontains $p) { $cands += $p }
    }
}
foreach ($c in $cands) { if (Test-Path $c) { $visionExe = $c; break } }
if (-not $visionExe) { Fail "no strata-vision.exe found under $EngineDir" }

# re-assert the tweaks + fixed key.
# NB: plain assignment ($cfg.foo = ...) CANNOT create a property that is absent
# from the parsed JSON ("property cannot be found on this object"), so every
# field is set via Add-Member -Force instead.
if ($null -eq $cfg.PSObject.Properties["vision"]) {
    $cfg | Add-Member -NotePropertyName vision -NotePropertyValue ([PSCustomObject]@{}) -Force
}
$cfg.vision | Add-Member -NotePropertyName exe -NotePropertyValue $visionExe -Force
$cfg.vision | Add-Member -NotePropertyName gpu -NotePropertyValue $true -Force
$cfg | Add-Member -NotePropertyName ui_vision_device  -NotePropertyValue "gpu"  -Force
$cfg | Add-Member -NotePropertyName ui_vision_enabled -NotePropertyValue $true  -Force

$ua = @()
if ($cfg.PSObject.Properties["user_args"] -and $cfg.user_args) { $ua = @($cfg.user_args) }
$cleaned = New-Object System.Collections.ArrayList
$managed = @($MinArg, $SlotsArg, $CacheArg)
$skip = $false
foreach ($x in $ua) {
    if ($skip) { $skip = $false; continue }
    if ($managed -contains [string]$x) { $skip = $true; continue }
    [void]$cleaned.Add($x)
}
[void]$cleaned.Add($MinArg)
[void]$cleaned.Add($MinVal)
[void]$cleaned.Add($SlotsArg)
[void]$cleaned.Add($SlotsVal)
[void]$cleaned.Add($CacheArg)
[void]$cleaned.Add($CacheVal)
$cfg | Add-Member -NotePropertyName user_args -NotePropertyValue $cleaned.ToArray() -Force

$cfg | Add-Member -NotePropertyName api_key  -NotePropertyValue $FixedKey  -Force
$cfg | Add-Member -NotePropertyName parallel -NotePropertyValue $Parallel  -Force

$json = $cfg | ConvertTo-Json -Depth 30
$null = $json | ConvertFrom-Json                       # validate before writing
[System.IO.File]::WriteAllText($PinnedPath, $json, $Utf8NoBom)
$verDir = Split-Path (Split-Path $visionExe -Parent) -Leaf
Write-Host "[3/7] Pinned rebuilt - vision engine $verDir | gpu-vision on | min-tokens $MinVal | slots $SlotsVal | cache ${CacheVal}MiB | parallel $Parallel | fixed key." -ForegroundColor Green

# ------------------------------------------------------------------ 4. ensure launcher bat
if (-not (Test-Path $BatPath)) {
    $bat = @'
@echo off
title Strata CLI server (qwen4-35b-a3b-ud-q4_k_m)
rem =====================================================================
rem  Thin wrapper - the real work is in strata-cli.ps1 (next to this file).
rem  It self-heals the config, then runs the server in the foreground.
rem  Keep this window open while you use Strata; closing it stops the server.
rem =====================================================================
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0strata-cli.ps1"
echo.
pause
'@
    $bat = $bat -replace "`r`n", "`n"
    $bat = $bat -replace "`n", "`r`n"
    [System.IO.File]::WriteAllText($BatPath, $bat, $Utf8NoBom)
    Write-Host "[4/7] Launcher bat regenerated: $BatPath" -ForegroundColor Green
} else {
    Write-Host "[4/7] Launcher bat present." -ForegroundColor Green
}

# ------------------------------------------------------------------ 5. ensure pi points at the CLI server (TOGGLE)
if ($PointPiAtCustom) {
    if (Test-Path $ModelsJson) {
        try {
            $m = Get-Content $ModelsJson -Raw | ConvertFrom-Json
            $wantUrl = "http://127.0.0.1:$Port/v1"
            if ($m.providers.strata.baseUrl -ne $wantUrl -or $m.providers.strata.apiKey -ne $FixedKey) {
                Copy-Item $ModelsJson "$ModelsJson.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')" -Force
                $m.providers.strata.baseUrl = $wantUrl
                $m.providers.strata.apiKey  = $FixedKey
                $mj = $m | ConvertTo-Json -Depth 30
                $null = $mj | ConvertFrom-Json
                [System.IO.File]::WriteAllText($ModelsJson, $mj, $Utf8NoBom)
                Write-Host "[5/7] pi models.json -> $wantUrl + fixed key." -ForegroundColor Green
            } else {
                Write-Host "[5/7] pi models.json already points at the CLI server." -ForegroundColor Green
            }
        } catch {
            Write-Host "[5/7] WARNING: could not check/patch pi models.json: $_" -ForegroundColor Yellow
            Write-Host "      Set it manually: baseUrl=$wantUrl  apiKey=$FixedKey" -ForegroundColor Yellow
        }
    } else {
        Write-Host "[5/7] pi not found - skipped. If you install pi later: baseUrl=http://127.0.0.1:$Port/v1  apiKey=$FixedKey" -ForegroundColor Yellow
    }
} else {
    Write-Host "[5/7] pi left untouched (toggle OFF - standalone). Set `$PointPiAtCustom = `$true to re-point pi." -ForegroundColor Yellow
}

# ------------------------------------------------------------------ 6. port free?
$conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($conn) {
    Write-Host ""
    Write-Host "WARNING: port $Port is already in use." -ForegroundColor Yellow
    Write-Host "A Strata server (a previous CLI instance, or the desktop app) is" -ForegroundColor Yellow
    Write-Host "already running. Close it first, then run this again." -ForegroundColor Yellow
    exit 1
}

# LAN firewall: without an inbound allow rule, other machines (e.g. the Mint2
# VM) cannot reach the server even though it is bound to 0.0.0.0.
if ($ListenHost -ne "127.0.0.1") {
    $ruleName = "Strata CLI server (TCP $Port)"
    # Check via netsh's exit code: Get-NetFirewallRule needs elevation just to
    # READ rules, so it false-negatives when the bat runs as a normal user.
    netsh advfirewall firewall show rule name=$ruleName > $null 2>&1
    $ruleExists = ($LASTEXITCODE -eq 0)
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if ($ruleExists) {
        Write-Host "      Firewall rule present: $ruleName" -ForegroundColor Green
    } elseif ($isAdmin) {
        netsh advfirewall firewall add rule name=$ruleName dir=in action=allow protocol=TCP localport=$Port > $null 2>&1
        Write-Host "      Firewall rule created: $ruleName" -ForegroundColor Green
    } else {
        Write-Host "      WARNING: not running as admin - inbound TCP $Port may be" -ForegroundColor Yellow
        Write-Host "      blocked. Run this once in an elevated PowerShell:" -ForegroundColor Yellow
        Write-Host "        netsh advfirewall firewall add rule name=""$ruleName"" dir=in action=allow protocol=TCP localport=$Port" -ForegroundColor Yellow
    }
}

# ------------------------------------------------------------------ 7. serve (foreground)
$env:PYTHONUTF8 = "1"
$env:PYTHONNOUSERSITE = "1"
Remove-Item Env:PYTHONHOME -ErrorAction SilentlyContinue
Remove-Item Env:PYTHONPATH -ErrorAction SilentlyContinue
$env:STRATA_API_KEY = $FixedKey

Set-Location $Control
Write-Host ""
Write-Host "Starting Strata server in the foreground - keep this window open."
Write-Host "API (local): http://127.0.0.1:$Port/v1"
if ($ListenHost -ne "127.0.0.1") {
    # best-effort LAN IP for the display line (default-route interface)
    $lanIp = $null
    try {
        $defRoute = Get-NetRoute -DestinationPrefix "0.0.0.0/0" -ErrorAction SilentlyContinue |
            Sort-Object RouteMetric | Select-Object -First 1
        if ($defRoute) {
            $lanIp = (Get-NetIPAddress -InterfaceIndex $defRoute.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).IPAddress
        }
    } catch { }
    if ($lanIp) { Write-Host "API (LAN, for VMs): http://${lanIp}:$Port/v1" }
    else        { Write-Host "API (LAN, for VMs): http://<this machine's LAN IP>:$Port/v1" }
}
Write-Host ""
& $Py strata.py serve --profile $PinnedPath --host $ListenHost --port $Port
Write-Host ""
Write-Host "Server stopped."