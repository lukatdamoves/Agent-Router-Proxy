#Requires -Version 5.1
# Agent Router Proxy - GUI (API key + Start/Stop + optional tray)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProxyJs = Join-Path $AppDir "proxy.mjs"
$ConfigPath = Join-Path $AppDir "config.txt"
$StateDir = Join-Path $env:LOCALAPPDATA "agent-router-proxy"
$PidFile = Join-Path $StateDir "proxy.pid"
$LogFile = Join-Path $StateDir "proxy.log"
$HostBind = "127.0.0.1"
$PortBind = 18989
$HealthUrl = "http://${HostBind}:${PortBind}/health"
$DefaultBaseUrl = "https://agentrouter.org"
$script:ReallyExit = $false
$script:IsInTray = $false
$script:AppIcon = $null

function Ensure-StateDir {
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
}

function Read-Config {
  $cfg = @{
    ApiKey         = ""
    BaseUrl        = $DefaultBaseUrl
    MinimizeToTray = $true
  }
  if (-not (Test-Path -LiteralPath $ConfigPath)) { return $cfg }
  foreach ($line in Get-Content -LiteralPath $ConfigPath -ErrorAction SilentlyContinue) {
    $t = if ($null -eq $line) { "" } else { $line.Trim() }
    if (-not $t -or $t.StartsWith("#") -or $t -notmatch "=") { continue }
    $parts = $t -split "=", 2
    $k = $parts[0].Trim()
    $v = $parts[1].Trim()
    if ($k -eq "AGENTROUTER_API_KEY") { $cfg.ApiKey = $v }
    elseif ($k -eq "AGENTROUTER_BASE_URL" -and $v) { $cfg.BaseUrl = $v }
    elseif ($k -eq "MINIMIZE_TO_TRAY") {
      $cfg.MinimizeToTray = ($v -eq "1" -or $v -eq "true" -or $v -eq "yes")
    }
  }
  return $cfg
}

function Save-Config([string]$apiKey, [string]$baseUrl, [bool]$minimizeToTray) {
  if ([string]::IsNullOrWhiteSpace($baseUrl)) { $baseUrl = $DefaultBaseUrl }
  $trayVal = if ($minimizeToTray) { "1" } else { "0" }
  $lines = @(
    "# Auto-saved by Agent Router Proxy. Do not commit this file."
    "AGENTROUTER_API_KEY=$apiKey"
    "AGENTROUTER_BASE_URL=$baseUrl"
    "MINIMIZE_TO_TRAY=$trayVal"
  )
  Set-Content -LiteralPath $ConfigPath -Value $lines -Encoding ascii
}

function Test-Health {
  try {
    $r = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -eq 200 -and $r.Content -match '"ok"\s*:\s*true'), $r.Content
  } catch {
    return $false, $null
  }
}

function Get-ListenerPids {
  $pids = @()
  try {
    foreach ($c in (Get-NetTCPConnection -LocalPort $PortBind -State Listen -ErrorAction SilentlyContinue)) {
      if ($c.OwningProcess -and $pids -notcontains [int]$c.OwningProcess) {
        $pids += [int]$c.OwningProcess
      }
    }
  } catch {
    $lines = netstat -ano -p tcp 2>$null | Select-String ":${PortBind}\s+.*LISTENING"
    foreach ($line in $lines) {
      $tok = ($line.ToString() -split '\s+') | Where-Object { $_ -ne "" }
      $id = [int]$tok[-1]
      if ($id -gt 0 -and $pids -notcontains $id) { $pids += $id }
    }
  }
  return $pids
}

function Get-Status {
  $ok, $body = Test-Health
  $listeners = @(Get-ListenerPids)
  $stored = $null
  if (Test-Path $PidFile) {
    $raw = (Get-Content -LiteralPath $PidFile -Raw -ErrorAction SilentlyContinue).Trim()
    if ($raw -match '^\d+$') {
      try {
        $null = Get-Process -Id ([int]$raw) -ErrorAction Stop
        $stored = [int]$raw
      } catch {
        Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
      }
    }
  }
  $running = $ok -or ($listeners.Count -gt 0) -or ($null -ne $stored)
  $pidOut = $null
  if ($null -ne $stored) { $pidOut = $stored }
  elseif ($listeners.Count -gt 0) { $pidOut = $listeners[0] }
  return [pscustomobject]@{
    Running = $running
    Healthy = $ok
    Body    = $body
    Pid     = $pidOut
  }
}

