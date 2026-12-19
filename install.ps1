# Browser Recall one-step installer for Windows (PowerShell 5.1+).
#
#   powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/kdcyberdude/browser-recall/main/install.ps1 | iex"
#
# Installs the Recall Server (records the browser into the Recall DB, serves MCP + the extension) and the Recall Extension into
# %USERPROFILE%\.browser-recall, starts the server at every logon (Task Scheduler, no admin needed; Startup-folder
# fallback), asks for the AI provider API key, then opens the two browser pages that need one click each.
# Re-running it updates an existing install and keeps your recordings and settings.
#
# Options (environment variables): BR_HOME, BR_REPO, BR_REF, BR_SOURCE, BR_PORT, BR_PROVIDER, BR_API_KEY, BR_MODEL,
# BR_BASE_URL, BR_MCP, BR_NO_MCP=1, BR_BROWSER, BR_NO_AUTOSTART=1, BR_NO_BROWSER=1, BR_SERVICE_NAME   (as in install.sh)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Opt($name, $default) { $v = [Environment]::GetEnvironmentVariable($name); if ($v) { $v } else { $default } }
function Step($msg) { Write-Host ""; Write-Host "==> $msg" -ForegroundColor Cyan }
function Warn($msg) { Write-Host "warning: $msg" -ForegroundColor Yellow }

$BrHome  = Opt 'BR_HOME' (Join-Path $env:USERPROFILE '.browser-recall')
$Repo    = Opt 'BR_REPO' 'kdcyberdude/browser-recall'
$Ref     = Opt 'BR_REF' 'main'
$Port    = Opt 'BR_PORT' '8765'
$Service = Opt 'BR_SERVICE_NAME' 'browser-recall'
$TaskName = "Browser Recall Server" + $(if ($Service -ne 'browser-recall') { " ($Service)" } else { "" })
$Log     = Opt 'BROWSER_RECALL_LOG' (Join-Path $env:USERPROFILE '.local\share\browser-recall\server.log')
$Startup = Join-Path ([Environment]::GetFolderPath('Startup')) "$Service.vbs"

# ---------------------------------------------------------------------------------------------- 1. uv (Python)
Step "Checking uv (Python package manager)"
$env:Path = "$env:USERPROFILE\.local\bin;$env:USERPROFILE\.cargo\bin;$env:Path"
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Write-Host "Installing uv..."
    powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex" | Out-Null
    $env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
    if (-not (Get-Command uv -ErrorAction SilentlyContinue)) { throw "uv install failed; see https://docs.astral.sh/uv/getting-started/installation/" }
}
Write-Host (uv --version)

# ---------------------------------------------------------------------------------------------- 2. code
# A task with our name that runs something else is not ours: never stop, replace or remove it.
function Test-OurTask {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $t) { return $null }
    return [bool](($t.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' ').Contains((Join-Path $BrHome 'server\launch.py'))
}
if (-not $env:BR_NO_AUTOSTART -and (Test-OurTask) -eq $false) {
    throw "Task Scheduler already has a task '$TaskName' that was not created by this installer for $BrHome. Remove it, or set BR_SERVICE_NAME=browser-recall-2 (and BR_PORT=8766 if it uses 8765)."
}

function Stop-Server {
    if (Test-OurTask) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
    $pat = [regex]::Escape((Join-Path $BrHome 'server\launch.py'))
    Get-CimInstance Win32_Process -Filter "Name='pythonw.exe' OR Name='python.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -match $pat } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 500
}

