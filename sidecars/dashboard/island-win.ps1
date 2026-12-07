Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Net.Http
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class PulseWin32 {
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@

$bridgeUrl = $env:AGY_PULSE_ISLAND_URL
$bridgeToken = $env:AGY_PULSE_ISLAND_TOKEN
$parentPid = 0
[int]::TryParse($env:AGY_PULSE_ISLAND_PARENT_PID, [ref]$parentPid) | Out-Null
$dataDir = if ($env:AGY_PULSE_DATA_DIR) { $env:AGY_PULSE_DATA_DIR } else { Join-Path $env:USERPROFILE ".agy-pulse" }
$posPath = Join-Path $dataDir "island-pos.json"
$hostOnly = $env:AGY_PULSE_ISLAND_HOST_ONLY -ne "0"
$script:locale = if ($env:AGY_PULSE_LOCALE -eq "zh") { "zh" } else { "en" }

if (-not $bridgeUrl -or -not $bridgeToken) { exit 0 }

$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ResizeMode="NoResize"
        Width="296" SizeToContent="Height">
  <Border x:Name="Card" Margin="6" CornerRadius="17" Background="#D9141720" BorderBrush="#30FFFFFF" BorderThickness="1">
    <Border.Effect>
      <DropShadowEffect BlurRadius="14" ShadowDepth="4" Opacity="0.45" Color="#000000"/>
    </Border.Effect>
    <StackPanel>
      <Grid Margin="11,7,11,7">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <Ellipse x:Name="Dot" Width="7" Height="7" Fill="#34D399" VerticalAlignment="Center" Margin="0,0,6,0"/>
        <TextBlock x:Name="TxtCtx" Grid.Column="1" Text="--" Foreground="#F3F4F6" FontFamily="Consolas" FontSize="12" FontWeight="SemiBold" VerticalAlignment="Center"/>
        <Border Grid.Column="2" Background="#1AFFFFFF" CornerRadius="8" Padding="5,1" Margin="6,0,0,0" VerticalAlignment="Center">
          <TextBlock x:Name="TxtPct" Text="0%" Foreground="#D1D5DB" FontFamily="Consolas" FontSize="10.5"/>
        </Border>
        <TextBlock x:Name="TxtHit" Grid.Column="4" Text="--" Foreground="#34D399" FontFamily="Consolas" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center" Margin="0,0,6,0"/>
        <Border x:Name="TtlPill" Grid.Column="5" Background="#2434D399" CornerRadius="8" Padding="6,1.5" VerticalAlignment="Center">
          <TextBlock x:Name="TxtTtl" Text="--" Foreground="#34D399" FontFamily="Consolas" FontSize="10.5" FontWeight="SemiBold"/>
        </Border>
      </Grid>
      <StackPanel x:Name="DetailPanel" Visibility="Collapsed" Margin="11,0,11,9">
        <Border Height="1" Background="#1FFFFFFF" Margin="0,0,0,6"/>
        <Grid Margin="0,0,0,5">
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <TextBlock x:Name="TxtTitle" Text="agy-pulse" Foreground="#E5E7EB" FontSize="11.5" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
          <TextBlock x:Name="TxtCost" Grid.Column="1" Text="≈ $0.00" Foreground="#9CA3AF" FontFamily="Consolas" FontSize="10" Margin="6,0,0,0"/>
        </Grid>
        <Grid Height="3" Margin="0,0,0,5">
          <Border CornerRadius="1.5" Background="#1AFFFFFF"/>
          <Border x:Name="BarFill" CornerRadius="1.5" Background="#34D399" HorizontalAlignment="Left" Width="12"/>
        </Grid>
        <Grid>
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <TextBlock x:Name="TxtTurn" Text="Waiting for turns" Foreground="#9CA3AF" FontFamily="Consolas" FontSize="10.5"/>
          <TextBlock x:Name="TxtSaved" Grid.Column="1" Text="Saved 0" Foreground="#34D399" FontFamily="Consolas" FontSize="10.5"/>
        </Grid>
      </StackPanel>
    </StackPanel>
  </Border>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader ([xml]$xaml)
$win = [Windows.Markup.XamlReader]::Load($reader)

$card = $win.FindName("Card")
$dot = $win.FindName("Dot")
$txtCtx = $win.FindName("TxtCtx")
$txtPct = $win.FindName("TxtPct")
$txtHit = $win.FindName("TxtHit")
$txtTtl = $win.FindName("TxtTtl")
$ttlPill = $win.FindName("TtlPill")
$detail = $win.FindName("DetailPanel")
$txtTitle = $win.FindName("TxtTitle")
$txtCost = $win.FindName("TxtCost")
$barFill = $win.FindName("BarFill")
$txtTurn = $win.FindName("TxtTurn")
$txtSaved = $win.FindName("TxtSaved")

$script:lastStatus = $null
$http = New-Object System.Net.Http.HttpClient
$http.Timeout = [TimeSpan]::FromSeconds(3)
$http.DefaultRequestHeaders.Add("X-Pulse-Token", $bridgeToken)

function Is-Zh() { return $script:locale -eq "zh" }

function Format-Tok([double]$n) {
  if ($n -ge 1000000) { return ("{0:0.0}M" -f ($n / 1000000.0)) }
  if ($n -ge 1000) { return ("{0:0.1}k" -f ($n / 1000.0)) }
  return [string][int]$n
}

function Format-Usd([double]$n) {
  if ($n -le 0) { return '$0.00' }
  if ($n -lt 0.01) { return ('$' + ("{0:0.000}" -f $n)) }
  if ($n -lt 100) { return ('$' + ("{0:0.00}" -f $n)) }
  return ('$' + ("{0:0.0}" -f $n))
}

function Format-Sec([int]$s) {
  if ($s -le 0) { if (Is-Zh) { return "已冷" } else { return "Cold" } }
  $m = [math]::Floor($s / 60)
  $r = $s % 60
  if ($m -gt 0) { return ("{0}m{1:00}s" -f $m, $r) }
  return ("{0}s" -f $r)
}

function Invoke-IslandAction([string]$action, $extra = @{}) {
  try {
    $payload = @{ action = $action }
    foreach ($k in $extra.Keys) { $payload[$k] = $extra[$k] }
    $json = $payload | ConvertTo-Json -Compress
    $content = New-Object System.Net.Http.StringContent($json, [Text.Encoding]::UTF8, "application/json")
    $null = $http.PostAsync("$bridgeUrl/api/island", $content).GetAwaiter().GetResult()
  } catch {}
}

# Position restore
$wa = [System.Windows.SystemParameters]::WorkArea
$win.Left = [math]::Round($wa.Left + ($wa.Width - $win.Width) / 2)
$win.Top = $wa.Top + 14
if (Test-Path $posPath) {
  try {
    $saved = Get-Content $posPath -Raw | ConvertFrom-Json
    if ($null -ne $saved.left -and $null -ne $saved.top) {
      $win.Left = [math]::Max($wa.Left + 8, [math]::Min($wa.Right - $win.Width - 8, [double]$saved.left))
      $win.Top = [math]::Max($wa.Top + 8, [math]::Min($wa.Bottom - 60, [double]$saved.top))
    }
  } catch {}
}

# Drag + Hover
$win.Add_MouseLeftButtonDown({
  try {
    $win.DragMove()
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    @{ left = $win.Left; top = $win.Top } | ConvertTo-Json | Set-Content -Path $posPath -Encoding UTF8
  } catch {}
})
$win.Add_MouseEnter({
  $detail.Visibility = "Visible"
  $card.CornerRadius = "14"
})
$win.Add_MouseLeave({
  $detail.Visibility = "Collapsed"
  $card.CornerRadius = "17"
})

# Context menu
$menu = New-Object System.Windows.Controls.ContextMenu
$miSessions = New-Object System.Windows.Controls.MenuItem
$miSessions.Header = "Switch session"
$miSessions.Visibility = "Collapsed"
$miHost = New-Object System.Windows.Controls.MenuItem
$miHost.Header = "Antigravity only"
$miHost.IsCheckable = $true
$miHost.IsChecked = $hostOnly
$miHost.Add_Click({
  $script:hostOnly = [bool]$miHost.IsChecked
  Invoke-IslandAction "setHostOnly" @{ value = $script:hostOnly }
})
$miLang = New-Object System.Windows.Controls.MenuItem
$miLang.Header = "Language: 中文"
$miLang.Add_Click({
  $nextLoc = if (Is-Zh) { "en" } else { "zh" }
  $script:locale = $nextLoc
  Invoke-IslandAction "setLocale" @{ value = $nextLoc }
})
$miClose = New-Object System.Windows.Controls.MenuItem
$miClose.Header = "Close floating island"
$miClose.Add_Click({
  Invoke-IslandAction "dismiss"
  $win.Close()
})
[void]$menu.Items.Add($miSessions)
[void]$menu.Items.Add($miHost)
[void]$menu.Items.Add($miLang)
[void]$menu.Items.Add((New-Object System.Windows.Controls.Separator))
[void]$menu.Items.Add($miClose)
$win.ContextMenu = $menu

$bc = [System.Windows.Media.BrushConverter]::new()
$brushJade = $bc.ConvertFromString("#34D399")
$brushAmber = $bc.ConvertFromString("#FBBF24")
$brushHigh = $bc.ConvertFromString("#E69A5C")
$brushHighLight = $bc.ConvertFromString("#B8652A")
$brushMuted = $bc.ConvertFromString("#9CA3AF")
$brushMutedLight = $bc.ConvertFromString("#64748B")
$brushJadeSoft = $bc.ConvertFromString("#2434D399")
$brushAmberSoft = $bc.ConvertFromString("#24FBBF24")
$brushMutedSoft = $bc.ConvertFromString("#1F9CA3AF")
$brushDarkBg = $bc.ConvertFromString("#D9141720")
$brushDarkBorder = $bc.ConvertFromString("#30FFFFFF")
$brushDarkText = $bc.ConvertFromString("#F3F4F6")
$brushDarkSub = $bc.ConvertFromString("#9CA3AF")
$brushLightBg = $bc.ConvertFromString("#E8F6F8FC")
$brushLightBorder = $bc.ConvertFromString("#30182030")
$brushLightText = $bc.ConvertFromString("#182030")
$brushLightSub = $bc.ConvertFromString("#526074")

function Test-HostVisible() {
  if (-not $script:hostOnly) { return $true }
  try {
    $hwnd = [PulseWin32]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) { return $true }
    $fgPid = [uint32]0
    [void][PulseWin32]::GetWindowThreadProcessId($hwnd, [ref]$fgPid)
    if ($fgPid -eq $PID) { return $true }
    $proc = Get-Process -Id $fgPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -match "antigravity") { return $true }
    return $false
  } catch { return $true }
}

