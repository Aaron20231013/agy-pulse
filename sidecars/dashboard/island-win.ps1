Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Net.Http
Add-Type -AssemblyName System.Web.Extensions
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class PulseWin32 {
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
}
"@

$bridgeUrl = $env:AGY_PULSE_ISLAND_URL
$bridgeToken = $env:AGY_PULSE_ISLAND_TOKEN
$parentPid = 0
[int]::TryParse($env:AGY_PULSE_ISLAND_PARENT_PID, [ref]$parentPid) | Out-Null
$dataDir = if ($env:AGY_PULSE_DATA_DIR) { $env:AGY_PULSE_DATA_DIR } else { Join-Path $env:USERPROFILE ".agy-pulse" }
$posPath = Join-Path $dataDir "island-pos.json"
$cfgPath = Join-Path $dataDir "config.json"
$script:hostOnly = $env:AGY_PULSE_ISLAND_HOST_ONLY -ne "0"
$script:autoLaunch = $true
$script:themeMode = if ($env:AGY_PULSE_THEME_MODE) { [string]$env:AGY_PULSE_THEME_MODE } else { "dark" }
$script:locale = if ($env:AGY_PULSE_LOCALE -eq "zh") { "zh" } else { "en" }
$script:lastCfgTicks = 0L
$script:lastSessionsSig = ""
$script:lastRenderKey = ""

if (-not $bridgeUrl -or -not $bridgeToken) { exit 0 }
if ($bridgeUrl -notmatch '^http://(?:127\.0\.0\.1|localhost|\[::1\]):\d+$') { exit 0 }

# Single-instance mutex scoped by dataDir (wait briefly across host restarts for dying instance to release)
$sha = [System.Security.Cryptography.SHA256]::Create()
$hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($dataDir.ToLowerInvariant()))
$sha.Dispose()
$mutexKey = "Local\AgyPulseIsland_" + ([BitConverter]::ToString($hashBytes, 0, 8) -replace '-', '')
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($false, $mutexKey, [ref]$createdNew)
$hasMutex = $false
try {
  $hasMutex = $mutex.WaitOne(2500)
} catch [System.Threading.AbandonedMutexException] {
  $hasMutex = $true
}
if (-not $hasMutex) { $mutex.Dispose(); exit 0 }

$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ShowActivated="False" ResizeMode="NoResize"
        Width="286" SizeToContent="Height">
  <Border x:Name="Card" Margin="1" CornerRadius="17" Background="#D9141720" BorderBrush="#30FFFFFF" BorderThickness="1">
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
        <Border x:Name="PctPill" Grid.Column="2" Background="#1AFFFFFF" CornerRadius="8" Padding="5,1" Margin="6,0,0,0" VerticalAlignment="Center">
          <TextBlock x:Name="TxtPct" Text="0%" Foreground="#D1D5DB" FontFamily="Consolas" FontSize="10.5"/>
        </Border>
        <TextBlock x:Name="TxtHit" Grid.Column="4" Text="--" Foreground="#34D399" FontFamily="Consolas" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center" Margin="0,0,6,0"/>
        <Border x:Name="TtlPill" Grid.Column="5" Background="#2434D399" CornerRadius="8" Padding="6,1.5" VerticalAlignment="Center">
          <TextBlock x:Name="TxtTtl" Text="--" Foreground="#34D399" FontFamily="Consolas" FontSize="10.5" FontWeight="SemiBold"/>
        </Border>
      </Grid>
      <StackPanel x:Name="DetailPanel" Visibility="Collapsed" Margin="11,0,11,9">
        <Border x:Name="Divider" Height="1" Background="#1FFFFFFF" Margin="0,0,0,6"/>
        <Grid Margin="0,0,0,5">
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <TextBlock x:Name="TxtTitle" Text="agy-pulse" Foreground="#E5E7EB" FontSize="11.5" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
          <TextBlock x:Name="TxtCost" Grid.Column="1" Text="≈ $0.00" Foreground="#9CA3AF" FontFamily="Consolas" FontSize="10" Margin="6,0,0,0"/>
        </Grid>
        <Grid Height="3" Margin="0,0,0,5">
          <Border x:Name="BarTrack" CornerRadius="1.5" Background="#1AFFFFFF"/>
          <Border x:Name="BarFill" CornerRadius="1.5" Background="#34D399" HorizontalAlignment="Left" Width="0"/>
        </Grid>
        <Grid>
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <TextBlock x:Name="TxtTurn" Text="Waiting for turns" Foreground="#9CA3AF" FontFamily="Consolas" FontSize="10.5"/>
          <TextBlock x:Name="TxtSaved" Grid.Column="1" Text="Saved 0" Foreground="#34D399" FontFamily="Consolas" FontSize="10.5"/>
        </Grid>
        <Border x:Name="SessDivider" Height="1" Background="#1FFFFFFF" Margin="0,6,0,6" Visibility="Collapsed"/>
        <Grid x:Name="SessRow" Visibility="Collapsed">
          <Grid.ColumnDefinitions>
            <ColumnDefinition x:Name="SessCol0" Width="*"/>
            <ColumnDefinition x:Name="SessGap0" Width="4"/>
            <ColumnDefinition x:Name="SessCol1" Width="*"/>
            <ColumnDefinition x:Name="SessGap1" Width="4"/>
            <ColumnDefinition x:Name="SessCol2" Width="*"/>
          </Grid.ColumnDefinitions>
          <Border x:Name="Chip0" Grid.Column="0" CornerRadius="6" BorderThickness="1" Padding="5,2.5" Cursor="Hand" Visibility="Collapsed">
            <Grid>
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="Auto"/>
              </Grid.ColumnDefinitions>
              <TextBlock x:Name="ChipName0" FontSize="10" TextTrimming="CharacterEllipsis" VerticalAlignment="Center"/>
              <TextBlock x:Name="ChipPct0" Grid.Column="1" FontFamily="Consolas" FontSize="9.5" Margin="3,0,0,0" VerticalAlignment="Center"/>
            </Grid>
          </Border>
          <Border x:Name="Chip1" Grid.Column="2" CornerRadius="6" BorderThickness="1" Padding="5,2.5" Cursor="Hand" Visibility="Collapsed">
            <Grid>
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="Auto"/>
              </Grid.ColumnDefinitions>
              <TextBlock x:Name="ChipName1" FontSize="10" TextTrimming="CharacterEllipsis" VerticalAlignment="Center"/>
              <TextBlock x:Name="ChipPct1" Grid.Column="1" FontFamily="Consolas" FontSize="9.5" Margin="3,0,0,0" VerticalAlignment="Center"/>
            </Grid>
          </Border>
          <Border x:Name="Chip2" Grid.Column="4" CornerRadius="6" BorderThickness="1" Padding="5,2.5" Cursor="Hand" Visibility="Collapsed">
            <Grid>
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="Auto"/>
              </Grid.ColumnDefinitions>
              <TextBlock x:Name="ChipName2" FontSize="10" TextTrimming="CharacterEllipsis" VerticalAlignment="Center"/>
              <TextBlock x:Name="ChipPct2" Grid.Column="1" FontFamily="Consolas" FontSize="9.5" Margin="3,0,0,0" VerticalAlignment="Center"/>
            </Grid>
          </Border>
        </Grid>
      </StackPanel>
    </StackPanel>
  </Border>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader ([xml]$xaml)
