param(
    [string]$ConfigPath = (Join-Path (Split-Path -Parent $PSScriptRoot) 'config.json'),
    [string]$NodePath = ''
)

$ErrorActionPreference = 'Stop'

if (-not $NodePath) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) {
        throw '未在 PATH 中找到 Node.js 24+，请安装 Node.js 24 或通过 -NodePath 显式指定路径。'
    }
    $NodePath = $cmd.Source
}

$nodeVer = (& $NodePath -v).Trim()
$major = [int](($nodeVer -replace '^v', '').Split('.')[0])
if ($major -lt 24) {
    throw "需要 Node.js 24+，但 '$NodePath' 当前版本为 $nodeVer。请升级或通过 -NodePath 指定 Node 24+。"
}

$ConfigPath = [System.IO.Path]::GetFullPath($ConfigPath)
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "未找到配置文件：$ConfigPath"
}

$rootDir = Split-Path -Parent $PSScriptRoot
$cliEntry = Join-Path $rootDir 'dist\cli.mjs'
if (-not (Test-Path -LiteralPath $cliEntry)) {
    throw "缺少构建产物 $cliEntry，请先运行 npm run build（或使用官方发布包）。"
}

$config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding utf8 | ConvertFrom-Json
$stateDir = $config.stateDir
if (-not $stateDir) {
    $stateDir = './state'
}
if (-not [System.IO.Path]::IsPathRooted($stateDir)) {
    $stateDir = Join-Path (Split-Path -Parent $ConfigPath) $stateDir
}
$stateDir = [System.IO.Path]::GetFullPath($stateDir)
New-Item -Path $stateDir -ItemType Directory -Force | Out-Null

# 前台交互启动（直接输出到当前控制台，不加 --log-file 避免控制台空白假死）。
# 如需无窗口后台常驻与开机自启，请使用 `t3-qqbot service install` 或 `scripts\install-windows-task.ps1`。
$env:NODE_NO_WARNINGS = '1'
& $NodePath $cliEntry start --supervise --config $ConfigPath
exit $LASTEXITCODE
