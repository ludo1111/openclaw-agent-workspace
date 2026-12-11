<#
  overnight.ps1 - run a task unattended until it reports DONE.

  Why: the free models fail roughly one turn in two. A single long run
  therefore almost never finishes. This wrapper makes the task resumable:
  every attempt picks up from a STATUS line in a file, so a failed turn
  costs seconds instead of the whole task.

  Usage:
    .\overnight.ps1 -Name research -Task "Research 3 business models and write findings to work/research.md"
    .\overnight.ps1 -Name audit   -TaskFile work\audit-task.md
    .\overnight.ps1 -Name build   -TaskFile work\build-task.md -MaxAttempts 40 -AttemptTimeoutSec 900

  Check progress in the morning:
    Get-Content work\<name>-task.md      <- the STATUS line
    Get-Content work\<name>-run.log      <- what each attempt did
#>
param(
  [string]$Task,
  [string]$TaskFile,
  [string]$Name = "overnight",
  [int]$MaxAttempts = 30,
  [int]$AttemptTimeoutSec = 600,
  [string]$Model,
  [switch]$NoNotify,
  [switch]$Quiet
)

$ErrorActionPreference = "Continue"

$ws      = "C:\Users\<you>\.openclaw\workspace"
$workDir = Join-Path $ws "work"
if (!(Test-Path $workDir)) { New-Item -ItemType Directory -Path $workDir -Force | Out-Null }

if (-not $TaskFile) { $TaskFile = Join-Path $workDir "$Name-task.md" }
$logFile    = Join-Path $workDir "$Name-run.log"
$promptFile = Join-Path $workDir "$Name-prompt.txt"
$outFile    = Join-Path $workDir "$Name-attempt.out"
$errFile    = Join-Path $workDir "$Name-attempt.err"

function Log($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path $logFile -Value $line -Encoding UTF8
  if (-not $Quiet) { Write-Host $line }
}

function Get-StatusLine($f) {
  $c = Get-Content $f -ErrorAction SilentlyContinue
  if (-not $c) { return $null }
  $lines = @($c | Where-Object { $_ -match '^\s*STATUS:' })
  if ($lines.Count -eq 0) { return $null }
  return $lines[-1].Trim()
}

