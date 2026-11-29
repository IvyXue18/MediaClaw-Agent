#!/bin/sh
@goto windows 2>NUL #
rm -f NUL #
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)" #
exec "$SCRIPT_DIR/launch-agent" "$@" #
exit 1 #
#
:windows
@echo off
setlocal

rem MediaClaw Agent launcher for Windows; launch-agent explains the design. This package's Agent code
rem runs on the official Bun engine, downloaded once per Bun version into a per-user cache that every
rem host shares, so Agent upgrades download nothing. Archives are pinned by size and SHA-256 below;
rem plugins\mediaclaw\contracts\bun-engine.json is the canonical copy and tests keep them equal.
rem   launch-agent.cmd             start the MCP server (what hosts run)
rem   launch-agent.cmd --prepare   only download and verify the engine, then exit

set "MC_LAUNCHER=%~f0"
set "MC_BUN_VERSION=1.3.13"
set "MC_ENGINE_PLATFORM=windows-x64"
set "MC_ENGINE_ARCHIVE=bun-windows-x64-baseline"
set "MC_ENGINE_SIZE=41800537"
set "MC_ENGINE_SHA256=c68c7903c1190101590cc1b2129835f47211b3b37ae87759f2b97d6534aa3ad1"
if /I "%PROCESSOR_ARCHITECTURE%"=="ARM64" goto arm64
if /I "%PROCESSOR_ARCHITEW6432%"=="ARM64" goto arm64
goto platform_selected
:arm64
set "MC_ENGINE_PLATFORM=windows-arm64"
set "MC_ENGINE_ARCHIVE=bun-windows-aarch64"
set "MC_ENGINE_SIZE=40150819"
set "MC_ENGINE_SHA256=feaf3f2951c50104dc9a33cf1a2e1ae3422f0c7e5d8890601c87b97b5d90b376"
:platform_selected
set "MC_ENGINE_ID=bun-v%MC_BUN_VERSION%-%MC_ENGINE_PLATFORM%"

rem The shared per-user cache comes first; a host whose sandbox cannot write there keeps the engine
rem in its own plugin data folder instead.
set "MC_ENGINE_HOME="
call :consider_home "%MEDIACLAW_AGENT_ENGINE_HOME%"
if defined LOCALAPPDATA call :consider_home "%LOCALAPPDATA%\MediaClaw\Agent\engine"
if defined PLUGIN_DATA call :consider_home "%PLUGIN_DATA%\engine"
if defined CODEBUDDY_PLUGIN_DATA call :consider_home "%CODEBUDDY_PLUGIN_DATA%\engine"
if defined CLAUDE_PLUGIN_DATA call :consider_home "%CLAUDE_PLUGIN_DATA%\engine"
if defined USERPROFILE call :consider_home "%USERPROFILE%\.mediaclaw-agent\engine"
if not defined MC_ENGINE_HOME (
  echo MediaClaw Agent 找不到可写入的目录来保存运行引擎，请检查用户目录权限，或设置 MEDIACLAW_AGENT_ENGINE_HOME。 1>&2
  exit /b 1
)
set "BUN=%MC_ENGINE_HOME%\%MC_ENGINE_ID%\bun.exe"
call :engine_ok
if not errorlevel 1 goto ready

set "MC_ENGINE_GITHUB_URL=https://github.com/oven-sh/bun/releases/download/bun-v%MC_BUN_VERSION%"
if defined MEDIACLAW_AGENT_ENGINE_GITHUB_URL set "MC_ENGINE_GITHUB_URL=%MEDIACLAW_AGENT_ENGINE_GITHUB_URL%"
set "MC_ENGINE_MIRROR_URL=https://media.mediaclaw.app/agent/engine/bun-v%MC_BUN_VERSION%"
if defined MEDIACLAW_AGENT_ENGINE_MIRROR_URL set "MC_ENGINE_MIRROR_URL=%MEDIACLAW_AGENT_ENGINE_MIRROR_URL%"
set "MC_ENGINE_SOURCES=github mirror"
set "MC_ENGINE_DEFAULT_SOURCES=1"
if defined MEDIACLAW_AGENT_ENGINE_SOURCES (
  set "MC_ENGINE_SOURCES=%MEDIACLAW_AGENT_ENGINE_SOURCES%"
  set "MC_ENGINE_DEFAULT_SOURCES=0"
)

echo MediaClaw Agent 正在准备运行引擎（Bun %MC_BUN_VERSION%，首次约 40 MB，之后升级 Agent 无需再下载）…… 1>&2

