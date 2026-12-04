# WorkBuddy Proxy — Windows installer (PowerShell 5.1, Windows 10 and 11)
#
# Installs the proxy for the current user, makes sure a Node.js 18 or newer is
# present (winget, then Chocolatey, then a portable official build), registers a
# logon task so it starts with Windows, starts it now, and prints the panel
# address.
#
#   powershell -ExecutionPolicy Bypass -File install.ps1
#
# Options:
#   -Port N          listen on N (default 3000, or the first free above it)
#   -Prefix DIR      install the code somewhere else
#   -Node PATH       use this node.exe
#   -NoStart         register the task but do not start it now
#   -Uninstall       stop the task and remove the installed files
#   -KeepData        with -Uninstall, leave the sign-in data alone
#   -NoBrowser       do not open the panel at the end

[CmdletBinding()]
param(
  [int]$Port = 0,
  [string]$Prefix = "",
  [string]$Node = "",
  [switch]$NoStart,
  [switch]$Uninstall,
  [switch]$KeepData,
  [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$AppName     = "WorkBuddy Proxy"
$ServiceName = "WorkBuddyProxy"
$NodeVersion = "20.18.1"
$DefaultPort = 3000
$PortScan    = 25

# ---------------------------------------------------------------------------
# output
# ---------------------------------------------------------------------------

$script:Step = 0
function Step($text) {
  $script:Step++
  Write-Host ""
  Write-Host ("[{0}] {1}" -f $script:Step, $text) -ForegroundColor Cyan
}
function Info($text)  { Write-Host ("    {0}" -f $text) }
function Good($text)  { Write-Host ("    {0}" -f $text) -ForegroundColor Green }
function Warn($text)  { Write-Host ("    {0}" -f $text) -ForegroundColor Yellow }
function Fail($text) {
  Write-Host ""
  Write-Host "Installation stopped." -ForegroundColor Red
  Write-Host $text -ForegroundColor Red
  Write-Host ""
  exit 1
}

# ---------------------------------------------------------------------------
# environment
# ---------------------------------------------------------------------------

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $p  = New-Object Security.Principal.WindowsPrincipal($id)
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-Arch {
  $a = $env:PROCESSOR_ARCHITECTURE
  switch ($a) {
    "AMD64" { return "x64" }
    "ARM64" { return "arm64" }
    "x86"   { return "x86" }
    default { return "x64" }
  }
}

$Arch = Get-Arch
$IsAdmin = Test-Admin

if (-not $Prefix) {
  $Prefix = Join-Path $env:LOCALAPPDATA "WorkBuddyProxy"
}
$DataDir = Join-Path $env:USERPROFILE ".workbuddy-proxy"

$Here = Split-Path -Parent $MyInvocation.MyCommand.Path

function Get-WindowsBuild {
  try { return [int](Get-CimInstance Win32_OperatingSystem).BuildNumber } catch { return 0 }
}
$Build = Get-WindowsBuild

# ---------------------------------------------------------------------------
# uninstall
# ---------------------------------------------------------------------------

if ($Uninstall) {
  Step "Stopping the logon task"
  try {
    Stop-ScheduledTask -TaskName $ServiceName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $ServiceName -Confirm:$false -ErrorAction SilentlyContinue
    Good "task removed"
  } catch {
    & schtasks.exe /End /TN $ServiceName 2>$null | Out-Null
    & schtasks.exe /Delete /TN $ServiceName /F 2>$null | Out-Null
    Good "task removed"
  }

  # the process may still be running if the task could not be stopped
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*$Prefix*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

  Step "Removing the program files"
  if (Test-Path $Prefix) {
    Remove-Item -Recurse -Force $Prefix -ErrorAction SilentlyContinue
    Good "removed $Prefix"
  } else {
    Info "nothing at $Prefix"
  }

  if (-not $KeepData) {
    Step "Removing the sign-in data"
    if (Test-Path $DataDir) {
      Remove-Item -Recurse -Force $DataDir -ErrorAction SilentlyContinue
      Good "removed $DataDir"
    } else {
      Info "nothing at $DataDir"
    }
  } else {
    Info "sign-in data kept at $DataDir"
  }

  Write-Host ""
  Write-Host "WorkBuddy Proxy is uninstalled." -ForegroundColor Green
  Write-Host ""
  exit 0
}

Write-Host ""
Write-Host "  WorkBuddy Proxy — Windows installer" -ForegroundColor White
Write-Host "  ----------------------------------------------------------"
Write-Host ("  Windows build   {0}" -f $(if ($Build) { $Build } else { "unknown" }))
Write-Host ("  Architecture    {0}" -f $Arch)
Write-Host ("  Install to      {0}" -f $Prefix)
Write-Host ("  Sign-in data    {0}" -f $DataDir)
Write-Host ("  Elevated        {0}" -f $(if ($IsAdmin) { "yes" } else { "no" }))

if ($Build -and $Build -lt 10240) {
  Fail "This build of Windows is older than Windows 10. Use a Windows 10 or 11 machine."
}

# ---------------------------------------------------------------------------
# node
# ---------------------------------------------------------------------------

function Get-NodeMajor($path) {
  if (-not $path) { return 0 }
  if (-not (Test-Path $path)) { return 0 }
  try {
    $v = & $path -p "process.versions.node.split('.')[0]" 2>$null
    return [int]$v
  } catch { return 0 }
}

function Find-Node {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    (Join-Path $env:ProgramFiles "nodejs\node.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  return ""
}

function Install-NodePortable {
  $zipArch = switch ($Arch) {
    "arm64" { "arm64" }
    "x86"   { "x86" }
    default { "x64" }
  }
  $name = "node-v$NodeVersion-win-$zipArch.zip"
  $url  = "https://nodejs.org/dist/v$NodeVersion/$name"
  $tmp  = Join-Path $env:TEMP ("wbp-node-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null

  Info "downloading $name"
  try {
    Invoke-WebRequest -Uri $url -OutFile (Join-Path $tmp $name) -UseBasicParsing -TimeoutSec 120
  } catch {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    return ""
  }

  # the official checksum list is signed by the same host as the archive
  try {
    $sums = Join-Path $tmp "SHASUMS256.txt"
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v$NodeVersion/SHASUMS256.txt" -OutFile $sums -UseBasicParsing -TimeoutSec 60
    $want = (Select-String -Path $sums -Pattern ([regex]::Escape($name) + '$') | Select-Object -First 1).Line.Split(" ")[0]
    $have = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $name)).Hash.ToLower()
    if ($want -and ($want.ToLower() -ne $have)) {
      Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
      Fail "the Node.js download failed its checksum check"
    }
    Info "checksum verified"
  } catch {
    if ($_.Exception.Message -like "*checksum*") { throw }
  }

  $runtime = Join-Path $Prefix "runtime"
  New-Item -ItemType Directory -Force -Path $runtime | Out-Null
  Expand-Archive -Path (Join-Path $tmp $name) -DestinationPath $runtime -Force
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue

  $exe = Join-Path $runtime ("node-v$NodeVersion-win-$zipArch\node.exe")
  if (Test-Path $exe) { return $exe }
  return ""
}

function Ensure-Node {
  if ($Node) {
    if ((Get-NodeMajor $Node) -lt 18) { Fail "the Node.js given with -Node is missing or older than 18: $Node" }
    Info "using the Node.js from the command line"
    Info $Node
    return $Node
  }

  $found = Find-Node
  if ($found -and (Get-NodeMajor $found) -ge 18) {
    Info ("Node.js already present: {0}" -f (& $found -p "process.versions.node"))
    return $found
  }
  if ($found) {
    Warn ("Node.js {0} is older than 18" -f (& $found -p "process.versions.node" 2>$null))
  }

  if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
    Info "asking winget for Node.js LTS"
    try {
      & winget.exe install --id OpenJS.NodeJS.LTS --silent --accept-source-agreements --accept-package-agreements --disable-interactivity 2>$null | Out-Null
    } catch {}
    $found = Find-Node
    if ($found -and (Get-NodeMajor $found) -ge 18) {
      Info ("installed Node.js {0} with winget" -f (& $found -p "process.versions.node"))
      return $found
    }
    Warn "winget did not provide a usable Node.js"
  }

  if (Get-Command choco.exe -ErrorAction SilentlyContinue) {
    Info "asking Chocolatey for nodejs-lts"
    try { & choco.exe install nodejs-lts -y --no-progress 2>$null | Out-Null } catch {}
    $found = Find-Node
    if ($found -and (Get-NodeMajor $found) -ge 18) {
      Info ("installed Node.js {0} with Chocolatey" -f (& $found -p "process.versions.node"))
      return $found
    }
    Warn "Chocolatey did not provide a usable Node.js"
  }

  Info "using a portable Node.js $NodeVersion"
  $exe = Install-NodePortable
  if ($exe) {
    Good "portable Node.js ready"
    Info $exe
    return $exe
  }

  Fail @"
No Node.js 18 or newer could be obtained on this machine.

Install one of these and run the installer again:
  winget install OpenJS.NodeJS.LTS
  a build from https://nodejs.org/en/download
  then point the installer at it:  install.cmd -Node C:\path\to\node.exe
"@
}

$NodeExe = Ensure-Node
Info ""

# ---------------------------------------------------------------------------
# files
# ---------------------------------------------------------------------------

Step "Copying the program files"

$src = Join-Path $Here "app"
if (-not (Test-Path $src)) { $src = $Here }   # running from an unpacked tree
if (-not (Test-Path (Join-Path $src "src\index.js"))) {
  Fail "the program files are missing next to this installer (expected src\index.js)."
}

New-Item -ItemType Directory -Force -Path $Prefix | Out-Null
Copy-Item -Recurse -Force (Join-Path $src "src") (Join-Path $Prefix "src")
foreach ($f in @("package.json", "README.md", "LICENSE")) {
  $p = Join-Path $src $f
  if (Test-Path $p) { Copy-Item -Force $p (Join-Path $Prefix $f) }
}
Good "program files in $Prefix"

# ---------------------------------------------------------------------------
# port
# ---------------------------------------------------------------------------

function Test-PortFree($p) {
  try {
    $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $p)
    $l.Start()
    $l.Stop()
    return $true
  } catch { return $false }
}