Step "Getting Browser Recall into $BrHome"
$Source = Opt 'BR_SOURCE' ''
if (-not $Source -and $PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'server\server.py'))) { $Source = $PSScriptRoot }
$Stage = Join-Path ([IO.Path]::GetTempPath()) ("browser-recall-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Stage | Out-Null
try {
    $Src = Join-Path $Stage 'src'
    if ($Source) {
        Write-Host "from local checkout $Source"
        New-Item -ItemType Directory -Path $Src | Out-Null
        robocopy $Source $Src /E /NFL /NDL /NJH /NJS /NP /XD .git node_modules .venv __pycache__ .pytest_cache | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "copy from $Source failed (robocopy $LASTEXITCODE)" }
    } else {
        Write-Host "downloading github.com/$Repo ($Ref)"
        $zip = Join-Path $Stage 'src.zip'
        Invoke-WebRequest -UseBasicParsing -Uri "https://codeload.github.com/$Repo/zip/$Ref" -OutFile $zip
        Expand-Archive -Path $zip -DestinationPath (Join-Path $Stage 'x')
        Move-Item (Get-ChildItem (Join-Path $Stage 'x') -Directory | Select-Object -First 1).FullName $Src
    }
    if (-not (Test-Path (Join-Path $Src 'server\server.py'))) { throw "download does not contain server\server.py (wrong BR_REPO/BR_REF?)" }

    Stop-Server
    if (Test-Path (Join-Path $BrHome 'server\.venv')) { Move-Item (Join-Path $BrHome 'server\.venv') (Join-Path $Src 'server\.venv') }
    foreach ($keep in @('.env', 'server\.env')) {
        if (Test-Path (Join-Path $BrHome $keep)) { Copy-Item (Join-Path $BrHome $keep) (Join-Path $Src $keep) -Force }
    }
    if (Test-Path $BrHome) { Remove-Item -Recurse -Force $BrHome }
    New-Item -ItemType Directory -Force -Path (Split-Path $BrHome) | Out-Null
    Move-Item $Src $BrHome
} finally {
    Remove-Item -Recurse -Force $Stage -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------------------------- 3. Python deps
Step "Installing server dependencies (Python 3.11+ is downloaded if needed)"
uv sync --project (Join-Path $BrHome 'server') --frozen --no-dev --quiet
if ($LASTEXITCODE -ne 0) { throw "uv sync failed" }
$Py  = Join-Path $BrHome 'server\.venv\Scripts\python.exe'
$Pyw = Join-Path $BrHome 'server\.venv\Scripts\pythonw.exe'
if (-not (Test-Path $Pyw)) { $Pyw = $Py }

# ---------------------------------------------------------------------------------------------- 4. AI provider
Step "AI provider for the Browser Recall agent"
Push-Location (Join-Path $BrHome 'server')
try { & $Py setup_provider.py --if-unset; if ($LASTEXITCODE -ne 0) { Warn "provider setup failed; use the extension's Settings" } }
finally { Pop-Location }

# ---------------------------------------------------------------------------------------------- 5. autostart
# Environment for the server: persisted as user variables only when they differ from the defaults.
# (-X utf8 because Windows Python defaults to the ANSI code page.)
$env:BRIDGE_PORT = $Port
if ($Port -ne '8765') { [Environment]::SetEnvironmentVariable('BRIDGE_PORT', $Port, 'User') }
else { [Environment]::SetEnvironmentVariable('BRIDGE_PORT', $null, 'User') }
New-Item -ItemType Directory -Force -Path (Split-Path $Log) | Out-Null
$Launch = Join-Path $BrHome 'server\launch.py'
$LaunchArgs = "-X utf8 `"$Launch`" --log"
$Autostart = ''

if ($env:BR_NO_AUTOSTART) {
    Step "Starting the server (autostart skipped: BR_NO_AUTOSTART)"
    Start-Process -FilePath $Pyw -ArgumentList $LaunchArgs -WorkingDirectory (Join-Path $BrHome 'server') -WindowStyle Hidden
    $Autostart = 'none (started once)'; $Kind = 'none'
} else {
    Step "Adding a logon task so the server starts when you sign in"
    try {
        $action   = New-ScheduledTaskAction -Execute $Pyw -Argument $LaunchArgs -WorkingDirectory (Join-Path $BrHome 'server')
        $trigger  = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
                        -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
                        -MultipleInstances IgnoreNew
        $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
            -Description "Browser Recall Server (recorder, MCP, extension hub) on 127.0.0.1:$Port" -Force | Out-Null
        Remove-Item $Startup -ErrorAction SilentlyContinue
        Start-ScheduledTask -TaskName $TaskName
        $Autostart = "Task Scheduler task '$TaskName'"; $Kind = 'schtasks'
    } catch {
        Warn "Task Scheduler unavailable ($($_.Exception.Message)); using the Startup folder instead"
        # VBScript runs pythonw with no window: Run """<pythonw>"" -X utf8 ""<launch.py>"" --log", 0, False
        $vbs = 'Set sh = CreateObject("WScript.Shell")' + "`r`n" + ('sh.CurrentDirectory = "{0}"' -f (Join-Path $BrHome 'server')) + "`r`n" +
               ('sh.Run """{0}"" -X utf8 ""{1}"" --log", 0, False' -f $Pyw, $Launch)
        Set-Content -Path $Startup -Value $vbs -Encoding ASCII
        Start-Process -FilePath $Pyw -ArgumentList $LaunchArgs -WorkingDirectory (Join-Path $BrHome 'server') -WindowStyle Hidden
        $Autostart = "Startup folder ($Startup)"; $Kind = 'startup'
    }
}

# ---------------------------------------------------------------------------------------------- 6. CLI
@{ port = $Port; service = $Service; autostart = $Kind; task = $TaskName; log = $Log } | ConvertTo-Json |
    Set-Content -Path (Join-Path $BrHome 'install.json') -Encoding UTF8
$BinDir = Join-Path $env:USERPROFILE '.local\bin'
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$CliName = if ($Service -ne 'browser-recall') { $Service } else { 'browser-recall' }
Set-Content -Path (Join-Path $BinDir "$CliName.cmd") -Encoding ASCII -Value (
    "@echo off`r`n`"$Py`" -X utf8 `"$(Join-Path $BrHome 'server\cli.py')`" %*")
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (($userPath -split ';') -contains $BinDir)) {
    [Environment]::SetEnvironmentVariable('Path', (($userPath.TrimEnd(';') + ';' + $BinDir).TrimStart(';')), 'User')
    Write-Host "added $BinDir to your PATH (open a new terminal to use '$CliName')"
}

