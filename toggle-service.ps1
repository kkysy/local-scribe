$ErrorActionPreference = "SilentlyContinue"

$port = 3000
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = "http://127.0.0.1:$port"

function Read-Exit {
  if ($env:TRANSCRIBE_NO_PAUSE -eq "1") {
    return
  }
  Write-Host ""
  Write-Host "Press any key to close this window..."
  $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
}

$listeners = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue

if ($listeners) {
  $processIds = $listeners | Select-Object -ExpandProperty OwningProcess -Unique
  foreach ($processId in $processIds) {
    try {
      Stop-Process -Id $processId -Force -ErrorAction Stop
      Write-Host "Stopped service process PID: $processId"
    } catch {
      Write-Host "Failed to stop PID $processId`: $($_.Exception.Message)"
    }
  }
  Read-Exit
  exit
}

$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  Write-Host "node.exe was not found. Please install Node.js or add node to PATH."
  Read-Exit
  exit 1
}

Write-Host "Starting LocalScribe service..."
Start-Process -FilePath $nodeCommand.Source -ArgumentList "server.mjs" -WorkingDirectory $root -WindowStyle Hidden

Start-Sleep -Seconds 2

try {
  $response = Invoke-WebRequest -Uri $url -TimeoutSec 5 -UseBasicParsing
  if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 500) {
    Write-Host "Service started: $url"
    Start-Process $url
    exit
  }
} catch {
  Write-Host "Service start was attempted, but the URL is not reachable yet: $url"
  Write-Host $_.Exception.Message
}

Read-Exit