Step "Choosing a port"
if ($Port -gt 0) {
  if (-not (Test-PortFree $Port)) { Fail "port $Port is already in use." }
  $Chosen = $Port
} else {
  $Chosen = 0
  for ($i = 0; $i -lt $PortScan; $i++) {
    $p = $DefaultPort + $i
    if (Test-PortFree $p) { $Chosen = $p; break }
  }
  if ($Chosen -eq 0) { Fail "no free port between $DefaultPort and $($DefaultPort + $PortScan - 1)." }
}
Good "port $Chosen"

# ---------------------------------------------------------------------------
# launcher
# ---------------------------------------------------------------------------

Step "Writing the launcher"

$launcher = Join-Path $Prefix "start.cmd"
$nodeForCmd = $NodeExe
$lines = @(
  "@echo off",
  "rem WorkBuddy Proxy — start the local server",
  "setlocal",
  "set `"HOST=127.0.0.1`"",
  "set `"PORT=$Chosen`"",
  "cd /d `"%~dp0`"",
  "`"$nodeForCmd`" src\index.js",
  "endlocal"
)
Set-Content -Path $launcher -Value $lines -Encoding ASCII
Good "start.cmd"

# ---------------------------------------------------------------------------
# logon task
# ---------------------------------------------------------------------------