# ---------------------------------------------------------------------------------------------- 7. health
Step "Waiting for the server on http://127.0.0.1:$Port"
$ok = $false
for ($i = 0; $i -lt 40; $i++) {
    try { if ((Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2).ok) { $ok = $true; break } } catch {}
    Start-Sleep -Milliseconds 500
}
if ($ok) { Write-Host "server is running" } else { Warn "server did not answer yet; check the log: $Log" }

# ---------------------------------------------------------------------------------------------- 8. MCP for AI agents
if (-not $env:BR_NO_MCP) {
    Step "Registering the MCP server with your AI agents"
    $mcpArgs = @()
    if ($env:BR_MCP) { $mcpArgs = $env:BR_MCP -split ',' }
    & $Py -X utf8 (Join-Path $BrHome 'server\cli.py') mcp install @mcpArgs
    if ($LASTEXITCODE -ne 0) { Warn "some MCP registrations failed; retry with: $CliName mcp install <client>" }
}

# ---------------------------------------------------------------------------------------------- 9. browsers
# Every installed Brave / Chrome / Chromium gets its two setup pages (BR_BROWSER=brave|chrome|chromium to pick one).
$Ext = Join-Path $BrHome 'extension'
$candidates = @(
    @{ Name = 'Brave'; Scheme = 'brave'; Paths = @("$env:ProgramFiles\BraveSoftware\Brave-Browser\Application\brave.exe", "${env:ProgramFiles(x86)}\BraveSoftware\Brave-Browser\Application\brave.exe", "$env:LOCALAPPDATA\BraveSoftware\Brave-Browser\Application\brave.exe") },
    @{ Name = 'Chrome'; Scheme = 'chrome'; Paths = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") },
    @{ Name = 'Chromium'; Scheme = 'chrome'; Paths = @("$env:LOCALAPPDATA\Chromium\Application\chrome.exe", "$env:ProgramFiles\Chromium\Application\chrome.exe") }
)
$Browsers = @()
foreach ($c in $candidates) {
    if ($env:BR_BROWSER -and ($c.Name -ne $env:BR_BROWSER)) { continue }   # -ne is case-insensitive
    $hit = $c.Paths | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
    if ($hit) { $Browsers += @{ Name = $c.Name; Scheme = $c.Scheme; Exe = $hit } }
}
if (-not $env:BR_NO_BROWSER) {
    try { Set-Clipboard -Value $Ext } catch {}
    foreach ($b in $Browsers) {
        Start-Process -FilePath $b.Exe -ArgumentList "$($b.Scheme)://inspect/#remote-debugging"
        Start-Sleep -Seconds 1
        Start-Process -FilePath $b.Exe -ArgumentList "$($b.Scheme)://extensions"
        Start-Sleep -Seconds 1
    }
}
$BrowserNames = if ($Browsers.Count) { ($Browsers | ForEach-Object { $_.Name }) -join ' and ' } else { 'your browser' }

Write-Host ""
Write-Host "Browser Recall is installed." -ForegroundColor Green
Write-Host "  Recall Server: http://127.0.0.1:$Port  (autostart: $Autostart)"
Write-Host "  MCP:           http://127.0.0.1:$Port/mcp  (tools: query, request)"
Write-Host "  Log:           $Log"
Write-Host "  Recall DB:     $env:USERPROFILE\.local\share\browser-recall\capture.db"
Write-Host "  Settings:      $env:USERPROFILE\.config\browser-recall\settings.json"
Write-Host ""
Write-Host "Two one-time clicks in $BrowserNames (browsers do not let scripts do these):" -ForegroundColor Green
foreach ($b in $Browsers) { Write-Host "  $($b.Name):  $($b.Scheme)://inspect/#remote-debugging   and   $($b.Scheme)://extensions" }
if (-not $Browsers.Count) { Write-Host "  (no Brave, Chrome or Chromium found: install one, then use brave:// or chrome:// below)" }
Write-Host "  1. On the inspect page turn on remote debugging, then click Allow when the browser asks to let Browser Recall"
Write-Host "     connect. This is how the server records your browsing (one browser at a time; Brave is tried first)."
Write-Host "  2. On the extensions page turn on Developer mode, click 'Load unpacked' and choose:"
Write-Host "       $Ext"
Write-Host "     (the path is already on your clipboard)"
Write-Host ""
Write-Host "Then press Alt+Shift+K on any page."
Write-Host ""
Write-Host "  $CliName status              check everything          $CliName mcp install codex   add MCP to one agent"
Write-Host "  $CliName provider            change AI provider/key    $CliName logs -f             follow the server log"
Write-Host "Update: run this installer again.   Uninstall: $CliName uninstall"