function Write-WorkerScript([string]$path) {
  $lines = @(
    '$ErrorActionPreference = "Stop"'
    ('$configTxt = "{0}"' -f ($ConfigPath -replace '\\', '\\' -replace '"', '`"'))
    ('$proxy = "{0}"' -f ($ProxyJs -replace '\\', '\\' -replace '"', '`"'))
    ('$logFile = "{0}"' -f ($LogFile -replace '\\', '\\' -replace '"', '`"'))
    '$nodeBin = (Get-Command node).Source'
    'foreach ($line in Get-Content -LiteralPath $configTxt) {'
    '  $t = $line.Trim()'
    '  if (-not $t -or $t.StartsWith("#") -or $t -notmatch "=") { continue }'
    '  $p = $t -split "=", 2'
    '  Set-Item -Path ("Env:" + $p[0].Trim()) -Value $p[1].Trim()'
    '}'
    ('$env:HOST = "{0}"' -f $HostBind)
    ('$env:PORT = "{0}"' -f $PortBind)
    ('if (-not $env:AGENTROUTER_BASE_URL) {{ $env:AGENTROUTER_BASE_URL = "{0}" }}' -f $DefaultBaseUrl)
    'if (-not $env:AGENTROUTER_API_KEY) { throw "API key missing in config.txt" }'
    '"Started $(Get-Date -Format o)" | Set-Content -LiteralPath $logFile -Encoding utf8'
    '& $nodeBin $proxy *>> $logFile'
  )
  Set-Content -LiteralPath $path -Value $lines -Encoding ascii
}

function Start-Proxy([string]$apiKey) {
  if (-not (Test-Path -LiteralPath $ProxyJs)) {
    throw "proxy.mjs not found next to the app."
  }
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) {
    throw "Node.js not found. Install Node 18+ from https://nodejs.org"
  }
  $st = Get-Status
  if ($st.Healthy) { return "Already running (PID $($st.Pid))." }
  if ($st.Running) {
    throw "Port $PortBind is busy but not healthy. Click Stop, then Start."
  }
  if ([string]::IsNullOrWhiteSpace($apiKey) -or $apiKey -eq "paste-your-key-here") {
    throw "Enter your AgentRouter API key first."
  }

  $cfg = Read-Config
  $baseUrl = if ($cfg.BaseUrl) { $cfg.BaseUrl } else { $DefaultBaseUrl }
  Save-Config $apiKey $baseUrl $chkTray.Checked
  Ensure-StateDir

  $worker = Join-Path $StateDir "run-worker.ps1"
  Write-WorkerScript $worker

  if (Test-Path $LogFile) {
    Remove-Item -LiteralPath $LogFile -Force -ErrorAction SilentlyContinue
  }

  $proc = Start-Process -FilePath "powershell.exe" -ArgumentList @(
    "-NoProfile"
    "-ExecutionPolicy"
    "Bypass"
    "-WindowStyle"
    "Hidden"
    "-File"
    $worker
  ) -WindowStyle Hidden -PassThru

  $proc.Id | Set-Content -LiteralPath $PidFile -Encoding ascii

  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 150
    if ($proc.HasExited) {
      Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
      $tail = ""
      if (Test-Path $LogFile) { $tail = Get-Content $LogFile -Raw }
      throw "Proxy exited immediately.`n$tail"
    }
    $ok, $body = Test-Health
    if ($ok) { return "Started (PID $($proc.Id)). $body" }
  }
  throw "Started but health check timed out. See log:`n$LogFile"
}