$win = [Windows.Markup.XamlReader]::Load($reader)
$win.Add_SourceInitialized({
  try {
    $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
    $exStyle = [PulseWin32]::GetWindowLong($hwnd, -20)
    [void][PulseWin32]::SetWindowLong($hwnd, -20, ($exStyle -bor 0x08000000 -bor 0x00000080))
  } catch {}
})

$card = $win.FindName("Card")
$dot = $win.FindName("Dot")
$txtCtx = $win.FindName("TxtCtx")
$pctPill = $win.FindName("PctPill")
$txtPct = $win.FindName("TxtPct")
$txtHit = $win.FindName("TxtHit")
$txtTtl = $win.FindName("TxtTtl")
$ttlPill = $win.FindName("TtlPill")
$detail = $win.FindName("DetailPanel")
$divider = $win.FindName("Divider")
$txtTitle = $win.FindName("TxtTitle")
$txtCost = $win.FindName("TxtCost")
$barTrack = $win.FindName("BarTrack")
$barFill = $win.FindName("BarFill")
$txtTurn = $win.FindName("TxtTurn")
$txtSaved = $win.FindName("TxtSaved")
$sessDivider = $win.FindName("SessDivider")
$sessRow = $win.FindName("SessRow")
$sessCol2 = $win.FindName("SessCol2")
$sessGap1 = $win.FindName("SessGap1")
$sessChips = @(
  @{ Border = $win.FindName("Chip0"); Name = $win.FindName("ChipName0"); Pct = $win.FindName("ChipPct0") },
  @{ Border = $win.FindName("Chip1"); Name = $win.FindName("ChipName1"); Pct = $win.FindName("ChipPct1") },
  @{ Border = $win.FindName("Chip2"); Name = $win.FindName("ChipName2"); Pct = $win.FindName("ChipPct2") }
)
$glStar = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
$glZero = New-Object System.Windows.GridLength(0)
$glGap = New-Object System.Windows.GridLength(4)
foreach ($chip in $sessChips) {
  $chip.Border.Add_MouseLeftButtonDown({
    param($sender, $e)
    $e.Handled = $true
    $cid = [string]$sender.Tag
    if ($cid -and (-not $script:lastStatus -or $cid -ne [string]$script:lastStatus.conversationId)) {
      Invoke-IslandAction "selectConversation" @{ conversationId = $cid }
    }
  })
}

