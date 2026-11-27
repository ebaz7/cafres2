param(
  [string]$AppDir = (Split-Path -Parent $PSScriptRoot),
  [string]$DataDir = $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "ArkaSystemServer" } else { Join-Path (Split-Path -Parent $PSScriptRoot) "data" }),
  [int]$PgPort = 5432,
  [int]$ServerPort = 4040,
  [switch]$Silent,
  [switch]$ConfigureLan = $true
)

$ErrorActionPreference = "Continue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Write-Log([string]$msg) {
  Write-Host "[Arka-PostgreSQL] $msg"
}

$PgRoot = Join-Path $DataDir "postgresql"
$PgBin = $null
$PgData = Join-Path $DataDir "pgdata"
$PgLog = Join-Path $DataDir "postgres.log"
$SchemaFile = Join-Path $PSScriptRoot "init-schema.sql"

New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

# 1. Locate bundled PostgreSQL binaries inside Server Installer OR existing Windows PostgreSQL installation
$CandidateBins = @(
  (Join-Path $AppDir "postgresql\bin"),
  (Join-Path $AppDir "resources\postgresql\bin"),
  (Join-Path $PSScriptRoot "..\postgresql\bin"),
  (Join-Path $PgRoot "bin"),
  "C:\Program Files\PostgreSQL\17\bin",
  "C:\Program Files\PostgreSQL\16\bin",
  "C:\Program Files\PostgreSQL\15\bin",
  "C:\Program Files\PostgreSQL\14\bin"
)

foreach ($cand in $CandidateBins) {
  if (Test-Path (Join-Path $cand "pg_ctl.exe")) {
    $PgBin = $cand
    break
  }
}

# 2. If not pre-bundled or pre-installed, automatically download & extract official portable PostgreSQL 16 binaries
if (-not $PgBin) {
  $ZipUrl = "https://get.enterprisedb.com/postgresql/postgresql-16.6-1-windows-x64-binaries.zip"
  $ZipDest = Join-Path $DataDir "postgresql-16-win-x64.zip"
  Write-Log "PostgreSQL binaries not found locally. Downloading portable PostgreSQL 16 Windows x64..."
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipDest -UseBasicParsing -TimeoutSec 300
    if (Test-Path $ZipDest) {
      Write-Log "Extracting portable PostgreSQL into $DataDir ..."
      Expand-Archive -Path $ZipDest -DestinationPath $DataDir -Force
      Remove-Item $ZipDest -Force -ErrorAction SilentlyContinue
      $ExtractedPgsql = Join-Path $DataDir "pgsql\bin"
      if (Test-Path (Join-Path $ExtractedPgsql "pg_ctl.exe")) {
        Move-Item -Path (Join-Path $DataDir "pgsql") -Destination $PgRoot -Force
        $PgBin = Join-Path $PgRoot "bin"
      }
    }
  } catch {
    Write-Log "Warning: Could not download portable PostgreSQL automatically: $($_.Exception.Message)"
  }
}

if (-not $PgBin -or -not (Test-Path (Join-Path $PgBin "pg_ctl.exe"))) {
  Write-Log "PostgreSQL binaries missing. Server will fall back cleanly until PostgreSQL is available."
  exit 0
}

Write-Log "Using PostgreSQL binaries at: $PgBin"
$InitDbExe = Join-Path $PgBin "initdb.exe"
$PgCtlExe = Join-Path $PgBin "pg_ctl.exe"
$PgIsReadyExe = Join-Path $PgBin "pg_isready.exe"
$PsqlExe = Join-Path $PgBin "psql.exe"

# 3. Initialize database cluster if missing
$PgVersionFile = Join-Path $PgData "PG_VERSION"
if (-not (Test-Path $PgVersionFile)) {
  Write-Log "Initializing new PostgreSQL UTF-8 cluster at $PgData ..."
  New-Item -ItemType Directory -Path $PgData -Force | Out-Null
  & $InitDbExe -D $PgData -U postgres -A trust -E UTF8 --no-locale | Out-Null

  $PgConf = Join-Path $PgData "postgresql.conf"
  if (Test-Path $PgConf) {
    Add-Content -Path $PgConf -Value "`r`nlisten_addresses = '127.0.0.1'`r`nport = $PgPort`r`nmax_connections = 100`r`n"
  }
}

# 4. Check if PostgreSQL is already accepting connections on PgPort; otherwise start it
$isReady = $false
if (Test-Path $PgIsReadyExe) {
  & $PgIsReadyExe -h 127.0.0.1 -p $PgPort -q
  if ($LASTEXITCODE -eq 0) { $isReady = $true }
}

if (-not $isReady) {
  Write-Log "Starting PostgreSQL server on 127.0.0.1:$PgPort ..."
  & $PgCtlExe -D $PgData -l $PgLog -o "-p $PgPort -h 127.0.0.1" -w start | Out-Null
}

# 5. Ensure database 'arka_pos' and schema exist
if (Test-Path $PsqlExe) {
  $dbCheck = & $PsqlExe -h 127.0.0.1 -p $PgPort -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='arka_pos'" 2>$null
  if ($dbCheck -ne "1") {
    Write-Log "Creating PostgreSQL database arka_pos..."
    & $PsqlExe -h 127.0.0.1 -p $PgPort -U postgres -d postgres -c "CREATE DATABASE arka_pos ENCODING 'UTF8';" | Out-Null
  }
  if (Test-Path $SchemaFile) {
    Write-Log "Applying Arka POS PostgreSQL schema..."
    & $PsqlExe -h 127.0.0.1 -p $PgPort -U postgres -d arka_pos -f $SchemaFile | Out-Null
  }
}

# 6. Configure Windows Firewall & LAN sharing (if elevated)
if ($ConfigureLan) {
  try {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if ($isAdmin) {
      Write-Log "Configuring Windows Firewall TCP Port $ServerPort for LAN sharing..."
      netsh advfirewall firewall delete rule name="Arka POS Server Port $ServerPort" >$null 2>&1
      netsh advfirewall firewall add rule name="Arka POS Server Port $ServerPort" dir=in action=allow protocol=TCP localport=$ServerPort profile=any >$null 2>&1
      netsh advfirewall firewall add rule name="Arka POS Server Port $ServerPort" dir=out action=allow protocol=TCP localport=$ServerPort profile=any >$null 2>&1
      Get-NetConnectionProfile | Where-Object { $_.NetworkCategory -ne 'DomainAuthenticated' } | Set-NetConnectionProfile -NetworkCategory Private -ErrorAction SilentlyContinue | Out-Null
    }
  } catch {}
}

Write-Log "PostgreSQL is ready: postgres://postgres@127.0.0.1:$PgPort/arka_pos"
exit 0