function Stop-Proxy {
  $stopped = @()
  if (Test-Path $PidFile) {
    $raw = (Get-Content -LiteralPath $PidFile -Raw -ErrorAction SilentlyContinue).Trim()
    if ($raw -match '^\d+$') {
      $id = [int]$raw
      try {
        Get-CimInstance Win32_Process -Filter "ParentProcessId=$id" -ErrorAction SilentlyContinue | ForEach-Object {
          try {
            Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop
            $stopped += $_.ProcessId
          } catch {}
        }
        Stop-Process -Id $id -Force -ErrorAction Stop
        $stopped += $id
      } catch {}
    }
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
  }
  foreach ($id in Get-ListenerPids) {
    try {
      Stop-Process -Id $id -Force -ErrorAction Stop
      if ($stopped -notcontains $id) { $stopped += $id }
    } catch {}
  }
  try {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
      if ($_.CommandLine -and $_.CommandLine -like "*proxy.mjs*") {
        try {
          Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop
          if ($stopped -notcontains $_.ProcessId) { $stopped += $_.ProcessId }
        } catch {}
      }
    }
  } catch {}

  Start-Sleep -Milliseconds 350
  $st = Get-Status
  if ($st.Running) { throw "Could not fully stop. Port $PortBind may still be in use." }
  if ($stopped.Count -eq 0) { return "Already stopped." }
  return "Stopped."
}

# ---- GUI ----
$form = New-Object System.Windows.Forms.Form
$form.Text = "Agent Router Proxy"
$form.Size = New-Object System.Drawing.Size(440, 280)
$form.StartPosition = "CenterScreen"
$form.FormBorderStyle = "FixedSingle"
$form.MaximizeBox = $false
$form.MinimizeBox = $true
$form.Font = New-Object System.Drawing.Font("Segoe UI", 9)
$form.ShowInTaskbar = $true

$lblTitle = New-Object System.Windows.Forms.Label
$lblTitle.Text = "Agent Router Proxy"
$lblTitle.Font = New-Object System.Drawing.Font("Segoe UI", 12, [System.Drawing.FontStyle]::Bold)
$lblTitle.Location = New-Object System.Drawing.Point(16, 14)
$lblTitle.Size = New-Object System.Drawing.Size(400, 24)

$lblKey = New-Object System.Windows.Forms.Label
$lblKey.Text = "API Key"
$lblKey.Location = New-Object System.Drawing.Point(16, 52)
$lblKey.Size = New-Object System.Drawing.Size(60, 20)

$txtKey = New-Object System.Windows.Forms.TextBox
$txtKey.Location = New-Object System.Drawing.Point(80, 48)
$txtKey.Size = New-Object System.Drawing.Size(280, 24)
$txtKey.UseSystemPasswordChar = $true

$chkShow = New-Object System.Windows.Forms.CheckBox
$chkShow.Text = "Show"
$chkShow.Location = New-Object System.Drawing.Point(368, 50)
$chkShow.Size = New-Object System.Drawing.Size(55, 20)
$chkShow.Add_CheckedChanged({
  $txtKey.UseSystemPasswordChar = -not $chkShow.Checked
})

$btnStart = New-Object System.Windows.Forms.Button
$btnStart.Text = "Start"
$btnStart.Location = New-Object System.Drawing.Point(80, 90)
$btnStart.Size = New-Object System.Drawing.Size(120, 36)

$btnStop = New-Object System.Windows.Forms.Button
$btnStop.Text = "Stop"
$btnStop.Location = New-Object System.Drawing.Point(220, 90)
$btnStop.Size = New-Object System.Drawing.Size(120, 36)

$chkTray = New-Object System.Windows.Forms.CheckBox
$chkTray.Text = "Minimize to system tray (hidden icons)"
$chkTray.Location = New-Object System.Drawing.Point(80, 136)
$chkTray.Size = New-Object System.Drawing.Size(300, 22)
$chkTray.Checked = $true

$lblStatus = New-Object System.Windows.Forms.Label
$lblStatus.Location = New-Object System.Drawing.Point(16, 170)
$lblStatus.Size = New-Object System.Drawing.Size(400, 56)
$lblStatus.Text = "Loading..."

$form.Controls.AddRange(@(
  $lblTitle, $lblKey, $txtKey, $chkShow,
  $btnStart, $btnStop, $chkTray, $lblStatus
))