$script:lastStatus = $null
$inv = [System.Globalization.CultureInfo]::InvariantCulture
$jsonSer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$jsonSer.MaxJsonLength = 16777216
function Parse-Json([string]$raw) {
  if (-not $raw) { return $null }
  return $jsonSer.DeserializeObject($raw)
}
$http = New-Object System.Net.Http.HttpClient
$http.Timeout = [TimeSpan]::FromSeconds(3)
$http.DefaultRequestHeaders.Add("X-Pulse-Token", $bridgeToken)

function Is-Zh() { return $script:locale -eq "zh" }

function Resolve-IsLight([string]$mode) {
  if ($mode -eq "light") { return $true }
  if ($mode -eq "dark") { return $false }
  try {
    $v = Get-ItemPropertyValue -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" -Name "AppsUseLightTheme" -ErrorAction Stop
    return ([int]$v -eq 1)
  } catch { return $false }
}

function Format-Tok([double]$n) {
  if ($n -ge 1000000) { return [string]::Format($inv, "{0:0.00}M", $n / 1000000.0) }
  if ($n -ge 1000) { return [string]::Format($inv, "{0:0.0}k", $n / 1000.0) }
  return [string][int][math]::Round($n)
}

function Format-Usd([double]$n) {
  if ($n -le 0) { return '$0.00' }
  if ($n -lt 0.01) { return ('$' + [string]::Format($inv, "{0:0.000}", $n)) }
  if ($n -lt 100) { return ('$' + [string]::Format($inv, "{0:0.00}", $n)) }
  return ('$' + [string]::Format($inv, "{0:0.0}", $n))
}

function Format-Sec([int]$s) {
  if ($s -le 0) { if (Is-Zh) { return "已冷" } else { return "Cold" } }
  $m = [math]::Floor($s / 60)
  $r = $s % 60
  if ($m -gt 0) { return ("{0}m{1:00}s" -f $m, $r) }
  return ("{0}s" -f $r)
}

function Escape-MenuHeader([string]$s) {
  if (-not $s) { return "" }
  return $s.Replace("_", "__")
}

function Invoke-IslandAction([string]$action, $extra = @{}) {
  $content = $null
  $resp = $null
  try {
    $payload = @{ action = $action }
    foreach ($k in $extra.Keys) { $payload[$k] = $extra[$k] }
    $json = $payload | ConvertTo-Json -Compress
    $content = New-Object System.Net.Http.StringContent($json, [Text.Encoding]::UTF8, "application/json")
    $resp = $http.PostAsync("$bridgeUrl/api/island", $content).GetAwaiter().GetResult()
    if ($resp -and $resp.IsSuccessStatusCode) {
      $body = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      if ($body) {
        $parsed = Parse-Json $body
        if ($parsed -and $parsed.status) { Apply-Status $parsed.status }
      }
    }
  } catch {} finally {
    if ($resp) { $resp.Dispose() }
    if ($content) { $content.Dispose() }
  }
}

# Position restore (virtual screen aware for multi-monitor setups)
$wa = [System.Windows.SystemParameters]::WorkArea
$vLeft = [System.Windows.SystemParameters]::VirtualScreenLeft
$vTop = [System.Windows.SystemParameters]::VirtualScreenTop
$vRight = $vLeft + [System.Windows.SystemParameters]::VirtualScreenWidth
$vBottom = $vTop + [System.Windows.SystemParameters]::VirtualScreenHeight
$win.Left = [math]::Round($wa.Left + ($wa.Width - $win.Width) / 2)
$win.Top = $wa.Top + 14
if (Test-Path $posPath) {
  try {
    $saved = Parse-Json (Get-Content $posPath -Raw -Encoding UTF8)
    if ($null -ne $saved.left -and $null -ne $saved.top) {
      $win.Left = [math]::Max($vLeft + 8, [math]::Min($vRight - $win.Width - 8, [double]$saved.left))
      $win.Top = [math]::Max($vTop + 8, [math]::Min($vBottom - 60, [double]$saved.top))
    }
  } catch {}
}

$script:lastSavedLeft = $win.Left
$script:lastSavedTop = $win.Top

# Drag + Hover
$win.Add_MouseLeftButtonDown({
  try {
    $win.DragMove()
    if ([math]::Abs($win.Left - $script:lastSavedLeft) -ge 0.5 -or [math]::Abs($win.Top - $script:lastSavedTop) -ge 0.5) {
      $script:lastSavedLeft = $win.Left
      $script:lastSavedTop = $win.Top
      New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
      @{ left = $win.Left; top = $win.Top } | ConvertTo-Json | Set-Content -Path $posPath -Encoding UTF8
    }
  } catch {}
})
$win.Add_MouseEnter({
  $detail.Visibility = "Visible"
  $card.CornerRadius = "14"
})
$win.Add_MouseLeave({
  if (-not $menu.IsOpen) {
    $detail.Visibility = "Collapsed"
    $card.CornerRadius = "17"
  }
})