function Test-GatewayUp {
  try {
    $r = Invoke-WebRequest "http://127.0.0.1:18789/" -TimeoutSec 10 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

function Restart-Gateway {
  Log "restarting gateway to clear a wedged agent lane"
  $c = Get-NetTCPConnection -LocalPort 18789 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 3
  try { schtasks /Run /TN "OpenClaw Gateway" | Out-Null }
  catch { Start-Process -FilePath "cmd.exe" -ArgumentList '/c', 'openclaw gateway start' -WindowStyle Hidden }
  for ($k = 0; $k -lt 70; $k++) {
    Start-Sleep -Seconds 6
    if (Test-GatewayUp) { Log "gateway back up"; return $true }
  }
  Log "gateway did NOT come back after 7 minutes"
  return $false
}

function Is-Done($f) {
  $s = Get-StatusLine $f
  if (-not $s) { return $false }
  # only an exact "STATUS: DONE" line counts - not the word DONE inside the task text
  return ($s -match '^STATUS:\s*DONE\s*$')
}

function Send-Note($text) {
  try {
    $cfg   = Get-Content "$env:USERPROFILE\.openclaw\openclaw.json" -Raw | ConvertFrom-Json
    $token = $cfg.gateway.auth.token
    foreach ($target in @(
        @{ ch = "whatsapp"; to = "+44 7700 900123" },
        @{ ch = "telegram"; to = "YOUR_TELEGRAM_CHAT_ID" })) {
      $body = @{
        tool = "message"
        args = @{ action = "send"; channel = $target.ch; to = $target.to; message = $text }
      } | ConvertTo-Json -Depth 6
      Invoke-RestMethod -Uri "http://127.0.0.1:18789/tools/invoke" -Method Post `
        -Headers @{ Authorization = "Bearer $token" } -ContentType "application/json" `
        -Body $body -TimeoutSec 30 | Out-Null
    }
    Log "notification sent to WhatsApp + Telegram"
  } catch {
    Log "notification failed: $($_.Exception.Message)"
  }
}

# ---------- set up the task file ----------
if ($Task -and -not (Test-Path $TaskFile)) {
  $body = @"
# Unattended task: $Name

## Goal
$Task

## Status
STATUS: STARTED
"@
  Set-Content -Path $TaskFile -Value $body -Encoding UTF8
  Log "created task file $TaskFile"
}

if (-not (Test-Path $TaskFile)) {
  Log "ERROR: no -Task and no task file at $TaskFile"
  exit 2
}

Log "=== run started: name=$Name maxAttempts=$MaxAttempts timeout=${AttemptTimeoutSec}s ==="

if (Is-Done $TaskFile) { Log "task already DONE"; exit 0 }

$attemptsUsed = 0
$staleCount  = 0
$prevStatus  = Get-StatusLine $TaskFile
for ($i = 1; $i -le $MaxAttempts; $i++) {
  if (Is-Done $TaskFile) { break }
  $attemptsUsed = $i

  # If two attempts in a row made no progress, a stuck sibling run is probably
  # holding the agent lane. Recycle the gateway - the task is resumable, so
  # this costs nothing but a few minutes.
  if ($staleCount -ge 2) {
    Log "no progress in $staleCount attempts - recycling gateway"
    Restart-Gateway | Out-Null
    $staleCount = 0
    if (Is-Done $TaskFile) { break }
  }

  $prompt = @"
You are working on an unattended task. Nobody is available to answer questions.

1. Read the task file: $TaskFile
2. Do the NEXT unfinished step. If the STATUS line says STARTED or IN PROGRESS, continue from there instead of starting over.
3. After the step, rewrite the STATUS line in that file as either:
   STATUS: IN PROGRESS - <what is left>
   or
   STATUS: DONE
4. Keep the task file short. Do not ask questions - decide, do it, and record the decision in the file.
5. Never paste long documents into chat. Write them to files in the workspace.
"@
  Set-Content -Path $promptFile -Value $prompt -Encoding UTF8

  Log "attempt $i/$MaxAttempts starting"

  $cliArgs = @('agent', '--session-key', "agent:main:$Name", '--timeout', "$AttemptTimeoutSec", '--message-file', $promptFile)
  if ($Model) { $cliArgs += @('--model', $Model) }

  $proc = Start-Process -FilePath "$env:APPDATA\npm\openclaw.cmd" -ArgumentList $cliArgs `
    -PassThru -WindowStyle Hidden -RedirectStandardOutput $outFile -RedirectStandardError $errFile

  $hardDeadline = (Get-Date).AddSeconds($AttemptTimeoutSec + 180)
  while (-not $proc.HasExited -and (Get-Date) -lt $hardDeadline) { Start-Sleep -Seconds 5 }

  if (-not $proc.HasExited) {
    Log "attempt $i exceeded hard deadline - killing process"
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    Start-Sleep -Seconds 5
  } else {
    try { $proc.WaitForExit(3000) | Out-Null; $code = $proc.ExitCode } catch { $code = "unknown" }
    if ($null -eq $code) { $code = "unknown" }
    Log "attempt $i exited with code $code"
  }

  $nowStatus = Get-StatusLine $TaskFile
  if ($nowStatus -eq $prevStatus) { $staleCount++ } else { $staleCount = 0; Log "progress: $nowStatus" }
  $prevStatus = $nowStatus

  if (Is-Done $TaskFile) { break }
  Start-Sleep -Seconds 5
}

# ---------- outcome ----------
$done = Is-Done $TaskFile
$statusLine = Get-StatusLine $TaskFile
if (-not $statusLine) { $statusLine = "(no STATUS line)" }

if ($done) {
  Log "=== TASK COMPLETE after $attemptsUsed attempt(s) ==="
  if (-not $NoNotify) {
    Send-Note "Prime overnight task '$Name' is COMPLETE after $attemptsUsed attempt(s). Status: $statusLine"
  }
  exit 0
} else {
  Log "=== TASK NOT FINISHED after $attemptsUsed attempt(s) ==="
  if (-not $NoNotify) {
    Send-Note "Prime overnight task '$Name' STOPPED without finishing after $attemptsUsed attempt(s). Last: $statusLine - file: $TaskFile"
  }
  exit 1
}
