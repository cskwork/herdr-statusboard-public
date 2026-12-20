# herdr-statusboard 설치 (Windows): 실행 파일을 %USERPROFILE%\.local\bin에 복사하고
# 하단 에이전트 관제 패널(mods\statusboard-agents), 에이전트 보드(mods\agent-board), 상황판 창(mods\statusboard)을 Herdr 앱 폴더에 복사한다. install.sh와 같은 일을 한다.
#   powershell -ExecutionPolicy Bypass -File install.ps1              설치·업데이트
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall   실행 파일과 관리 중인 패널을 지운다 (설정 파일은 남긴다)
#   $env:PREFIX = 'D:\tools'                                          D:\tools\bin에 설치
# 실행 파일은 이 폴더(릴리스 zip), target\release(Windows에서 빌드), target\x86_64-pc-windows-msvc\release(교차 빌드)
# 순서로 찾는다. 없고 cargo가 있으면 'cargo build --release --locked'로 빌드한다.
# Snippets(snippets\)는 bash 설치기라 Windows에서는 설치하지 않는다.
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'

$Root = $PSScriptRoot
$BinDir = if ($env:PREFIX) { Join-Path $env:PREFIX 'bin' } else { Join-Path $env:USERPROFILE '.local\bin' }
$Exe = Join-Path $BinDir 'herdr-statusboard.exe'
$OldCmd = Join-Path $BinDir 'herdr-statusboard.cmd'
$HerdrHome = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $env:USERPROFILE '.config\herdr-app' }
$Mods = @('statusboard-agents', 'agent-board', 'statusboard')
$MarkerName = '.herdr-statusboard-managed'

function Fail([string]$Message) {
  [Console]::Error.WriteLine($Message)
  exit 1
}

function Test-Link([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  return $null -ne $item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
}

# 예전 Python 상황판(v0.5.0 공개본)을 실행하던 래퍼만 옮긴다. 남겨 두면 PATH에서 헷갈린다.
function Move-OldCmd {
  if (-not (Test-Path -LiteralPath $OldCmd)) { return }
  $text = Get-Content -LiteralPath $OldCmd -Raw
  if ($text -match 'factoryboard\.py|herdr-statusboard-public\\bin|lib\\factoryboard') {
    $backup = "$OldCmd.bak"
    Move-Item -LiteralPath $OldCmd -Destination $backup -Force
    Write-Output "예전 상황판 실행 파일을 옮겼습니다: $OldCmd -> $backup"
  } else {
    Fail "관리 대상이 아닌 파일이 있습니다: $OldCmd (직접 확인 후 옮기세요)"
  }
}

if ($Uninstall) {
  if (Test-Path -LiteralPath $Exe) {
    # 켜져 있는 상황판이 쓰는 exe는 지울 수 없지만 이름은 바꿀 수 있다. 남은 .old는 상황판을 끈 뒤 지운다.
    Remove-Item -LiteralPath "$Exe.old" -Force -ErrorAction SilentlyContinue
    Move-Item -LiteralPath $Exe -Destination "$Exe.old" -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "$Exe.old" -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $Exe) { Write-Output "참고: 켜져 있는 상황판을 모두 끈 뒤 다시 실행하세요: $Exe" }
    else {
      if (Test-Path -LiteralPath "$Exe.old") { Write-Output "참고: 켜져 있는 상황판을 끈 뒤 $Exe.old 를 지우세요." }
      Write-Output "지웠습니다: $Exe"
    }
  }
  else { Write-Output "실행 파일이 없습니다: $Exe" }
  foreach ($mod in $Mods) {
    $ModDst = Join-Path $HerdrHome "mods\$mod"
    if ((Test-Path -LiteralPath $ModDst) -and -not (Test-Link $ModDst) -and (Test-Path -LiteralPath (Join-Path $ModDst $MarkerName))) {
      Remove-Item -LiteralPath $ModDst -Recurse -Force
      Write-Output "지웠습니다: $ModDst"
    }
  }
  exit 0
}

$TargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $Root 'target' }
$candidates = @(
  (Join-Path $Root 'herdr-statusboard.exe'),
  (Join-Path $TargetDir 'release\herdr-statusboard.exe'),
  (Join-Path $TargetDir 'x86_64-pc-windows-msvc\release\herdr-statusboard.exe')
)
$Source = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $Source) {
  if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    Fail "herdr-statusboard.exe가 없고 빌드할 cargo도 없습니다. 릴리스의 Windows zip을 풀어서 그 안의 install.ps1을 실행하세요."
  }
  Push-Location $Root
  try { cargo build --release --locked; if ($LASTEXITCODE -ne 0) { Fail "빌드에 실패했습니다." } }
  finally { Pop-Location }
  $Source = $candidates[1]
}

foreach ($mod in $Mods) {
  $ModSrc = Join-Path $Root "mods\$mod"
  $ModDst = Join-Path $HerdrHome "mods\$mod"
  if ((Test-Path -LiteralPath $ModSrc) -and ((Test-Link $ModDst) -or ((Test-Path -LiteralPath $ModDst) -and -not (Test-Path -LiteralPath (Join-Path $ModDst $MarkerName))))) {
    Fail "관리 대상이 아닌 패널 경로가 이미 있습니다: $ModDst (직접 확인 후 옮기세요)"
  }
}

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
Move-OldCmd
# 실행 중인 상황판이 쓰는 exe는 덮어쓸 수 없지만 이름은 바꿀 수 있다. 바꾼 파일은 다음 설치 때 지운다.
Remove-Item -LiteralPath "$Exe.old" -Force -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $Exe) { Move-Item -LiteralPath $Exe -Destination "$Exe.old" -Force }
Copy-Item -LiteralPath $Source -Destination $Exe
Remove-Item -LiteralPath "$Exe.old" -Force -ErrorAction SilentlyContinue
Write-Output "설치했습니다: $Exe ($(& $Exe version))"

foreach ($mod in $Mods) {
  $ModSrc = Join-Path $Root "mods\$mod"
  $ModDst = Join-Path $HerdrHome "mods\$mod"
  if (-not (Test-Path -LiteralPath $ModSrc)) { continue }
  New-Item -ItemType Directory -Force -Path $ModDst | Out-Null
  Copy-Item -LiteralPath (Join-Path $ModSrc 'mod.json') -Destination (Join-Path $ModDst 'mod.json') -Force
  Copy-Item -LiteralPath (Join-Path $ModSrc 'main.js') -Destination (Join-Path $ModDst 'main.js') -Force
  Get-ChildItem -LiteralPath $ModSrc -Filter '*.svg' -File | Copy-Item -Destination $ModDst -Force
  New-Item -ItemType File -Force -Path (Join-Path $ModDst $MarkerName) | Out-Null
  Write-Output "설치했습니다: $ModDst"
}

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (($userPath -split ';') -contains $BinDir) -and -not (($env:Path -split ';') -contains $BinDir)) {
  Write-Output "주의: $BinDir 가 PATH에 없습니다."
}
Write-Output "다음: herdr-statusboard init  ->  설정 수정  ->  herdr-statusboard up"