# Context menu
$menu = New-Object System.Windows.Controls.ContextMenu
$menu.Add_Closed({
  if (-not $win.IsMouseOver) {
    $detail.Visibility = "Collapsed"
    $card.CornerRadius = "17"
  }
})
$miSessions = New-Object System.Windows.Controls.MenuItem
$miSessions.Header = "Switch session"
$miSessions.Visibility = "Collapsed"
$miHost = New-Object System.Windows.Controls.MenuItem
$miHost.Header = "Antigravity only"
$miHost.IsCheckable = $true
$miHost.IsChecked = $script:hostOnly
$miHost.Add_Click({
  $script:hostOnly = [bool]$miHost.IsChecked
  Invoke-IslandAction "setHostOnly" @{ value = $script:hostOnly }
})
$miAuto = New-Object System.Windows.Controls.MenuItem
$miAuto.Header = "Auto-launch"
$miAuto.IsCheckable = $true
$miAuto.IsChecked = $script:autoLaunch
$miAuto.Add_Click({
  $script:autoLaunch = [bool]$miAuto.IsChecked
  Invoke-IslandAction "setAutoLaunch" @{ value = $script:autoLaunch }
})
$miTheme = New-Object System.Windows.Controls.MenuItem
$miTheme.Header = "Switch to light glass"
$miTheme.Add_Click({
  $nextTheme = if (Resolve-IsLight $script:themeMode) { "dark" } else { "light" }
  $script:themeMode = $nextTheme
  Invoke-IslandAction "setTheme" @{ value = $nextTheme }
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
  Invoke-IslandAction "dismiss" @{ selfDismiss = $true }
  $win.Close()
})
[void]$menu.Items.Add($miSessions)
[void]$menu.Items.Add($miHost)
[void]$menu.Items.Add($miAuto)
[void]$menu.Items.Add($miTheme)
[void]$menu.Items.Add($miLang)
[void]$menu.Items.Add((New-Object System.Windows.Controls.Separator))
[void]$menu.Items.Add($miClose)
$win.ContextMenu = $menu

$bc = [System.Windows.Media.BrushConverter]::new()
$brushJade = $bc.ConvertFromString("#34D399")
$brushJadeLight = $bc.ConvertFromString("#15805B")
$brushAmber = $bc.ConvertFromString("#FBBF24")
$brushAmberLight = $bc.ConvertFromString("#B07818")
$brushHigh = $bc.ConvertFromString("#E69A5C")
$brushHighLight = $bc.ConvertFromString("#B8652A")
$brushMuted = $bc.ConvertFromString("#9CA3AF")
$brushMutedLight = $bc.ConvertFromString("#64748B")
$brushJadeSoft = $bc.ConvertFromString("#2434D399")
$brushJadeSoftLight = $bc.ConvertFromString("#2215805B")
$brushAmberSoft = $bc.ConvertFromString("#24FBBF24")
$brushAmberSoftLight = $bc.ConvertFromString("#24B07818")
$brushMutedSoft = $bc.ConvertFromString("#1F9CA3AF")
$brushMutedSoftLight = $bc.ConvertFromString("#18182030")
$brushDarkBg = $bc.ConvertFromString("#D9141720")
$brushDarkBorder = $bc.ConvertFromString("#30FFFFFF")
$brushDarkPill = $bc.ConvertFromString("#1AFFFFFF")
$brushDarkDivider = $bc.ConvertFromString("#1FFFFFFF")
$brushDarkTrack = $bc.ConvertFromString("#1AFFFFFF")
$brushDarkText = $bc.ConvertFromString("#F3F4F6")
$brushDarkPctText = $bc.ConvertFromString("#D1D5DB")
$brushDarkSub = $bc.ConvertFromString("#9CA3AF")
$brushDarkChipBg = $bc.ConvertFromString("#12FFFFFF")
$brushLightBg = $bc.ConvertFromString("#EBF6F8FC")
$brushLightBorder = $bc.ConvertFromString("#30182030")
$brushLightPill = $bc.ConvertFromString("#14182030")
$brushLightDivider = $bc.ConvertFromString("#1C182030")
$brushLightTrack = $bc.ConvertFromString("#18182030")
$brushLightText = $bc.ConvertFromString("#182030")
$brushLightPctText = $bc.ConvertFromString("#334155")
$brushLightSub = $bc.ConvertFromString("#526074")
$brushLightChipBg = $bc.ConvertFromString("#0E182030")

