# Requires Windows PowerShell 5.1 (powershell.exe). Do NOT run with pwsh 7:
# PowerShell 7 has no built-in WinRT projection for Windows.Media.Control.
#
# Usage:  powershell.exe -NoProfile -ExecutionPolicy Bypass -File check-env.ps1
#
# Verifies three facts the player extension depends on:
#   1. Is the music:// URI scheme registered, and to which executable?
#   2. Does SMTC expose the Apple Music session (title/artist/album/thumbnail)?
#   3. Does a local Apple Music library file exist on disk?

$ErrorActionPreference = 'Stop'
function Section($t) { "`n=== $t ===" }

# ---------------------------------------------------------------- 1. URI scheme
Section '1. music:// scheme registration'
$schemeKeys = @(
	'HKCR:\music\shell\open\command',
	'HKCU:\Software\Classes\music\shell\open\command',
	'HKLM:\Software\Classes\music\shell\open\command'
)
$found = $false
foreach ($key in $schemeKeys) {
	if (Test-Path $key) {
		$found = $true
		"  {0}" -f $key
		"    command = {0}" -f (Get-ItemProperty $key).'(default)'
	}
}
if (-not $found) { '  NOT REGISTERED - deep link into the client will not work' }

# itmss:// is the legacy iTunes scheme; harmless to check both
foreach ($s in 'itmss', 'music') {
	$k = "HKCU:\Software\Classes\$s"
	if (Test-Path $k) { "  HKCU:\Software\Classes\$s exists" }
}

# ---------------------------------------------------------------- 2. SMTC
Section '2. SMTC sessions'
try {
	Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
	$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
		$_.Name -eq 'AsTask' -and
		$_.GetParameters().Count -eq 1 -and
		$_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
	})[0]

	function Await($op, $type) {
		$task = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
		$task.Wait(10000) | Out-Null
		$task.Result
	}

	$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
	$manager = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])

	$sessions = $manager.GetSessions()
	if (-not $sessions -or $sessions.Count -eq 0) {
		'  no active media session. Start playback in Apple Music, then re-run.'
	}
	foreach ($s in $sessions) {
		"  session: {0}" -f $s.SourceAppUserModelId
		try {
			$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
			$props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
			"    title  = {0}" -f $props.Title
			"    artist = {0}" -f $props.Artist
			"    album  = {0}" -f $props.AlbumTitle
			$thumb = $props.Thumbnail
			if ($thumb) {
				# Copy the artwork out so we can prove it is readable, not just non-null.
				$tmp = Join-Path $env:TEMP 'smtc-thumb.bin'
				$out = [System.IO.File]::Open($tmp, 'Create')
				try {
					$input = $thumb.OpenReadAsync()
					$stream = Await ($input) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
					$net = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
					$net.CopyTo($out)
					"    artwork bytes = {0}" -f $out.Length
				}
				finally { $out.Dispose() }
			}
			else { '    artwork = none' }

			$timeline = $s.GetTimelineProperties()
			"    position = {0} / {1}" -f $timeline.Position, $timeline.EndTime
			"    status   = {0}" -f $s.GetPlaybackInfo().PlaybackStatus
		}
		catch { "    read failed: {0}" -f $_.Exception.Message }
	}
}
catch {
	'  SMTC probe failed: {0}' -f $_.Exception.Message
	'  if the type load failed, Windows 10 1809+ / PowerShell 5.1 is required'
}

# ---------------------------------------------------------------- 3. library files
Section '3. local Apple Music library'
$roots = @(
	"$env:USERPROFILE\Music\iTunes",
	"$env:USERPROFILE\Music\Apple Music",
	"$env:USERPROFILE\Music\Apple Music\Media",
	"$env:LOCALAPPDATA\Packages\AppleInc.AppleMusicWin_nzyj5cx40ttqa\LocalState"
)
foreach ($r in $roots) {
	if (Test-Path $r) {
		"  {0}" -f $r
		Get-ChildItem $r -Force -ErrorAction SilentlyContinue |
			Where-Object { $_.Name -match 'library|MediaLibrary|\.itl$|\.xml$|\.db$' } |
			ForEach-Object { "    {0}  ({1:N0} bytes)" -f $_.Name, $_.Length }
	}
	else { "  (missing) {0}" -f $r }
}

''
'done.'
