# Remove Browser Recall (Windows): logon task / Startup entry, server, installed files.
#   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.browser-recall\uninstall.ps1"          keep data
#   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.browser-recall\uninstall.ps1" -Purge   delete data too
# Remove the extension yourself on chrome://extensions (or brave://extensions).
param([switch]$Purge, [switch]$Delay)
$ErrorActionPreference = 'Continue'
if ($Delay) { Start-Sleep -Seconds 2 }   # started by `browser-recall uninstall`: let its python.exe exit first

$BrHome  = if ($env:BR_HOME) { $env:BR_HOME } else { Join-Path $env:USERPROFILE '.browser-recall' }
$Service = if ($env:BR_SERVICE_NAME) { $env:BR_SERVICE_NAME } else { 'browser-recall' }
$TaskName = "Browser Recall Server" + $(if ($Service -ne 'browser-recall') { " ($Service)" } else { "" })

$Py = Join-Path $BrHome 'server\.venv\Scripts\python.exe'
if ((Test-Path $Py) -and (Test-Path (Join-Path $BrHome 'server\cli.py'))) {
    Write-Host "Removing the MCP server from AI agents:"
    & $Py -X utf8 (Join-Path $BrHome 'server\cli.py') mcp uninstall
    Start-Sleep -Milliseconds 300
}
$CliName = if ($Service -ne 'browser-recall') { $Service } else { 'browser-recall' }
Remove-Item (Join-Path $env:USERPROFILE ".local\bin\$CliName.cmd") -ErrorAction SilentlyContinue

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task -and (($task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' ').Contains((Join-Path $BrHome 'server\launch.py'))) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
}
Remove-Item (Join-Path ([Environment]::GetFolderPath('Startup')) "$Service.vbs") -ErrorAction SilentlyContinue
$pat = [regex]::Escape((Join-Path $BrHome 'server\launch.py'))
Get-CimInstance Win32_Process -Filter "Name='pythonw.exe' OR Name='python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match $pat } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
[Environment]::SetEnvironmentVariable('BRIDGE_PORT', $null, 'User')
Start-Sleep -Milliseconds 500

# This script lives inside $BrHome; PowerShell has already read it, so deleting the folder is safe.
Set-Location $env:USERPROFILE
Remove-Item -Recurse -Force $BrHome -ErrorAction SilentlyContinue
Write-Host "Removed the server, its logon task and $BrHome."
if ($Purge) {
    foreach ($d in @('.local\share\browser-recall', '.config\browser-recall', '.cache\browser-recall')) {
        Remove-Item -Recurse -Force (Join-Path $env:USERPROFILE $d) -ErrorAction SilentlyContinue
    }
    Write-Host "Deleted recordings, settings and cache."
} else {
    Write-Host "Kept recordings and settings under $env:USERPROFILE\.local\share and \.config\browser-recall; use -Purge to delete."
}
Write-Host "Remove the extension on chrome://extensions (or brave://extensions)."
