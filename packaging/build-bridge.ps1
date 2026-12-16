$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$busRoot = Join-Path $projectRoot 'bus'
$tauriRoot = Join-Path $projectRoot 'desktop\src-tauri'
$resourceRoot = Join-Path $tauriRoot 'resources\bridge'
$workRoot = Join-Path $tauriRoot 'target\pyinstaller'
$distRoot = Join-Path $workRoot 'dist'
$entryPoint = Join-Path $PSScriptRoot 'bridge_entry.py'
$builtBridge = Join-Path $distRoot 'benchcat-bridge'
$resourceRoot = [System.IO.Path]::GetFullPath($resourceRoot)
$expectedResourceParent = [System.IO.Path]::GetFullPath((Join-Path $tauriRoot 'resources'))
if (-not $resourceRoot.StartsWith("$expectedResourceParent\", [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to clean a path outside the project resource directory: $resourceRoot"
}

if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    throw 'Python 3.11 or newer is required to build the bridge.'
}

python -c "import PyInstaller; from importlib.metadata import version; assert version('pysoem') == '1.1.13'"
if ($LASTEXITCODE -ne 0) {
    throw 'PyInstaller is missing or pysoem is not version 1.1.13. Run: python -m pip install -e ".[dev]"'
}

$cargo = Get-Command cargo -ErrorAction SilentlyContinue
$cargoPath = if ($cargo) { $cargo.Source } else { Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe' }
if (-not (Test-Path -LiteralPath $cargoPath)) {
    throw 'Rust toolchain (cargo) is required to build benchcat-bus.'
}
& $cargoPath build --release --manifest-path (Join-Path $busRoot 'Cargo.toml')
if ($LASTEXITCODE -ne 0) {
    throw "Rust bus build failed with exit code $LASTEXITCODE."
}
$busExecutable = Join-Path $busRoot 'target\release\benchcat-bus.exe'
if (-not (Test-Path -LiteralPath $busExecutable)) {
    throw "Rust bus executable was not produced: $busExecutable"
}

New-Item -ItemType Directory -Force -Path $workRoot, $distRoot | Out-Null

python -m PyInstaller `
    --noconfirm `
    --clean `
    --onedir `
    --name benchcat-bridge `
    --distpath $distRoot `
    --workpath (Join-Path $workRoot 'work') `
    --specpath $workRoot `
    --paths (Join-Path $projectRoot 'src') `
    --collect-data ethercat_debug_tool `
    --hidden-import pysoem `
    $entryPoint

if ($LASTEXITCODE -ne 0) {
    throw "Python bridge build failed with exit code $LASTEXITCODE."
}

if (Test-Path -LiteralPath $resourceRoot) {
    Remove-Item -LiteralPath $resourceRoot -Recurse -Force
}
Copy-Item -LiteralPath $builtBridge -Destination $resourceRoot -Recurse
Copy-Item -LiteralPath $busExecutable -Destination (Join-Path $resourceRoot 'benchcat-bus.exe')
New-Item -ItemType File -Force -Path (Join-Path $resourceRoot '.gitkeep') | Out-Null
Write-Host "Bridge onedir resource: $resourceRoot" -ForegroundColor Green
