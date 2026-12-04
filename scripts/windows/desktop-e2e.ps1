<#
  End-to-end check of Windows desktop testing on a real Windows machine:
    1. installs WinAppDriver if missing (needs admin) and starts it,
    2. replays examples/windows/notepad.json (one step self-heals on purpose),
    3. records Notepad with the UI Automation recorder while healwright types into it,
    4. converts the recording, replays it, and exports it as WebdriverIO.

  Used by CI (windows-latest). Run it yourself from the repo root:
    pwsh scripts/windows/desktop-e2e.ps1
#>
param([string]$Out = 'hw-desktop-e2e')
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
Set-Location $root
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$hw = Join-Path $root 'bin\healwright.mjs'

function Fail($msg) { Write-Host "FAILED: $msg" -ForegroundColor Red; exit 1 }
function Step($msg) { Write-Host "`n=== $msg" -ForegroundColor Cyan }
function Driver-Up { node $hw desktop doctor *> $null; return $LASTEXITCODE -eq 0 }

Step 'WinAppDriver'
$exe = Join-Path ${env:ProgramFiles(x86)} 'Windows Application Driver\WinAppDriver.exe'
if (-not (Test-Path $exe)) {
  reg add "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock" /t REG_DWORD /f /v "AllowDevelopmentWithoutDevLicense" /d "1" | Out-Null
  $msi = Join-Path $env:TEMP 'winappdriver.msi'
  Invoke-WebRequest 'https://github.com/microsoft/WinAppDriver/releases/download/v1.2.1/WindowsApplicationDriver_1.2.1.msi' -OutFile $msi
  Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /quiet /norestart" -Wait
}
if (-not (Driver-Up)) {
  $wad = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $Out 'winappdriver.log') -RedirectStandardError (Join-Path $Out 'winappdriver.err')
  for ($i = 0; $i -lt 30 -and -not (Driver-Up); $i++) { Start-Sleep -Seconds 1 }
}
node $hw desktop doctor
if ($LASTEXITCODE -ne 0) { Fail 'WinAppDriver is not reachable' }

try {
  Step 'Replay examples/windows/notepad.json'
  node $hw run examples/windows/notepad.json --report-dir (Join-Path $Out 'notepad') --screenshots every-step
  $code = $LASTEXITCODE
  Stop-Process -Name notepad -Force -ErrorAction SilentlyContinue
  if ($code -ne 0) { Fail 'the Notepad test failed' }
  $r = Get-Content (Join-Path $Out 'notepad\results.json') -Raw | ConvertFrom-Json
  Write-Host "passed=$($r.totals.passed) healed=$($r.totals.healedSteps)"
  if ($r.totals.passed -ne 1 -or $r.totals.healedSteps -lt 1) { Fail 'expected 1 passed test with at least 1 healed step' }

  Step 'Record Notepad with the UI Automation recorder'
  $events = Join-Path $Out 'events.jsonl'
  $rec = Start-Process powershell.exe -PassThru -NoNewWindow `
    -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'src\desktop\record-uia.ps1', '-App', 'notepad.exe', '-Seconds', '30' `
    -RedirectStandardOutput $events -RedirectStandardError (Join-Path $Out 'recorder.err')
  for ($i = 0; $i -lt 20 -and -not (Select-String -Path $events -Pattern '"kind":"start"' -Quiet -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
  # Act as the user: type into the Notepad window the recorder opened.
  node $hw run examples/windows/notepad-attach.json --report-dir (Join-Path $Out 'attach')
  $typed = $LASTEXITCODE
  Wait-Process -Id $rec.Id -Timeout 90 -ErrorAction SilentlyContinue
  Write-Host '--- recorder events'; Get-Content $events; Get-Content (Join-Path $Out 'recorder.err') -ErrorAction SilentlyContinue
  Stop-Process -Name notepad -Force -ErrorAction SilentlyContinue
  if ($typed -ne 0) { Fail 'typing into the recorded Notepad failed' }

  Step 'Convert, replay and export the recording'
  $recorded = Join-Path $Out 'recorded.json'
  node $hw desktop import $events --app C:\Windows\System32\notepad.exe --name 'Recorded Notepad' --out $recorded
  if ($LASTEXITCODE -ne 0) { Fail 'import failed' }
  $t = Get-Content $recorded -Raw | ConvertFrom-Json
  $fill = $t.actions | Where-Object { $_.type -eq 'fill' } | Select-Object -Last 1
  Write-Host "recorded steps: $($t.actions.Count); last fill: '$($fill.value)'"
  if (-not $fill -or $fill.value -ne 'typed while recording') { Fail 'the recording has no fill with the typed text' }
  node $hw run $recorded --report-dir (Join-Path $Out 'recorded')
  $code = $LASTEXITCODE
  Stop-Process -Name notepad -Force -ErrorAction SilentlyContinue
  if ($code -ne 0) { Fail 'replaying the recording failed' }
  node $hw desktop code $recorded | Tee-Object (Join-Path $Out 'recorded.e2e.ts')
  Write-Host "`nAll Windows desktop checks passed." -ForegroundColor Green
} finally {
  Stop-Process -Name notepad -Force -ErrorAction SilentlyContinue
}