function Sync-ConfigHostOnly() {
  try {
    if (-not (Test-Path $cfgPath)) { return }
    $ticks = (Get-Item $cfgPath).LastWriteTimeUtc.Ticks
    if ($ticks -ne $script:lastCfgTicks) {
      $script:lastCfgTicks = $ticks
      $cfgObj = Parse-Json (Get-Content $cfgPath -Raw -Encoding UTF8)
      if ($null -ne $cfgObj.islandHostOnly) {
        $script:hostOnly = [bool]$cfgObj.islandHostOnly
        $miHost.IsChecked = $script:hostOnly
      }
    }
  } catch {}
}

function Test-HostVisible() {
  if (-not $script:hostOnly) { return $true }
  try {
    $hwnd = [PulseWin32]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) { return $true }
    $fgPid = [uint32]0
    [void][PulseWin32]::GetWindowThreadProcessId($hwnd, [ref]$fgPid)
    if ($fgPid -eq $PID) { return $true }
    $proc = Get-Process -Id $fgPid -ErrorAction SilentlyContinue
    if ($proc) {
      $matched = $proc.ProcessName -match "antigravity"
      $proc.Dispose()
      return $matched
    }
    return $false
  } catch { return $true }
}

function Apply-Status($st) {
  if ($null -eq $st) { return }
  $script:lastStatus = $st
  if ($st.locale -eq "zh" -or $st.locale -eq "en") { $script:locale = [string]$st.locale }
  if ($null -ne $st.island) {
    if ($null -ne $st.island.hostOnly) {
      $script:hostOnly = [bool]$st.island.hostOnly
      $miHost.IsChecked = $script:hostOnly
    }
    if ($null -ne $st.island.autoLaunch) {
      $script:autoLaunch = [bool]$st.island.autoLaunch
      $miAuto.IsChecked = $script:autoLaunch
    }
  }
  if ($st.themeMode) { $script:themeMode = [string]$st.themeMode }
  $isLight = Resolve-IsLight $script:themeMode
  $zh = Is-Zh

  $ctxText = Format-Tok ([double]$st.currentContextTokens)
  $pct = [math]::Round([double]$st.usagePct)
  $pctPrefix = if ([bool]$st.windowExceeded -and [bool]$st.windowEstimated) { "~" } else { "" }
  $pctText = "$pctPrefix$pct%"
  $hasSample = if ($null -ne $st.hasCacheSample) { [bool]$st.hasCacheSample } else { [int]$st.turnCount -gt 0 }
  $hitPct = [math]::Round([double]$st.weightedHitRate * 100)
  $hitText = if ([int]$st.turnCount -gt 0 -and $hasSample) { "$hitPct%" } else { "--" }
  $ttlText = if ([int]$st.turnCount -le 0) { if ($zh) { "待机" } else { "Idle" } } else { Format-Sec ([int]$st.ttlRemainingSec) }
  $isForkTitle = [bool]$st.forkedFromConversationId
  $taggedTitle = if ($st.title) { if ($isForkTitle) { "[fork] $($st.title)" } else { [string]$st.title } } else { "" }
  $titleText = if ($st.workspaceName -and $taggedTitle) { "$($st.workspaceName) / $taggedTitle" } elseif ($taggedTitle) { $taggedTitle } elseif ($st.workspaceName) { if ($isForkTitle) { "$($st.workspaceName) / [fork]" } else { [string]$st.workspaceName } } else { "agy-pulse" }
  $spentUsd = if ($st.cost) { [double]$st.cost.spentUsd } else { 0.0 }
  $savedUsd = if ($st.cost) { [double]$st.cost.savedTotalUsd } else { 0.0 }
  $costText = "≈ $(Format-Usd $spentUsd)"
  $turnText = if ([int]$st.turnCount -gt 0) {
    if ($zh) { "命中 $(Format-Tok ([double]$st.lastTurnCachedTokens)) / +$(Format-Tok ([double]$st.lastTurnUncachedTokens))" }
    else { "Hit $(Format-Tok ([double]$st.lastTurnCachedTokens)) / +$(Format-Tok ([double]$st.lastTurnUncachedTokens))" }
  } else {
    if ($zh) { "等待对话数据" } else { "Waiting for turns" }
  }
  $savedRaw = if ($savedUsd -gt 0) { Format-Usd $savedUsd } else { Format-Tok ([double]$st.savings.session.estSavedTokens) }
  $savedText = if ($zh) { "省 $savedRaw" } else { "Saved $savedRaw" }

  $isCold = ([int]$st.turnCount -le 0) -or ($st.ttlStatus -eq "expired") -or ($st.ttlStatus -eq "cold")
  $effHit = [math]::Max([double]$st.weightedHitRate, [double]$st.weightedPrefixReuseRate)
  $hitToneKey = if ($st.hitTone) { [string]$st.hitTone } elseif ([int]$st.turnCount -le 0 -or -not $hasSample -or $effHit -lt 0.7) { "muted" } elseif ($effHit -lt 0.85) { "amber" } else { "jade" }
  $rawDotTone = if ($null -ne $st.dotTone) { [string]$st.dotTone } elseif ($st.watermark -eq "critical") { "critical" } elseif ($st.watermark -eq "warn" -or $st.ttlStatus -eq "expiring") { "warn" } elseif ($isCold) { "muted" } else { "" }
  $dotToneKey = if ($rawDotTone -eq "critical") { "high" } elseif ($rawDotTone -eq "warn") { "amber" } elseif ($rawDotTone -eq "muted") { "muted" } else { "jade" }

  $sessList = if ($st.recentSessions -and $st.recentSessions.Count -ge 2) { @($st.recentSessions | Select-Object -First 3) } else { @() }
  $sigParts = @($zh, [string]$st.conversationId)
  foreach ($rs in $sessList) { $sigParts += "$([string]$rs.conversationId):$([math]::Round([double]$rs.usagePct)):$(if ([bool]$rs.windowExceeded -and [bool]$rs.windowEstimated) { 1 } else { 0 }):$([string]$rs.title):$([string]$rs.workspaceName):$(if ($rs.isFork) { 1 } else { 0 })" }
  $sig = $sigParts -join "|"

  $renderKey = (@(
    $isLight, $script:locale, $script:hostOnly, $script:autoLaunch, $(if ($menu.IsOpen) { 1 } else { 0 }),
    [string]$st.conversationId, [string]$st.watermark, [string]$st.ttlStatus, $hitToneKey, $dotToneKey,
    $ctxText, $pctText, $hitText, $ttlText, $titleText, $costText, $turnText, $savedText, $sig
  ) -join "`t")
  if ($renderKey -eq $script:lastRenderKey) { return }
  $script:lastRenderKey = $renderKey

  $card.Background = if ($isLight) { $brushLightBg } else { $brushDarkBg }
  $card.BorderBrush = if ($isLight) { $brushLightBorder } else { $brushDarkBorder }
  $pctPill.Background = if ($isLight) { $brushLightPill } else { $brushDarkPill }
  $txtPct.Foreground = if ($isLight) { $brushLightPctText } else { $brushDarkPctText }
  $divider.Background = if ($isLight) { $brushLightDivider } else { $brushDarkDivider }
  $barTrack.Background = if ($isLight) { $brushLightTrack } else { $brushDarkTrack }
  $txtCtx.Foreground = if ($isLight) { $brushLightText } else { $brushDarkText }
  $txtTitle.Foreground = if ($isLight) { $brushLightText } else { $brushDarkText }
  $txtTurn.Foreground = if ($isLight) { $brushLightSub } else { $brushDarkSub }
  $txtCost.Foreground = if ($isLight) { $brushLightSub } else { $brushDarkSub }

  $txtCtx.Text = $ctxText
  $txtPct.Text = $pctText
  $txtHit.Text = $hitText
  $txtTtl.Text = $ttlText
  $txtTitle.Text = $titleText
  $txtCost.Text = $costText

  if (-not $menu.IsOpen) {
    $miSessions.Header = if ($zh) { "切换活跃会话" } else { "Switch session" }
    if ($sig -ne $script:lastSessionsSig) {
      $script:lastSessionsSig = $sig
      $miSessions.Items.Clear()
      if ($sessList.Count -ge 2) {
        $miSessions.Visibility = "Visible"
        $menuLabels = @()
        $menuCounts = @{}
        foreach ($rs in $sessList) {
          $rIsFork = [bool]$rs.isFork
          $rTitle = if ($rs.title) { if ($rIsFork) { "[fork] $($rs.title)" } else { [string]$rs.title } } else { "" }
          $rLbl = if ($rs.workspaceName -and $rTitle) { "$($rs.workspaceName) / $rTitle" } elseif ($rTitle) { $rTitle } elseif ($rs.workspaceName) { if ($rIsFork) { "$($rs.workspaceName) / [fork]" } else { [string]$rs.workspaceName } } else { [string]$rs.conversationId }
          $menuLabels += $rLbl
          $menuCounts[$rLbl] = [int]$menuCounts[$rLbl] + 1
        }
        for ($mi = 0; $mi -lt $sessList.Count; $mi++) {
          $rs = $sessList[$mi]
          $subItem = New-Object System.Windows.Controls.MenuItem
          $isCur = ([string]$rs.conversationId -eq [string]$st.conversationId)
          $rLabel = $menuLabels[$mi]
          if ([int]$menuCounts[$rLabel] -gt 1) {
            $rCid = [string]$rs.conversationId
            $rShort = if ($rCid.Length -ge 6) { $rCid.Substring(0, 6) } else { $rCid }
            if ($rShort) { $rLabel = "$rLabel [$rShort]" }
          }
          $rPctPrefix = if ([bool]$rs.windowExceeded -and [bool]$rs.windowEstimated) { "~" } else { "" }
          $subItem.Header = Escape-MenuHeader "$(if ($isCur) { '✓ ' } else { '' })$rLabel ($rPctPrefix$([math]::Round([double]$rs.usagePct))%)"
          $subItem.Tag = [string]$rs.conversationId
          $subItem.Add_Click({
            param($sender, $e)
            $cid = [string]$sender.Tag
            if ($cid) { Invoke-IslandAction "selectConversation" @{ conversationId = $cid } }
          })
          [void]$miSessions.Items.Add($subItem)
        }
      } else {
        $miSessions.Visibility = "Collapsed"
      }
    }
    $miHost.Header = if ($zh) { "仅在 Antigravity 内显示" } else { "Antigravity only" }
    $miAuto.Header = if ($zh) { "随 Antigravity 自动启动" } else { "Auto-launch" }
    $miTheme.Header = if ($zh) { if ($isLight) { "切换暗黑毛玻璃" } else { "切换浅色毛玻璃" } } else { if ($isLight) { "Switch to dark glass" } else { "Switch to light glass" } }
    $miLang.Header = if ($zh) { "语言：English" } else { "Language: 中文" }
    $miClose.Header = if ($zh) { "关闭本次悬浮条" } else { "Close floating island" }
  }

  $barFill.Width = if ($pct -le 0) { 0 } else { [math]::Max(4, [math]::Min(260, 260 * ($pct / 100.0))) }
  $txtTurn.Text = $turnText
  $txtSaved.Text = $savedText

  $jadeInk = if ($isLight) { $brushJadeLight } else { $brushJade }
  $amberInk = if ($isLight) { $brushAmberLight } else { $brushAmber }
  $mutedInk = if ($isLight) { $brushMutedLight } else { $brushMuted }
  $highInk = if ($isLight) { $brushHighLight } else { $brushHigh }
  $jadeSoft = if ($isLight) { $brushJadeSoftLight } else { $brushJadeSoft }
  $amberSoft = if ($isLight) { $brushAmberSoftLight } else { $brushAmberSoft }
  $mutedSoft = if ($isLight) { $brushMutedSoftLight } else { $brushMutedSoft }

  $wmBrush = if ($st.watermark -eq "critical") { $highInk } elseif ($st.watermark -eq "warn") { $amberInk } else { $jadeInk }
  $dot.Fill = if ($dotToneKey -eq "high") { $highInk } elseif ($dotToneKey -eq "amber") { $amberInk } elseif ($dotToneKey -eq "muted") { $mutedInk } else { $jadeInk }
  $barFill.Background = $wmBrush
  $txtSaved.Foreground = $jadeInk
  $txtHit.Foreground = if ($hitToneKey -eq "jade") { $jadeInk } elseif ($hitToneKey -eq "amber") { $amberInk } else { $mutedInk }
  if ($isCold) {
    $txtTtl.Foreground = $mutedInk
    $ttlPill.Background = $mutedSoft
  } elseif ($st.ttlStatus -eq "expiring") {
    $txtTtl.Foreground = $amberInk
    $ttlPill.Background = $amberSoft
  } else {
    $txtTtl.Foreground = $jadeInk
    $ttlPill.Background = $jadeSoft
  }

  $sessDivider.Background = if ($isLight) { $brushLightDivider } else { $brushDarkDivider }
  if ($sessList.Count -ge 2) {
    $sessDivider.Visibility = "Visible"
    $sessRow.Visibility = "Visible"
    $sessCol2.Width = if ($sessList.Count -ge 3) { $glStar } else { $glZero }
    $sessGap1.Width = if ($sessList.Count -ge 3) { $glGap } else { $glZero }
    $chipBgIdle = if ($isLight) { $brushLightChipBg } else { $brushDarkChipBg }
    $chipBorderIdle = if ($isLight) { $brushLightDivider } else { $brushDarkDivider }
    $chipSubInk = if ($isLight) { $brushLightSub } else { $brushDarkSub }
    $wsCounts = @{}
    foreach ($rs in $sessList) {
      $wn = [string]$rs.workspaceName
      if ($wn) { $wsCounts[$wn] = [int]$wsCounts[$wn] + 1 }
    }
    $chipRawBases = @()
    $chipRawDupWs = @()
    $chipRawBaseCounts = @{}
    foreach ($rs in $sessList) {
      $bCid = [string]$rs.conversationId
      $bDupWs = ($rs.workspaceName -and ([int]$wsCounts[[string]$rs.workspaceName] -gt 1) -and $rs.title)
      $bName = if ($bDupWs) { [string]$rs.title } elseif ($rs.workspaceName) { [string]$rs.workspaceName } elseif ($rs.title) { [string]$rs.title } elseif ($bCid.Length -ge 6) { $bCid.Substring(0, 6) } else { $bCid }
      $chipRawBases += $bName
      $chipRawDupWs += [bool]$bDupWs
      $chipRawBaseCounts[$bName] = [int]$chipRawBaseCounts[$bName] + 1
    }
    $chipBaseLabels = @()
    $chipLabelCounts = @{}
    for ($bi = 0; $bi -lt $sessList.Count; $bi++) {
      $rs = $sessList[$bi]
      $bName = $chipRawBases[$bi]
      if ([bool]$rs.isFork -and ($chipRawDupWs[$bi] -or ([int]$chipRawBaseCounts[$bName] -gt 1))) {
        $bName = "[fork] $bName"
      }
      $chipBaseLabels += $bName
      $chipLabelCounts[$bName] = [int]$chipLabelCounts[$bName] + 1
    }
    for ($ci = 0; $ci -lt 3; $ci++) {
      $chip = $sessChips[$ci]
      if ($ci -ge $sessList.Count) {
        $chip.Border.Visibility = "Collapsed"
        $chip.Border.Tag = ""
        continue
      }
      $rs = $sessList[$ci]
      $cid = [string]$rs.conversationId
      $isCur = ($cid -eq [string]$st.conversationId)
      $shortName = $chipBaseLabels[$ci]
      if ([int]$chipLabelCounts[$shortName] -gt 1) {
        $cid4 = if ($cid.Length -ge 4) { $cid.Substring(0, 4) } else { $cid }
        if ($cid4) { $shortName = "$shortName #$cid4" }
      }
      $fTitle = if ($rs.title) { if ([bool]$rs.isFork) { "[fork] $($rs.title)" } else { [string]$rs.title } } else { "" }
      $fullName = if ($rs.workspaceName -and $fTitle) { "$($rs.workspaceName) / $fTitle" } elseif ($fTitle) { $fTitle } elseif ($rs.workspaceName) { if ([bool]$rs.isFork) { "$($rs.workspaceName) / [fork]" } else { [string]$rs.workspaceName } } else { $cid }
      $cPctPrefix = if ([bool]$rs.windowExceeded -and [bool]$rs.windowEstimated) { "~" } else { "" }
      $cPctStr = "$cPctPrefix$([math]::Round([double]$rs.usagePct))%"
      $chip.Border.Tag = $cid
      $chip.Border.ToolTip = "$fullName ($cPctStr)"
      $chip.Border.Visibility = "Visible"
      $chip.Border.Background = if ($isCur) { $jadeSoft } else { $chipBgIdle }
      $chip.Border.BorderBrush = if ($isCur) { $jadeInk } else { $chipBorderIdle }
      $chip.Name.Text = $shortName
      $chip.Name.Foreground = if ($isCur) { $jadeInk } else { $chipSubInk }
      $chip.Name.FontWeight = if ($isCur) { "SemiBold" } else { "Normal" }
      $chip.Pct.Text = $cPctStr
      $chip.Pct.Foreground = if ($isCur) { $jadeInk } else { $mutedInk }
    }
  } else {
    $sessDivider.Visibility = "Collapsed"
    $sessRow.Visibility = "Collapsed"
    foreach ($chip in $sessChips) {
      $chip.Border.Visibility = "Collapsed"
      $chip.Border.Tag = ""
    }
  }
}