$refreshBlock = {
  if ($parentPid -gt 1) {
    try { [void][System.Diagnostics.Process]::GetProcessById($parentPid) } catch { $win.Close(); return }
  }
  $shouldShow = Test-HostVisible
  if ($shouldShow -and $win.Visibility -ne "Visible") { $win.Visibility = "Visible" }
  elseif (-not $shouldShow -and $win.Visibility -eq "Visible") { $detail.Visibility = "Collapsed"; $win.Visibility = "Hidden"; return }
  try {
    $resp = $http.GetStringAsync("$bridgeUrl/api/status").GetAwaiter().GetResult()
    $st = $resp | ConvertFrom-Json
    $script:lastStatus = $st
    if ($st.locale -eq "zh" -or $st.locale -eq "en") { $script:locale = [string]$st.locale }
    if ($null -ne $st.island -and $null -ne $st.island.hostOnly) {
      $script:hostOnly = [bool]$st.island.hostOnly
      $miHost.IsChecked = $script:hostOnly
    }
    $isLight = ($st.themeMode -eq "light")
    $card.Background = if ($isLight) { $brushLightBg } else { $brushDarkBg }
    $card.BorderBrush = if ($isLight) { $brushLightBorder } else { $brushDarkBorder }
    $txtCtx.Foreground = if ($isLight) { $brushLightText } else { $brushDarkText }
    $txtTitle.Foreground = if ($isLight) { $brushLightText } else { $brushDarkText }
    $txtTurn.Foreground = if ($isLight) { $brushLightSub } else { $brushDarkSub }
    $txtCost.Foreground = if ($isLight) { $brushLightSub } else { $brushDarkSub }
    $zh = Is-Zh

    $txtCtx.Text = Format-Tok ([double]$st.currentContextTokens)
    $pct = [math]::Round([double]$st.usagePct)
    $txtPct.Text = "$pct%"
    $hitPct = [math]::Round([double]$st.weightedHitRate * 100)
    $txtHit.Text = if ([int]$st.turnCount -gt 0) { "$hitPct%" } else { "--" }
    $txtTtl.Text = if ([int]$st.turnCount -le 0) { if ($zh) { "待机" } else { "Idle" } } else { Format-Sec ([int]$st.ttlRemainingSec) }
    $txtTitle.Text = if ($st.workspaceName -and $st.title) { "$($st.workspaceName) / $($st.title)" } elseif ($st.title) { [string]$st.title } else { "agy-pulse" }
    $spentUsd = if ($st.cost) { [double]$st.cost.spentUsd } else { 0.0 }
    $savedUsd = if ($st.cost) { [double]$st.cost.savedTotalUsd } else { 0.0 }
    $txtCost.Text = "≈ $(Format-Usd $spentUsd)"
    $miSessions.Header = if ($zh) { "切换活跃会话" } else { "Switch session" }
    $miSessions.Items.Clear()
    if ($st.recentSessions -and $st.recentSessions.Count -ge 2) {
      $miSessions.Visibility = "Visible"
      foreach ($rs in ($st.recentSessions | Select-Object -First 3)) {
        $subItem = New-Object System.Windows.Controls.MenuItem
        $isCur = ([string]$rs.conversationId -eq [string]$st.conversationId)
        $rLabel = if ($rs.workspaceName -and $rs.title) { "$($rs.workspaceName) / $($rs.title)" } elseif ($rs.title) { [string]$rs.title } else { [string]$rs.conversationId }
        $subItem.Header = "$(if ($isCur) { '✓ ' } else { '' })$rLabel ($([math]::Round([double]$rs.usagePct))%)"
        $targetCid = [string]$rs.conversationId
        $subItem.Add_Click({ Invoke-IslandAction "selectConversation" @{ conversationId = $targetCid } }.GetNewClosure())
        [void]$miSessions.Items.Add($subItem)
      }
    } else {
      $miSessions.Visibility = "Collapsed"
    }
    $miHost.Header = if ($zh) { "仅在 Antigravity 内显示" } else { "Antigravity only" }
    $miLang.Header = if ($zh) { "语言：English" } else { "Language: 中文" }
    $miClose.Header = if ($zh) { "关闭本次悬浮条" } else { "Close floating island" }
    $barFill.Width = [math]::Max(4, [math]::Min(260, 260 * ($pct / 100.0)))
    $txtTurn.Text = if ([int]$st.turnCount -gt 0) {
      if ($zh) { "命中 $(Format-Tok ([double]$st.lastTurnCachedTokens)) / +$(Format-Tok ([double]$st.lastTurnUncachedTokens))" }
      else { "Hit $(Format-Tok ([double]$st.lastTurnCachedTokens)) / +$(Format-Tok ([double]$st.lastTurnUncachedTokens))" }
    } else {
      if ($zh) { "等待对话数据" } else { "Waiting for turns" }
    }
    $savedText = if ($savedUsd -gt 0) { Format-Usd $savedUsd } else { Format-Tok ([double]$st.savings.session.estSavedTokens) }
    $txtSaved.Text = if ($zh) { "省 $savedText" } else { "Saved $savedText" }

    $mutedInk = if ($isLight) { $brushMutedLight } else { $brushMuted }
    $highInk = if ($isLight) { $brushHighLight } else { $brushHigh }
    $isCold = ([int]$st.turnCount -le 0) -or ($st.ttlStatus -eq "expired") -or ($st.ttlStatus -eq "cold")
    $hasSample = if ($null -ne $st.hasCacheSample) { [bool]$st.hasCacheSample } else { [int]$st.turnCount -gt 0 }
    $wmBrush = if ($st.watermark -eq "critical") { $highInk } elseif ($st.watermark -eq "warn") { $brushAmber } else { $brushJade }
    $dot.Fill = if ($st.watermark -eq "critical") { $highInk } elseif ($st.watermark -eq "warn" -or $st.ttlStatus -eq "expiring") { $brushAmber } elseif ($isCold) { $mutedInk } else { $brushJade }
    $barFill.Background = $wmBrush
    $txtHit.Foreground = if ([int]$st.turnCount -le 0 -or -not $hasSample -or [double]$st.weightedHitRate -lt 0.7) { $mutedInk } elseif ([double]$st.weightedHitRate -lt 0.85) { $brushAmber } else { $brushJade }
    if ($isCold) {
      $txtTtl.Foreground = $mutedInk
      $ttlPill.Background = $brushMutedSoft
    } elseif ($st.ttlStatus -eq "expiring") {
      $txtTtl.Foreground = $brushAmber
      $ttlPill.Background = $brushAmberSoft
    } else {
      $txtTtl.Foreground = $brushJade
      $ttlPill.Background = $brushJadeSoft
    }
  } catch {}
}

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(1500)
$timer.Add_Tick($refreshBlock)
$win.Add_Loaded({ & $refreshBlock })
$timer.Start()

$win.ShowDialog() | Out-Null
$timer.Stop()
$http.Dispose()