# ---- System tray (persistent icon; Windows drops shared SystemIcons easily) ----
function New-AppIcon {
  # Own a real Icon handle so the tray icon does not vanish
  $bmp = New-Object System.Drawing.Bitmap 16, 16
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::FromArgb(0, 0, 0, 0))
  $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 0, 120, 215))
  $g.FillEllipse($brush, 1, 1, 14, 14)
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White, 1.5)
  $g.DrawEllipse($pen, 4, 4, 8, 8)
  $brush.Dispose()
  $pen.Dispose()
  $g.Dispose()
  $hIcon = $bmp.GetHicon()
  $tmp = [System.Drawing.Icon]::FromHandle($hIcon)
  $owned = [System.Drawing.Icon]$tmp.Clone()
  $tmp.Dispose()
  $bmp.Dispose()
  return $owned
}

$script:AppIcon = New-AppIcon

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $script:AppIcon
$tray.Text = "Agent Router Proxy"
$tray.Visible = $false

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miShow = $menu.Items.Add("Show window")
$miStart = $menu.Items.Add("Start proxy")
$miStop = $menu.Items.Add("Stop proxy")
$null = $menu.Items.Add("-")
$miExit = $menu.Items.Add("Exit")
$tray.ContextMenuStrip = $menu

function Get-TrayTipText {
  $st = Get-Status
  # NotifyIcon.Text max ~63 chars on Windows
  if ($st.Healthy) { return "ARP: Running :18989" }
  if ($st.Running) { return "ARP: Unhealthy" }
  return "ARP: Stopped"
}

function Ensure-TrayIcon {
  # Re-assert icon so Windows does not drop it after hide/balloon
  try {
    if ($null -eq $tray.Icon -and $null -ne $script:AppIcon) {
      $tray.Icon = $script:AppIcon
    }
    if ($script:IsInTray -or $chkTray.Checked) {
      if (-not $tray.Visible) { $tray.Visible = $true }
      $tray.Text = Get-TrayTipText
    }
  } catch {}
}

function Hide-ToTray {
  $script:IsInTray = $true
  $form.ShowInTaskbar = $false
  # Prefer Visible=false over Hide() for tray stability
  $form.Visible = $false
  Ensure-TrayIcon
  $tray.Visible = $true
  $tray.Text = Get-TrayTipText
  # One short balloon, then re-show icon (balloon can make some builds drop it)
  try {
    $tray.BalloonTipTitle = "Agent Router Proxy"
    $tray.BalloonTipText = "In the tray (^ by the clock). Right-click for menu."
    $tray.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Info
    $tray.ShowBalloonTip(1500)
  } catch {}
  # Re-assert after balloon
  $tray.Visible = $false
  $tray.Icon = $script:AppIcon
  $tray.Visible = $true
  $tray.Text = Get-TrayTipText
}

function Show-FromTray {
  $script:IsInTray = $false
  $form.ShowInTaskbar = $true
  $form.Visible = $true
  $form.WindowState = [System.Windows.Forms.FormWindowState]::Normal
  $form.Show()
  $form.Activate()
  $form.BringToFront()
  if ($chkTray.Checked) {
    Ensure-TrayIcon
  } else {
    $tray.Visible = $false
  }
}

function Exit-App {
  $script:ReallyExit = $true
  $script:IsInTray = $false
  Auto-SaveAll
  try {
    $tray.Visible = $false
    $tray.Dispose()
  } catch {}
  try {
    if ($script:AppIcon) { $script:AppIcon.Dispose() }
  } catch {}
  $form.Close()
}

function Refresh-Ui {
  $st = Get-Status
  if ($st.Healthy) {
    $lblStatus.ForeColor = [System.Drawing.Color]::ForestGreen
    $lblStatus.Text = "Running on http://${HostBind}:${PortBind}`nKilo: http://${HostBind}:${PortBind}/v1  key=local-proxy"
    $btnStart.Enabled = $false
    $btnStop.Enabled = $true
    $miStart.Enabled = $false
    $miStop.Enabled = $true
  } elseif ($st.Running) {
    $lblStatus.ForeColor = [System.Drawing.Color]::DarkOrange
    $lblStatus.Text = "Port in use but not healthy. Click Stop, then Start."
    $btnStart.Enabled = $false
    $btnStop.Enabled = $true
    $miStart.Enabled = $false
    $miStop.Enabled = $true
  } else {
    $lblStatus.ForeColor = [System.Drawing.Color]::DimGray
    $lblStatus.Text = "Stopped. Enter API key, then Start."
    $btnStart.Enabled = $true
    $btnStop.Enabled = $false
    $miStart.Enabled = $true
    $miStop.Enabled = $false
  }
  Ensure-TrayIcon
}