$refreshBlock = {
  if ($parentPid -gt 1) {
    $pp = $null
    try {
      $pp = [System.Diagnostics.Process]::GetProcessById($parentPid)
    } catch {
      $win.Close()
      return
    } finally {
      if ($pp) { $pp.Dispose() }
    }
  }
  if ($win.Visibility -ne "Visible") { Sync-ConfigHostOnly }
  $shouldShow = Test-HostVisible
  if (-not $shouldShow) {
    if ($win.Visibility -eq "Visible") {
      $detail.Visibility = "Collapsed"
      $card.CornerRadius = "17"
      $win.Visibility = "Hidden"
    }
    if ($timer.Interval.TotalMilliseconds -ne 5000) {
      $timer.Interval = [TimeSpan]::FromMilliseconds(5000)
    }
    return
  }
  if ($win.Visibility -ne "Visible") { $win.Visibility = "Visible" }
  if ($timer.Interval.TotalMilliseconds -ne 1500) {
    $timer.Interval = [TimeSpan]::FromMilliseconds(1500)
  }
  try {
    $resp = $http.GetStringAsync("$bridgeUrl/api/status").GetAwaiter().GetResult()
    $st = Parse-Json $resp
    Apply-Status $st
  } catch {}
}

$app = New-Object System.Windows.Application
$app.ShutdownMode = [System.Windows.ShutdownMode]::OnExplicitShutdown
$win.Add_Closed({ $app.Shutdown() })

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(1500)
$timer.Add_Tick($refreshBlock)
$win.Add_Loaded({ & $refreshBlock })
$timer.Start()

try {
  $app.Run($win) | Out-Null
} finally {
  $timer.Stop()
  $http.Dispose()
  try { $mutex.ReleaseMutex() } catch {}
  $mutex.Dispose()
}
