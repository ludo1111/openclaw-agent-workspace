# overnight-queue.ps1
# Watches C:\Users\<you>\.openclaw\workspace\work\queue for .md files.
# Each file is an overnight task. The file NAME is the task name.
#
# Prime (or you) only has to WRITE a file into the queue. This script runs on
# the Windows host, so it can start PowerShell even though Prime's own exec
# runs inside a Linux sandbox.
#
# Runs every 2 minutes from scheduled task "Prime Overnight Queue".

$ErrorActionPreference = "Continue"

$ws      = "C:\Users\<you>\.openclaw\workspace"
$queue   = Join-Path $ws "work\queue"
$doneDir = Join-Path $ws "work\done"
$work    = Join-Path $ws "work"
$log     = Join-Path $work "queue.log"
$lock    = Join-Path $queue ".running"

foreach ($d in @($queue, $doneDir, $work)) {
  if (!(Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
}

function QLog($m) {
  Add-Content -Path $log -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8
}

# only one worker at a time
if (Test-Path $lock) {
  $age = (Get-Date) - (Get-Item $lock).LastWriteTime
  if ($age.TotalHours -lt 6) { exit 0 }
  QLog "stale lock ($([math]::Round($age.TotalHours,1))h) - clearing"
  Remove-Item $lock -Force -ErrorAction SilentlyContinue
}

$files = @(Get-ChildItem $queue -Filter *.md -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime)
if ($files.Count -eq 0) { exit 0 }

Set-Content -Path $lock -Value (Get-Date -Format 'o') -Encoding UTF8

try {
  foreach ($f in $files) {
    $name = [IO.Path]::GetFileNameWithoutExtension($f.Name)
    $name = ($name -replace '[^A-Za-z0-9._-]', '-')
    if ([string]::IsNullOrWhiteSpace($name)) { $name = "task" }

    $taskFile = Join-Path $work "$name-task.md"
    QLog "queued task '$name' from $($f.Name)"

    # Build a proper task file with a Status section if the queued file has none
    $content = Get-Content $f.FullName -Raw -ErrorAction SilentlyContinue
    if ($content -notmatch '(?m)^\s*STATUS:') {
      $content = "$content`r`n`r`n## Status`r`nSTATUS: STARTED`r`n"
    }
    Set-Content -Path $taskFile -Value $content -Encoding UTF8

    QLog "starting overnight.ps1 for '$name'"
    try {
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ws "overnight.ps1") `
        -Name $name -TaskFile $taskFile -MaxAttempts 30 -AttemptTimeoutSec 900 2>&1 |
        Add-Content -Path $log -Encoding UTF8
      QLog "overnight.ps1 for '$name' finished"
    } catch {
      QLog "overnight.ps1 for '$name' threw: $($_.Exception.Message)"
    }

    $dest = Join-Path $doneDir ("{0}-{1}.md" -f (Get-Date -Format 'yyyyMMdd-HHmm'), $name)
    Move-Item $f.FullName $dest -Force -ErrorAction SilentlyContinue
  }
} finally {
  Remove-Item $lock -Force -ErrorAction SilentlyContinue
}
