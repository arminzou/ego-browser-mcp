param(
  [string]$HostAddress = '127.0.0.1',
  [int]$Port = 47831,
  [string]$SshTarget = '',
  [int]$RemotePort = 0,
  [string]$EgoServerName = '',
  [string]$LogFile = (Join-Path $env:LOCALAPPDATA 'ego-browser-mcp\desktop.log'),
  [int]$CheckIntervalSeconds = 5
)

$ErrorActionPreference = 'Stop'

# Not a Mandatory parameter: its prompt would wait forever in a hidden window.
if (-not $SshTarget) {
  throw 'Pass -SshTarget: the SSH host to open the tunnel to, such as user@agent-host.'
}

if ($RemotePort -le 0) {
  $RemotePort = $Port
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$workerScript = Join-Path $repoRoot 'dist\bin\worker.js'
if (-not (Test-Path $workerScript)) {
  throw "Worker entrypoint not found: $workerScript. Run 'npm run build' first."
}

$egoDir = Join-Path $env:USERPROFILE '.local\share\ego\active_version_dir'
if ((Test-Path $egoDir) -and ($env:PATH -notlike "*$egoDir*")) {
  $env:PATH = "$egoDir;$env:PATH"
}

if ((Test-Path 'C:\Program Files\nodejs') -and ($env:PATH -notlike '*C:\Program Files\nodejs*')) {
  $env:PATH = "C:\Program Files\nodejs;$env:PATH"
}

$nodeBin = (Get-Command node -ErrorAction Stop).Source
$sshBin = (Get-Command ssh -ErrorAction Stop).Source

$logDir = Split-Path -Parent $LogFile
if ($logDir) {
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
}

function Write-Log([string]$Message) {
  $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  Add-Content -Path $LogFile -Value "[$ts] $Message" -Encoding UTF8
}

$workerArgs = @($workerScript, '--host', $HostAddress, '--port', "$Port")
if ($EgoServerName) {
  $workerArgs += @('--ego-server-name', $EgoServerName)
}

$tunnelArgs = @(
  '-N',
  '-o', 'BatchMode=yes',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
  '-R', "127.0.0.1:${RemotePort}:${HostAddress}:${Port}",
  $SshTarget
)

function Start-Child([string]$Label, [string]$FilePath, [string[]]$ArgumentList) {
  $proc = Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -WindowStyle Hidden -PassThru
  Write-Log "Started $Label (PID $($proc.Id))"
  return @{
    Label = $Label
    Proc = $proc
    StartedAt = Get-Date
    Backoff = 5
  }
}

Write-Log "Supervisor starting (worker=${HostAddress}:${Port}, tunnel=${SshTarget}:127.0.0.1:${RemotePort})"

$worker = $null
$tunnel = $null

try {
  while ($true) {
    if ($null -eq $worker -or $worker.Proc.HasExited) {
      if ($null -ne $worker) {
        $uptime = ((Get-Date) - $worker.StartedAt).TotalSeconds
        $delay = if ($uptime -ge 60) { 5 } else { [Math]::Min($worker.Backoff * 2, 30) }
        Write-Log "Worker exited (code $($worker.Proc.ExitCode), uptime $([int]$uptime)s); restarting in ${delay}s"
        Start-Sleep -Seconds $delay
        $worker = Start-Child 'worker' $nodeBin $workerArgs
        $worker.Backoff = $delay
      } else {
        $worker = Start-Child 'worker' $nodeBin $workerArgs
      }
    }

    if ($null -eq $tunnel -or $tunnel.Proc.HasExited) {
      if ($null -ne $tunnel) {
        $uptime = ((Get-Date) - $tunnel.StartedAt).TotalSeconds
        $delay = if ($uptime -ge 60) { 5 } else { [Math]::Min($tunnel.Backoff * 2, 30) }
        Write-Log "Tunnel exited (code $($tunnel.Proc.ExitCode), uptime $([int]$uptime)s); restarting in ${delay}s"
        Start-Sleep -Seconds $delay
        $tunnel = Start-Child 'tunnel' $sshBin $tunnelArgs
        $tunnel.Backoff = $delay
      } else {
        $tunnel = Start-Child 'tunnel' $sshBin $tunnelArgs
      }
    }

    Start-Sleep -Seconds $CheckIntervalSeconds
  }
} finally {
  foreach ($child in @($tunnel, $worker)) {
    if ($null -ne $child -and -not $child.Proc.HasExited) {
      Stop-Process -Id $child.Proc.Id -Force -ErrorAction SilentlyContinue
      Write-Log "Stopped $($child.Label) (PID $($child.Proc.Id))"
    }
  }
}
