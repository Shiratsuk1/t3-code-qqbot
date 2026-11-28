param(
    [string]$TaskName = 'T3 Code QQBot',
    [string]$ConfigPath = (Join-Path (Split-Path -Parent $PSScriptRoot) 'config.json'),
    [string]$NodePath = ''
)

$ErrorActionPreference = 'Stop'

if (-not $NodePath) {
    $cmd = Get-Command node -ErrorAction Stop
    $NodePath = $cmd.Source
}

$nodeVer = (& $NodePath -v).Trim()
$major = [int](($nodeVer -replace '^v', '').Split('.')[0])
if ($major -lt 24) {
    throw "需要 Node.js 24+，但 '$NodePath' 当前版本为 $nodeVer。请通过 -NodePath 指定 Node 24+。"
}

$ConfigPath = [System.IO.Path]::GetFullPath($ConfigPath)
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "未找到配置文件：$ConfigPath"
}

$rootDir = Split-Path -Parent $PSScriptRoot
$cliEntry = Join-Path $rootDir 'dist\cli.mjs'
if (-not (Test-Path -LiteralPath $cliEntry)) {
    throw "缺少构建产物 $cliEntry，请先构建或解压官方发布包。"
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

$logPath = Join-Path $stateDir 'service.log'
$launcherPath = Join-Path $stateDir 'run-service.vbs'
$legacyPs1Path = Join-Path $stateDir 'run-service.ps1'
$workDir = Split-Path -Parent $ConfigPath

# 检查路径中是否含成对 %VAR%（WScript.Shell.Run 会展开环境变量，可能导致启动失败）
$pathChecks = [ordered]@{
    NodePath   = $NodePath
    CliEntry   = $cliEntry
    ConfigPath = $ConfigPath
    WorkDir    = $workDir
    LogPath    = $logPath
}
foreach ($entry in $pathChecks.GetEnumerator()) {
    $envMatches = [regex]::Matches($entry.Value, '%[^%\\/\r\n]+%')
    if ($envMatches.Count -gt 0) {
        $found = ($envMatches | ForEach-Object { $_.Value } | Select-Object -Unique) -join ', '
        Write-Warning "路径 $($entry.Key)（$($entry.Value)）包含环境变量样式片段（$found）。Windows WScript.Shell.Run 会展开 %VAR%，可能导致后台启动失败，建议移至不含 '%' 的目录。"
    }
}

# 重装前先停止已有计划任务，并安全清理旧守护进程（跳过当前进程及其全部祖先 PID 链）
$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

$targets = @($ConfigPath, $launcherPath, $legacyPs1Path)
$daemonPattern = '(?i)(?:^|[\s"''\\/])(?:bridge(?:\.(?:m?js|ts))?|gateway(?:\.(?:m?js|ts))?|start|run-service\.vbs|run-service\.ps1)(?:$|[\s"''])'
$allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$parentMap = @{}
foreach ($p in $allProcs) {
    $parentMap[[int]$p.ProcessId] = [int]$p.ParentProcessId
}
$skipPids = New-Object 'System.Collections.Generic.HashSet[int]'
$cur = [int]$PID
$depth = 0
while ($cur -gt 0 -and $depth -lt 32 -and $skipPids.Add($cur)) {
    if ($parentMap.ContainsKey($cur)) { $cur = $parentMap[$cur] } else { break }
    $depth++
}
$allProcs |
    Where-Object {
        $_.Name -in @('wscript.exe', 'node.exe', 'powershell.exe', 'pwsh.exe') -and
        $_.CommandLine -and
        (-not $skipPids.Contains([int]$_.ProcessId)) -and
        ($_.CommandLine -match $daemonPattern)
    } |
    Where-Object {
        foreach ($needle in $targets) {
            if ($needle -and $_.CommandLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                return $true
            }
        }
        return $false
    } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

function Escape-VbsString([string]$Value) {
    return '"' + ($Value -replace '"', '""') + '"'
}

$vbsContent = @(
    'Option Explicit',
    'Dim sh, nodePath, cliEntry, configPath, logPath, cmd, exitCode',
    'Set sh = CreateObject("WScript.Shell")',
    ("sh.CurrentDirectory = " + (Escape-VbsString $workDir)),
    'sh.Environment("Process")("NODE_NO_WARNINGS") = "1"',
    ("nodePath = " + (Escape-VbsString $NodePath)),
    ("cliEntry = " + (Escape-VbsString $cliEntry)),
    ("configPath = " + (Escape-VbsString $ConfigPath)),
    ("logPath = " + (Escape-VbsString $logPath)),
    'cmd = """" & nodePath & """ """ & cliEntry & """ start --supervise --config """ & configPath & """ --log-file """ & logPath & """"',
    'exitCode = sh.Run(cmd, 0, True)',
    'WScript.Quit exitCode',
    ''
) -join "`r`n"

$utf16LeBom = New-Object System.Text.UnicodeEncoding($false, $true)
[System.IO.File]::WriteAllText($launcherPath, $vbsContent, $utf16LeBom)
if (Test-Path -LiteralPath $legacyPs1Path) {
    Remove-Item -LiteralPath $legacyPs1Path -Force -ErrorAction SilentlyContinue
}

# 使用 GUI 子系统 wscript.exe 而非 CUI powershell.exe，确保 Windows 10/11（含 Windows Terminal）彻底零窗口。
$wscriptExe = Join-Path $env:WINDIR 'System32\wscript.exe'
$action = New-ScheduledTaskAction `
    -Execute $wscriptExe `
    -Argument "//B //Nologo `"$launcherPath`"" `
    -WorkingDirectory $workDir

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Description 'T3 Code QQBot Bridge & Official WebSocket Gateway' `
    -Force | Out-Null

Write-Host "已注册无窗口 Windows 计划任务 '$TaskName'（Node $nodeVer，wscript 启动器：$launcherPath）。"
Write-Host "日志将写入 $logPath、state\bridge.log 与 state\gateway.log。"
Write-Host "立即启动命令：Start-ScheduledTask -TaskName '$TaskName'"
