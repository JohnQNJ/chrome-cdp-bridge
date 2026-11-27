<#
.SYNOPSIS
    启动 chrome-cdp-bridge 本地桥接服务（后台常驻）。

.DESCRIPTION
    1. 如果 8765 端口已在监听，直接提示并退出（避免重复启动）。
    2. 否则用 Start-Process 以隐藏窗口方式启动 node server.js。
    3. 标准输出/错误分别写入 server.log / server.err.log，便于排查。
    4. 等待 2 秒后再次检测端口，给出启动结果。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\start-bridge.ps1
#>

$ErrorActionPreference = 'Stop'

# 脚本所在目录（即项目根目录）
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $dir

# 已有实例在监听则不再启动
$existing = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "Bridge already listening on 127.0.0.1:8765 (PID $($existing.OwningProcess))."
    return
}

# 定位 node 可执行文件
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "node not found in PATH" }

# 以独立进程启动，脱离当前 shell，会话结束也不会被带走
Start-Process -FilePath $node -ArgumentList "server.js" -WorkingDirectory $dir -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $dir "server.log") `
    -RedirectStandardError  (Join-Path $dir "server.err.log")

# 等待端口就绪并确认
Start-Sleep -Seconds 2
$conn = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
if ($conn) {
    Write-Host "Bridge started on 127.0.0.1:8765 (PID $($conn.OwningProcess))."
} else {
    Write-Host "Bridge failed to start. Check server.err.log."
}