function Auto-SaveAll {
  $key = $txtKey.Text.Trim()
  $cfg = Read-Config
  $base = if ($cfg.BaseUrl) { $cfg.BaseUrl } else { $DefaultBaseUrl }
  # Always save tray preference; save key if present
  if (-not $key) { $key = $cfg.ApiKey }
  Save-Config $key $base $chkTray.Checked
}

$txtKey.Add_Leave({ Auto-SaveAll })

$chkTray.Add_CheckedChanged({
  Auto-SaveAll
  if ($chkTray.Checked) {
    Ensure-TrayIcon
    $tray.Visible = $true
  } else {
    if (-not $script:IsInTray) { $tray.Visible = $false }
  }
})

$btnStart.Add_Click({
  try {
    $form.Cursor = [System.Windows.Forms.Cursors]::WaitCursor
    $key = $txtKey.Text.Trim()
    Auto-SaveAll
    $msg = Start-Proxy $key
    $lblStatus.ForeColor = [System.Drawing.Color]::ForestGreen
    $lblStatus.Text = $msg
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      $form, $_.Exception.Message, "Start failed",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  } finally {
    $form.Cursor = [System.Windows.Forms.Cursors]::Default
    Refresh-Ui
  }
})

$btnStop.Add_Click({
  try {
    $form.Cursor = [System.Windows.Forms.Cursors]::WaitCursor
    $msg = Stop-Proxy
    $lblStatus.Text = $msg
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      $form, $_.Exception.Message, "Stop failed",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  } finally {
    $form.Cursor = [System.Windows.Forms.Cursors]::Default
    Refresh-Ui
  }
})

$miShow.Add_Click({ Show-FromTray })
$miStart.Add_Click({
  try {
    $null = Start-Proxy $txtKey.Text.Trim()
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      $_.Exception.Message, "Start failed",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  }
  Refresh-Ui
})
$miStop.Add_Click({
  try { $null = Stop-Proxy } catch {
    [System.Windows.Forms.MessageBox]::Show(
      $_.Exception.Message, "Stop failed",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  }
  Refresh-Ui
})
$miExit.Add_Click({ Exit-App })

$tray.Add_DoubleClick({ Show-FromTray })
$tray.Add_MouseClick({
  param($sender, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Show-FromTray
  }
})

# X button / Alt+F4: hide to tray if option on
$form.Add_FormClosing({
  param($sender, $e)
  Auto-SaveAll
  if (-not $script:ReallyExit -and $chkTray.Checked) {
    $e.Cancel = $true
    Hide-ToTray
  } else {
    $tray.Visible = $false
    $tray.Dispose()
  }
})

# Minimize button -> tray when option on
$form.Add_Resize({
  if ($chkTray.Checked -and $form.WindowState -eq [System.Windows.Forms.FormWindowState]::Minimized) {
    Hide-ToTray
    $form.WindowState = [System.Windows.Forms.FormWindowState]::Normal
  }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.Add_Tick({
  Refresh-Ui
  # Keep tray icon alive while hidden (Windows sometimes drops it)
  if ($script:IsInTray) {
    Ensure-TrayIcon
  }
})

$form.Add_Shown({
  $cfg = Read-Config
  if ($cfg.ApiKey) { $txtKey.Text = $cfg.ApiKey }
  $chkTray.Checked = [bool]$cfg.MinimizeToTray
  if ($chkTray.Checked) {
    $tray.Icon = $script:AppIcon
    $tray.Visible = $true
    Ensure-TrayIcon
  }
  Refresh-Ui
  $timer.Start()
})

$form.Add_FormClosed({
  $timer.Stop()
  $timer.Dispose()
  try {
    $tray.Visible = $false
    $tray.Dispose()
  } catch {}
})

# Application.Run keeps the message loop healthy for NotifyIcon
[System.Windows.Forms.Application]::Run($form)
