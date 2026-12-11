# run-uni-brief.ps1
# Runs uni-brief.mjs and appends both the brief and any errors to work\uni-brief.log.
# Called by the "Prime Uni Morning Check" scheduled task (daily 07:30).
#
# - Streams output line-by-line so a stuck run is visible in the log.
# - Starts the debug Chrome if the CDP port is down (e.g. after a reboot),
#   then waits for it before running the brief.

$ErrorActionPreference = "Continue"

$ws     = Join-Path $env:USERPROFILE ".openclaw\workspace"
$script = Join-Path $ws "uni-brief.mjs"
$log    = Join-Path $ws "work\uni-brief.log"
$node   = (Get-Command node -ErrorAction SilentlyContinue).Source
$debugLauncher = Join-Path $ws "chrome-debug.ps1"

New-Item -ItemType Directory -Force -Path (Join-Path $ws "work") | Out-Null

function Write-Log([string]$msg) {
  Add-Content -Path $log -Value $msg -Encoding UTF8
}

function Test-Cdp {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:9222/json/version" -UseBasicParsing -TimeoutSec 4
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

if (!(Test-Path $node))   { Write-Log "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] FATAL: node not found at $node"; exit 1 }
if (!(Test-Path $script)) { Write-Log "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] FATAL: script not found at $script"; exit 1 }

Write-Log "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] start"

# The brief needs the signed-in debug Chrome. If it is not up, start it.
if (!(Test-Cdp)) {
  Write-Log "chrome debug port 9222 is down - launching it"
  if (Test-Path $debugLauncher) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $debugLauncher *> $null
    for ($i = 1; $i -le 30; $i++) {
      Start-Sleep -Seconds 2
      if (Test-Cdp) { Write-Log "chrome debug up after $($i*2)s"; break }
      if ($i -eq 30) { Write-Log "chrome debug still down after 60s" }
    }
  } else {
    Write-Log "launcher missing: $debugLauncher"
  }
}

# Stream stdout+stderr into the log as it happens.
$nodeArgs = @($script)
if ($env:UNI_BRIEF_DRY_RUN -eq '1') { $nodeArgs += '--dry-run' }
& $node @nodeArgs 2>&1 | ForEach-Object { Write-Log ([string]$_) }
$code = $LASTEXITCODE

Write-Log "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] exit=$code"

switch ($code) {
  0 { Write-Log "ok" }
  2 { Write-Log "chrome debug not reachable - start Chrome Debug (9222)" }
  3 { Write-Log "telegram send failed" }
  default { Write-Log "unexpected exit code $code" }
}

exit $code