rem The download runs in Windows PowerShell from the script at the end of this file, read and run
rem as a string: no command-line length limit, no escaping for cmd, and no execution policy that
rem blocks script files. A host started from PowerShell 7 passes down its PSModulePath, which makes
rem Windows PowerShell lose cmdlets such as Get-FileHash; the variable is cleared for this call only.
setlocal
set "PSModulePath="
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$text = [System.IO.File]::ReadAllText($env:MC_LAUNCHER); $mark = '::MC-ENGINE-POWERSHELL'; Invoke-Expression $text.Substring($text.LastIndexOf($mark) + $mark.Length)"
endlocal
call :engine_ok
if errorlevel 1 (
  echo MediaClaw Agent 运行引擎下载未完成，已保留进度；重新连接或再次运行会从断点继续。请检查网络后重试。 1>&2
  exit /b 1
)
echo MediaClaw Agent 运行引擎已下载并校验。 1>&2

:ready
if /I "%~1"=="--prepare" (
  echo MediaClaw Agent 运行引擎已就绪：Bun %MC_BUN_VERSION% 1>&2
  exit /b 0
)
if not defined MEDIACLAW_AGENT_PACKAGE_ROOT if exist "%~dp0..\..\..\.git" for %%I in ("%~dp0..\..\..") do set "MEDIACLAW_AGENT_PACKAGE_ROOT=%%~fI"
rem Left over from launchers up to 0.4.2, which ran a compiled runtime that took --broker itself.
set "MEDIACLAW_AGENT_STANDALONE="
rem Bun would otherwise read .env and bunfig.toml (which can preload scripts) from the host's working
rem directory, usually the user's project, and could install packages on the fly.
"%BUN%" --no-env-file --no-install "--config=%~dp0bunfig.toml" "%~dp0runtime-entry.mjs" %*
exit /b %ERRORLEVEL%

rem Succeeds when the installed engine runs and reports the pinned version; a damaged file fails.
:engine_ok
if not exist "%BUN%" exit /b 1
set "MC_REPORTED="
rem "call" keeps cmd /c from stripping the quotes around a path with special characters.
for /f "usebackq delims=" %%V in (`call "%BUN%" --version 2^>nul`) do set "MC_REPORTED=%%V"
if "%MC_REPORTED%"=="%MC_BUN_VERSION%" exit /b 0
exit /b 1

rem Takes the first folder that already holds a working engine or can be written to.
:consider_home
if defined MC_ENGINE_HOME exit /b 0
if "%~1"=="" exit /b 0
if exist "%~1\%MC_ENGINE_ID%\bun.exe" (
  set "BUN=%~1\%MC_ENGINE_ID%\bun.exe"
  call :engine_ok && goto consider_home_take
)
if not exist "%~1\" mkdir "%~1" >nul 2>nul
copy /y nul "%~1\.mediaclaw-write-probe" >nul 2>nul || exit /b 0
del /f /q "%~1\.mediaclaw-write-probe" >nul 2>nul
:consider_home_take
set "MC_ENGINE_HOME=%~1"
exit /b 0

rem Everything below runs in Windows PowerShell; cmd.exe never reaches it.
::MC-ENGINE-POWERSHELL
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$version = $env:MC_BUN_VERSION
$engineHome = $env:MC_ENGINE_HOME
$engineDir = Join-Path $engineHome $env:MC_ENGINE_ID
$bun = Join-Path $engineDir 'bun.exe'
$archive = $env:MC_ENGINE_ARCHIVE
$entry = $archive + '/bun.exe'
$size = [int64]$env:MC_ENGINE_SIZE
$sha = $env:MC_ENGINE_SHA256
# One partial file per archive: both sources serve the same pinned bytes, so a download may resume
# from either source, and any mix that fails the SHA-256 check is discarded.
$part = Join-Path $engineHome ($archive + '-v' + $version + '.zip.part')
# Rounds in which no source could continue the partial file, counted across starts.
$stalls = $part + '.stalls'
# Names the source a download is waiting on until that source delivers archive bytes. A start the
# host killed while a source sent nothing leaves it behind, and the next start tries the other first.
$stalled = Join-Path $engineHome ($env:MC_ENGINE_ID + '.stalled')
$lockPath = Join-Path $engineHome ($env:MC_ENGINE_ID + '.lock')

function Test-Engine {
  if (-not (Test-Path -LiteralPath $bun)) { return $false }
  try { return (((& $bun --version) | Out-String).Trim() -eq $version) } catch { return $false }
}