Step "Registering the logon task"

$taskCmd = "`"$launcher`""
& schtasks.exe /Delete /TN $ServiceName /F 2>$null | Out-Null
$taskArgs = @(
  "/Create", "/TN", $ServiceName,
  "/TR", $taskCmd,
  "/SC", "ONLOGON",
  "/RL", "LIMITED",
  "/F"
)
$out = & schtasks.exe @taskArgs 2>&1
if ($LASTEXITCODE -ne 0) {
  # a machine policy can refuse ONLOGON; ONSTART needs admin
  if ($IsAdmin) {
    $out = & schtasks.exe /Create /TN $ServiceName /TR $taskCmd /SC ONSTART /RU $env:USERNAME /RL LIMITED /F 2>&1
  }
  if ($LASTEXITCODE -ne 0) {
    Warn "the logon task could not be registered"
    Warn ($out -join " ")
    Warn "start it by hand with: $launcher"
    $TaskOk = $false
  } else { $TaskOk = $true }
} else { $TaskOk = $true }

if ($TaskOk) { Good "starts with Windows, for $env:USERNAME" }

# ---------------------------------------------------------------------------
# start
# ---------------------------------------------------------------------------

$Base = "http://127.0.0.1:$Chosen"

if ($NoStart) {
  Info "not starting now (-NoStart)"
} elseif ($TaskOk) {
  Step "Starting it now"
  & schtasks.exe /Run /TN $ServiceName 2>$null | Out-Null

  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $r = Invoke-WebRequest -Uri "$Base/health" -UseBasicParsing -TimeoutSec 3
      if ($r.StatusCode -eq 200) { $ready = $true; break }
    } catch {}
  }
  if ($ready) { Good "the panel answers" } else { Warn "it did not answer yet; give it a few seconds" }
} else {
  Step "Starting it now"
  Start-Process -FilePath $launcher -WindowStyle Hidden
  Start-Sleep -Seconds 3
}

# ---------------------------------------------------------------------------
# summary
# ---------------------------------------------------------------------------

Write-Host ""
Write-Host "  WorkBuddy Proxy is installed" -ForegroundColor Green
Write-Host "  ----------------------------------------------------------"
Write-Host ("  Panel        {0}/" -f $Base)
Write-Host ("  Sign in      {0}/login" -f $Base)
Write-Host ("  OpenAI base  {0}/v1" -f $Base)
Write-Host ("  Program      {0}" -f $Prefix)
Write-Host ("  Sign-in data {0}" -f $DataDir)
Write-Host ""
Write-Host "  The panel opens in your browser in a moment."
Write-Host "  To remove it:  install.cmd -Uninstall"
Write-Host ""

if (-not $NoBrowser) {
  Start-Process $Base
}