# Hosts that start together share one download through an exclusive lock file, which Windows
# releases by itself when its process ends. Only a sharing or lock violation (32, 33) means another
# download; no write access or a full disk fails at once instead of waiting forever.
New-Item -ItemType Directory -Force -Path $engineHome | Out-Null
$lock = $null
$announced = $false
while (-not $lock) {
  if (Test-Engine) { exit 0 }
  try {
    $lock = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  } catch [System.IO.IOException] {
    if (@(32, 33) -notcontains ($_.Exception.HResult -band 0xFFFF)) {
      [Console]::Error.WriteLine('MediaClaw Agent: cannot write the engine cache ' + $engineHome + ' (' + $_.Exception.Message + ').')
      exit 1
    }
    if (-not $announced) { [Console]::Error.WriteLine('MediaClaw Agent: another process is downloading the engine, waiting for it.'); $announced = $true }
    Start-Sleep -Milliseconds 500
  } catch {
    [Console]::Error.WriteLine('MediaClaw Agent: cannot write the engine cache ' + $engineHome + ' (' + $_.Exception.Message + '); set MEDIACLAW_AGENT_ENGINE_HOME to a writable folder.')
    exit 1
  }
}

try {
  if (Test-Engine) { exit 0 }
  # An installed engine that no longer runs (a truncated or damaged file) is replaced.
  if (Test-Path -LiteralPath $engineDir) { Remove-Item -Recurse -Force -LiteralPath $engineDir }

  function Get-PartSize { if (Test-Path -LiteralPath $part) { (Get-Item -LiteralPath $part).Length } else { 0 } }
  function Get-Sha256([string]$path) {
    $stream = [System.IO.File]::OpenRead($path)
    try { ([System.BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash($stream)) -replace '-', '').ToLowerInvariant() } finally { $stream.Dispose() }
  }
  function Test-Part {
    $length = Get-PartSize
    if ($length -gt $size) { Remove-Item -Force -LiteralPath $part; return $false }
    if ($length -ne $size) { return $false }
    if ((Get-Sha256 $part) -eq $sha) { return $true }
    [Console]::Error.WriteLine('MediaClaw Agent: the engine archive failed SHA-256 verification and was discarded.')
    Remove-Item -Force -LiteralPath $part
    return $false
  }

  # The partial file must be the start of a ZIP archive; anything else (an error page a proxy served
  # with status 200) is discarded instead of being continued by another source.
  function Test-Archive {
    if ((Get-PartSize) -lt 2) { return $false }
    try {
      $stream = [System.IO.File]::Open($part, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
      try { return (($stream.ReadByte() -eq 0x50) -and ($stream.ReadByte() -eq 0x4B)) } finally { $stream.Dispose() }
    } catch { return $false }
  }
  # Once the source has delivered archive bytes, the stalled marker is cleared, even mid-download.
  function Clear-Stalled([int64]$start) {
    if ((Test-Path -LiteralPath $stalled) -and ((Get-PartSize) -gt $start) -and (Test-Archive)) { Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $stalled }
  }

  # Used when curl.exe is missing or cannot complete TLS on this PC (exit 2, 35, 60): the same
  # resume, timeouts and time limit. Returns 33 when the source ignored the byte range, leaving the
  # partial file for a source that resumes.
  function Save-PartDirect([string]$uri, [int]$budget) {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
    $offset = Get-PartSize
    $request = [System.Net.HttpWebRequest]::Create($uri)
    $request.Timeout = 15000
    $request.ReadWriteTimeout = 30000
    if ($offset -gt 0) { $request.AddRange([int64]$offset) }
    $response = $request.GetResponse()
    try {
      if (($offset -gt 0) -and ([int]$response.StatusCode -ne 206)) { return 33 }
      $mode = if ($offset -gt 0) { [System.IO.FileMode]::Append } else { [System.IO.FileMode]::Create }
      $output = [System.IO.File]::Open($part, $mode, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
      try {
        $body = $response.GetResponseStream()
        $buffer = New-Object byte[] 262144
        $clock = [System.Diagnostics.Stopwatch]::StartNew()
        while (($read = $body.Read($buffer, 0, $buffer.Length)) -gt 0) {
          $output.Write($buffer, 0, $read)
          $output.Flush()
          Clear-Stalled $offset
          if (($budget -gt 0) -and ($clock.Elapsed.TotalSeconds -gt $budget)) { return 28 }
        }
        return 0
      } finally { $output.Dispose() }
    } finally { $response.Close() }
  }
  $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  # curl.exe runs as a child process polled once a second, so progress clears the stalled marker
  # while the download is still running.
  function Save-Part([string]$uri, [string[]]$limits, [int]$budget) {
    if ($curl) {
      $start = Get-PartSize
      $curlArgs = @('--fail', '--location', '--silent', '--show-error') + $limits + @('--output', $part)
      if ($start -gt 0) { $curlArgs += @('--continue-at', '-') }
      $info = New-Object System.Diagnostics.ProcessStartInfo
      $info.FileName = $curl.Path
      $info.Arguments = (($curlArgs + @($uri)) | ForEach-Object { '"' + $_ + '"' }) -join ' '
      $info.UseShellExecute = $false
      $process = [System.Diagnostics.Process]::Start($info)
      while (-not $process.WaitForExit(1000)) { Clear-Stalled $start }
      $process.WaitForExit()
      $code = $process.ExitCode
      if (@(2, 35, 60) -notcontains $code) { return $code }
    }
    return (Save-PartDirect $uri $budget)
  }

  # GitHub goes first but must prove itself fast; the domestic mirror then gets a patient download.
  # When the last start was killed while one source sent nothing, this start tries the other source
  # first, so the two alternate until one delivers.
  $names = @($env:MC_ENGINE_SOURCES -split '\s+' | Where-Object { $_ })
  if (($env:MC_ENGINE_DEFAULT_SOURCES -eq '1') -and (Test-Path -LiteralPath $stalled)) {
    if ((Get-Content -LiteralPath $stalled -Raw).Trim() -eq 'GitHub') { $names = @('mirror', 'github') }
  }
  $sources = @()
  foreach ($name in $names) {
    if ($name -eq 'github') { $sources += @{ Name = 'GitHub'; Url = $env:MC_ENGINE_GITHUB_URL; Budget = 60; Limits = @('--connect-timeout', '5', '--speed-limit', '204800', '--speed-time', '8', '--max-time', '60') } }
    elseif ($name -eq 'mirror') { $sources += @{ Name = 'mirror'; Url = $env:MC_ENGINE_MIRROR_URL; Budget = 0; Limits = @('--connect-timeout', '15', '--speed-limit', '51200', '--speed-time', '30') } }
  }

  # Rounds repeat while they make progress. When no source can continue the partial file, it is
  # started over: at once if every source ignored the byte range, otherwise after three such
  # rounds (counted across starts, so a mirror that is briefly down does not cost the progress).
  $ready = Test-Part
  $restarted = $false
  for ($round = 0; (-not $ready) -and ($round -lt 3); $round++) {
    $before = Get-PartSize
    $refused = 0
    foreach ($source in $sources) {
      $sourceBefore = Get-PartSize
      Set-Content -LiteralPath $stalled -Value $source.Name
      $code = 1
      try { $code = Save-Part ($source.Url + '/' + $archive + '.zip') $source.Limits $source.Budget }
      catch { [Console]::Error.WriteLine('MediaClaw Agent: engine download from ' + $source.Name + ' failed (' + $_.Exception.Message + '); progress kept.') }
      if (((Get-PartSize) -gt 0) -and (-not (Test-Archive))) {
        [Console]::Error.WriteLine('MediaClaw Agent: ' + $source.Name + ' did not return the engine archive (perhaps a proxy error page); discarded.')
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $part
      } elseif ((Get-PartSize) -gt $sourceBefore) {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $stalled
      }
      if ($code -eq 33) { $refused++ }
      $ready = Test-Part
      if ($ready) { break }
      if ($code -ne 0) { [Console]::Error.WriteLine('MediaClaw Agent: engine download from ' + $source.Name + ' incomplete (code ' + $code + '); progress kept.') }
    }
    if ($ready) { break }
    if ((Get-PartSize) -gt $before) { Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $stalls; continue }
    if (($refused -gt 0) -and (-not $restarted)) {
      Add-Content -LiteralPath $stalls -Value 'x'
      if (($refused -eq $sources.Count) -or (@(Get-Content -LiteralPath $stalls).Count -ge 3)) {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $part, $stalls
        $restarted = $true
        $round--
        continue
      }
    }
    break
  }
  if (-not $ready) { exit 1 }

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  New-Item -ItemType Directory -Force -Path $engineDir | Out-Null
  $incoming = Join-Path $engineDir ('bun.' + [Guid]::NewGuid().ToString('N') + '.exe')
  $zip = [System.IO.Compression.ZipFile]::OpenRead($part)
  try {
    $item = $zip.GetEntry($entry)
    if (-not $item) { throw ('the engine archive has no ' + $entry) }
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($item, $incoming, $true)
  } finally { $zip.Dispose() }
  # A verified archive that cannot run here must not be installed.
  $reported = ((& $incoming --version) | Out-String).Trim()
  if ($reported -ne $version) { Remove-Item -Force -LiteralPath $incoming; throw ('the engine cannot run on this PC (reported ' + $reported + ')') }
  for ($attempt = 1; ; $attempt++) {
    try { Move-Item -Force -LiteralPath $incoming -Destination $bun; break }
    catch { if ($attempt -ge 10) { throw }; Start-Sleep -Milliseconds 500 }
  }
  Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $part, $stalls, $stalled
  exit 0
} catch {
  [Console]::Error.WriteLine('MediaClaw Agent: engine setup failed: ' + $_.Exception.Message)
  exit 1
} finally {
  $lock.Dispose()
  Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $lockPath
}
