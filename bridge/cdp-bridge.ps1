# CDP bridge: lets the extension talk to Edge no matter where the extension host
# runs (Windows or WSL).
#
# Protocol, one JSON object per line.
#   stdin : {"id":N,"op":"launch"|"targets"|"send"|"evaluate"|"quit", ...}
#   stdout: {"id":N,"ok":true,"value":...} | {"id":N,"ok":false,"error":"..."}
#           {"event":"ready"}
#           {"event":"push","value":"<json-string>"}
# Anything written by CDP itself, or any diagnostic, goes to stderr so it never
# corrupts the protocol stream.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

trap {
	$detail = if ($_.Exception) { "$($_.Exception.GetType().Name): $($_.Exception.Message)" } else { "$_" }
	Write-Diag "fatal: $detail"
	if ($_.InvocationInfo -and $_.InvocationInfo.ScriptLineNumber) {
		Write-Diag "  at line $($_.InvocationInfo.ScriptLineNumber): $($_.InvocationInfo.Line.Trim())"
	}
	exit 1
}

$script:ws = $null
$script:edgeProcess = $null
$script:registered = $false
$script:edgeMode = $null
$script:cdpSeq = 0
# Single in-flight WebSocket receive state so idle push listening and Invoke-Cdp
# never start two concurrent ReceiveAsync calls on the same ClientWebSocket.
$script:recvBuffer = New-Object byte[] 262144
$script:recvSegment = New-Object System.ArraySegment[byte] -ArgumentList @(, $script:recvBuffer)
$script:recvTask = $null
$script:recvMemory = New-Object System.IO.MemoryStream

function Reset-RecvState {
	$script:recvTask = $null
	$script:recvMemory.SetLength(0)
}

function Close-Socket {
	Reset-RecvState
	if (-not $script:ws) { return }
	try { $script:ws.Abort() } catch { }
	try { $script:ws.Dispose() } catch { }
	$script:ws = $null
}

$edgeCandidates = @(
	'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
	'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
)

function Write-Diag([string]$message) {
	[Console]::Error.WriteLine("[bridge] $message")
}

function Reply($id, $value) {
	$payload = @{ id = $id; ok = $true; value = $value } | ConvertTo-Json -Depth 24 -Compress
	[Console]::Out.WriteLine($payload)
	[Console]::Out.Flush()
}

function Fail($id, [string]$message) {
	$payload = @{ id = $id; ok = $false; error = $message } | ConvertTo-Json -Depth 8 -Compress
	[Console]::Out.WriteLine($payload)
	[Console]::Out.Flush()
}

function Emit-Push([string]$value) {
	$payload = @{ event = 'push'; value = $value } | ConvertTo-Json -Depth 4 -Compress
	[Console]::Out.WriteLine($payload)
	[Console]::Out.Flush()
}

function Test-PortOpen([int]$port) {
	$client = New-Object System.Net.Sockets.TcpClient
	try {
		$async = $client.BeginConnect('127.0.0.1', $port, $null, $null)
		if (-not $async.AsyncWaitHandle.WaitOne(400)) { return $false }
		$client.EndConnect($async)
		return $true
	} catch {
		return $false
	} finally {
		$client.Close()
	}
}

function Get-Targets([int]$port) {
	if (-not (Test-PortOpen $port)) {
		return @()
	}
	try {
		$targets = Invoke-RestMethod -Uri "http://127.0.0.1:$port/json" -TimeoutSec 4 -UseBasicParsing
		return @($targets)
	} catch {
		return @()
	}
}

function Find-PageTarget([int]$port) {
	$targets = Get-Targets $port
	return $targets | Where-Object {
		$_.type -eq 'page' -and $_.webSocketDebuggerUrl -and $_.url -like '*music.apple.com*'
	} | Select-Object -First 1
}

function Close-BrowserOnPort([int]$port) {
	try {
		$version = Invoke-RestMethod -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 3 -UseBasicParsing
		$ws = New-Object System.Net.WebSockets.ClientWebSocket
		$task = $ws.ConnectAsync([Uri]$version.webSocketDebuggerUrl, [System.Threading.CancellationToken]::None)
		if (-not $task.Wait(5000)) { return }
		$payload = [Text.Encoding]::UTF8.GetBytes('{"id":1,"method":"Browser.close"}')
		$segment = New-Object System.ArraySegment[byte] -ArgumentList @(, $payload)
		$ws.SendAsync($segment, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [System.Threading.CancellationToken]::None).Wait(5000) | Out-Null
		$ws.Abort()
		$ws.Dispose()
	} catch { }
}

function Stop-ProfileEdge([string]$profileDir) {
	$procs = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
		Where-Object { $_.CommandLine -and $_.CommandLine -like "*$profileDir*" })
	if (-not $procs) { return }

	$ports = @()
	foreach ($proc in $procs) {
		if ($proc.CommandLine -match '--remote-debugging-port=(\d+)') { $ports += [int]$Matches[1] }
	}
	foreach ($port in ($ports | Sort-Object -Unique)) {
		if (-not (Test-PortOpen $port)) { continue }
		Close-BrowserOnPort $port
		for ($i = 0; $i -lt 40; $i++) {
			if (-not (Test-PortOpen $port)) { break }
			Start-Sleep -Milliseconds 100
		}
	}
	foreach ($proc in $procs) {
		try { Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop } catch { }
	}
}

# Spawns a detached background watchdog so reloading VS Code or switching
# windows reattaches to the warm headless Edge in <50ms, while Edge still shuts
# down automatically after `graceSeconds` if no window comes back.
function Start-GraceWatchdog([int]$port, [string]$profileDir, [int]$graceSeconds) {
	if ($graceSeconds -le 0) {
		Stop-ProfileEdge $profileDir
		return
	}
	$escapedProfile = $profileDir.Replace("'", "''")
	$code = @"
`$dir = Join-Path '$escapedProfile' '.clients'
`$deadline = (Get-Date).AddSeconds($graceSeconds)
while ((Get-Date) -lt `$deadline) {
	Start-Sleep -Seconds 4
	if (Test-Path `$dir) {
		`$live = @(Get-ChildItem -Path `$dir -File -ErrorAction SilentlyContinue | Where-Object {
			`$p = 0; [int]::TryParse(`$_.Name, [ref]`$p) -and (Get-Process -Id `$p -ErrorAction SilentlyContinue)
		})
		if (`$live.Count -gt 0) { exit 0 }
	}
}
try {
	`$v = Invoke-RestMethod -Uri 'http://127.0.0.1:$port/json/version' -TimeoutSec 2 -UseBasicParsing
	`$ws = New-Object System.Net.WebSockets.ClientWebSocket
	if (`$ws.ConnectAsync([Uri]`$v.webSocketDebuggerUrl, [System.Threading.CancellationToken]::None).Wait(4000)) {
		`$b = [Text.Encoding]::UTF8.GetBytes('{"id":1,"method":"Browser.close"}')
		`$s = New-Object System.ArraySegment[byte] -ArgumentList @(, `$b)
		`$ws.SendAsync(`$s, [System.Net.WebSockets.WebSocketMessageType]::Text, `$true, [System.Threading.CancellationToken]::None).Wait(3000) | Out-Null
		`$ws.Abort(); `$ws.Dispose()
	}
} catch {}
"@
	$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
	try {
		Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @(
			'-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded
		) | Out-Null
	} catch {
		Stop-ProfileEdge $profileDir
	}
}

function Open-WebSocket([string]$url) {
	if ($script:ws -and $script:ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
		return
	}
	Close-Socket
	$ws = New-Object System.Net.WebSockets.ClientWebSocket
	$ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(20)
	$task = $ws.ConnectAsync([Uri]$url, [System.Threading.CancellationToken]::None)
	if (-not $task.Wait(15000)) { throw 'cdp connect timeout' }
	$script:ws = $ws
	Reset-RecvState
}

function Ensure-RecvStarted {
	if (-not $script:ws -or $script:ws.State -ne [System.Net.WebSockets.WebSocketState]::Open) {
		return $null
	}
	if ($null -eq $script:recvTask) {
		$script:recvTask = $script:ws.ReceiveAsync($script:recvSegment, [System.Threading.CancellationToken]::None)
	}
	return $script:recvTask
}

# Drains the currently completed recv task; returns full UTF-8 message when
# EndOfMessage is reached, or $null if more fragments remain.
function Complete-RecvFragment {
	$task = $script:recvTask
	$script:recvTask = $null
	$result = $task.Result
	if ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
		throw 'cdp connection closed'
	}
	$script:recvMemory.Write($script:recvBuffer, 0, $result.Count)
	if (-not $result.EndOfMessage) {
		return $null
	}
	$text = [System.Text.Encoding]::UTF8.GetString($script:recvMemory.ToArray())
	$script:recvMemory.SetLength(0)
	return $text
}

function Handle-AsyncText([string]$text) {
	# Fast-path filter: PowerShell 5.1 ConvertFrom-Json throws on case-colliding
	# HTTP header keys in Network.* CDP events. Only parse binding push frames.
	if ($text.IndexOf('"Runtime.bindingCalled"') -lt 0 -or $text.IndexOf('"__mpPush"') -lt 0) {
		return
	}
	try {
		$msg = $text | ConvertFrom-Json
		if ($msg.method -eq 'Runtime.bindingCalled' -and $msg.params -and $msg.params.name -eq '__mpPush') {
			Emit-Push ([string]$msg.params.payload)
		}
	} catch {
		# Never tear down the WebSocket over a malformed async event frame.
	}
}

function Receive-Text([int]$timeoutMs = 25000) {
	while ($true) {
		$task = Ensure-RecvStarted
		if ($null -eq $task) { throw 'cdp socket closed' }
		if (-not $task.Wait($timeoutMs)) { throw 'cdp receive timeout' }
		$text = Complete-RecvFragment
		if ($null -ne $text) {
			return $text
		}
	}
}

function Send-Text([string]$text) {
	$bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
	$segment = New-Object System.ArraySegment[byte] -ArgumentList @(, $bytes)
	$task = $script:ws.SendAsync(
		$segment,
		[System.Net.WebSockets.WebSocketMessageType]::Text,
		$true,
		[System.Threading.CancellationToken]::None)
	if (-not $task.Wait(15000)) { throw 'cdp send timeout' }
}

function Invoke-Cdp([string]$method, $params) {
	$script:cdpSeq += 1
	$id = $script:cdpSeq
	$body = $null
	if ($null -ne $params) {
		$inner = $params | ConvertTo-Json -Depth 24 -Compress
		$body = $inner
	}
	$payload = '{"id":' + $id + ',"method":"' + $method + '","params":' + $(if ($body) { $body } else { '{}' }) + '}'
	Send-Text $payload

	$deadline = (Get-Date).AddSeconds(30)
	while ((Get-Date) -lt $deadline) {
		$text = Receive-Text
		# Async CDP event frames start with {"method": and carry no "id"; skip
		# ConvertFrom-Json on Network.* frames so PS 5.1 duplicate header keys
		# never crash the request loop.
		if ($text.StartsWith('{"method":')) {
			Handle-AsyncText $text
			continue
		}
		$response = $text | ConvertFrom-Json
		if ($null -eq $response.id) {
			Handle-AsyncText $text
			continue
		}
		if ($response.id -ne $id) {
			continue
		}
		if ($response.error) {
			throw ("{0} failed: {1}" -f $method, $response.error.message)
		}
		return $response.result
	}
	throw "cdp request '$method' timed out"
}

# Block visual-only assets in hidden mode so headless Edge uses less memory and
# finishes loading MusicKit faster; restore everything in visible sign-in mode.
function Apply-ModeOptimizations([string]$mode) {
	try {
		Invoke-Cdp 'Network.enable' @{} | Out-Null
		if ($mode -eq 'hidden') {
			Invoke-Cdp 'Network.setBlockedURLs' @{
				urls = @(
					'*.mzstatic.com/image/*',
					'*.woff',
					'*.woff2',
					'*.ttf',
					'*.otf',
					'*.png',
					'*.jpg',
					'*.jpeg',
					'*.webp',
					'*.gif'
				)
			} | Out-Null
		} else {
			Invoke-Cdp 'Network.setBlockedURLs' @{ urls = @() } | Out-Null
		}
	} catch {
		# Best effort optimization.
	}
	try {
		Invoke-Cdp 'Runtime.enable' @{} | Out-Null
		Invoke-Cdp 'Runtime.addBinding' @{ name = '__mpPush' } | Out-Null
	} catch {
		# Push binding is optional; fallback poll still works.
	}
}

function Start-Edge([int]$port, [string]$profileDir, [string]$startUrl, [string]$mode) {
	$edge = $edgeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
	if (-not $edge) { throw 'Microsoft Edge not found' }

	if (-not (Test-Path $profileDir)) {
		New-Item -ItemType Directory -Force -Path $profileDir | Out-Null
	}

	$args = @(
		"--remote-debugging-port=$port",
		"--user-data-dir=`"$profileDir`"",
		'--no-first-run',
		'--no-default-browser-check',
		'--autoplay-policy=no-user-gesture-required',
		'--disable-popup-blocking',
		'--disable-extensions',
		'--disable-sync',
		'--disable-background-timer-throttling',
		'--disable-renderer-backgrounding',
		'--disable-backgrounding-occluded-windows'
	)
	if ($mode -eq 'hidden') {
		# Do NOT pass --mute-audio=false: Chromium checks HasSwitch("mute-audio"),
		# so ANY --mute-audio* flag (even =false) silences all audio!
		$args += '--headless=new'
	} else {
		$args += '--window-size=1180,820'
	}
	if ($startUrl) { $args += $startUrl }

	Write-Diag "launching edge (port $port, mode $mode, profile $profileDir)"
	$script:edgeProcess = Start-Process -FilePath $edge -ArgumentList $args -PassThru
	$script:edgeMode = $mode
	Set-Content -Path (Join-Path $profileDir '.bridge-mode') -Value $mode -Encoding ASCII
}

function Register-Client([string]$profileDir) {
	if ($script:registered) { return }
	$dir = Join-Path $profileDir '.clients'
	New-Item -ItemType Directory -Path $dir -Force | Out-Null
	Set-Content -Path (Join-Path $dir "$PID") -Value $PID -Encoding ASCII
	$script:registered = $true
}

function Unregister-Client([string]$profileDir) {
	$dir = Join-Path $profileDir '.clients'
	if (-not (Test-Path $dir)) { return $true }
	Remove-Item -Path (Join-Path $dir "$PID") -Force -ErrorAction SilentlyContinue
	foreach ($file in @(Get-ChildItem -Path $dir -File -ErrorAction SilentlyContinue)) {
		$other = 0
		if (-not [int]::TryParse($file.Name, [ref]$other)) {
			Remove-Item -Path $file.FullName -Force -ErrorAction SilentlyContinue
			continue
		}
		if (-not (Get-Process -Id $other -ErrorAction SilentlyContinue)) {
			Remove-Item -Path $file.FullName -Force -ErrorAction SilentlyContinue
		}
	}
	return @(Get-ChildItem -Path $dir -File -ErrorAction SilentlyContinue).Count -eq 0
}

function Get-StoredMode([string]$profileDir) {
	$file = Join-Path $profileDir '.bridge-mode'
	if (Test-Path $file) {
		return (Get-Content $file -ErrorAction SilentlyContinue | Select-Object -First 1)
	}
	return $null
}

function Ensure-Connection([int]$port, [string]$profileDir, [string]$startUrl, [bool]$AllowLaunch, [string]$mode) {
	if ($AllowLaunch) {
		$current = if ($script:edgeMode) { $script:edgeMode } else { Get-StoredMode $profileDir }
		$portOpen = Test-PortOpen $port
		if ($current -and $current -ne $mode -and $portOpen) {
			Write-Diag "mode change $current -> $mode, restarting edge"
			if ($script:ws -and $script:ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
				try { Invoke-Cdp 'Browser.close' @{} | Out-Null } catch { }
			}
			Close-Socket
			for ($i = 0; $i -lt 60; $i++) {
				if (-not (Test-PortOpen $port)) { break }
				Start-Sleep -Milliseconds 120
			}
			$script:edgeProcess = $null
			$script:edgeMode = $null
		} elseif (-not $portOpen) {
			$script:edgeProcess = $null
			$script:edgeMode = $null
		}
	}

	if ($script:ws -and $script:ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
		return
	}

	$target = Find-PageTarget $port
	if (-not $target -and $AllowLaunch) {
		if (-not (Test-PortOpen $port)) {
			Stop-ProfileEdge $profileDir
			Start-Edge -port $port -profileDir $profileDir -startUrl $startUrl -mode $mode
		}
		$deadline = (Get-Date).AddSeconds(45)
		while (-not $target -and (Get-Date) -lt $deadline) {
			Start-Sleep -Milliseconds 120
			$target = Find-PageTarget $port
		}
		if (-not $target) { throw 'the player page did not load (check the debug port and network)' }
	}
	if (-not $target) { throw 'browser window is not running' }

	Write-Diag "attaching to $($target.url)"
	Open-WebSocket $target.webSocketDebuggerUrl
	Register-Client $profileDir
	$effectiveMode = if ($script:edgeMode) { $script:edgeMode } else { Get-StoredMode $profileDir }
	if (-not $effectiveMode) { $effectiveMode = $mode }
	Apply-ModeOptimizations $effectiveMode
}

function Test-PageUsable {
	try {
		$href = Invoke-Cdp 'Runtime.evaluate' @{
			expression = 'location.href'
			returnByValue = $true
		}
		$mk = Invoke-Cdp 'Runtime.evaluate' @{
			expression = '(function(){try{var m=window.MusicKit&&window.MusicKit.getInstance();return !!(m && typeof m.isAuthorized === "boolean")}catch(e){return false}})()'
			returnByValue = $true
		}
		return ($href.result.value -like '*music.apple.com*' -and $mk.result.value -eq $true)
	} catch {
		return $false
	}
}

function Wait-ForUsablePage([int]$port, [string]$profileDir, [string]$startUrl, [string]$mode) {
	Ensure-Connection -port $port -profileDir $profileDir -startUrl $startUrl -AllowLaunch $true -mode $mode
	$deadline = (Get-Date).AddSeconds(45)
	while ((Get-Date) -lt $deadline) {
		if (Test-PageUsable) { return }
		if (-not ($script:ws -and $script:ws.State -eq [System.Net.WebSockets.WebSocketState]::Open)) {
			try {
				Ensure-Connection -port $port -profileDir $profileDir -startUrl $startUrl -AllowLaunch $true -mode $mode
			} catch {
				Start-Sleep -Milliseconds 400
				continue
			}
		}
		Start-Sleep -Milliseconds 350
	}
	throw 'the player page never became usable (MusicKit did not load)'
}

# ------------------------------------------------------------------ main loop

$edgeDefaultPort = 9223
$edgeDefaultProfile = Join-Path $env:LOCALAPPDATA 'music-player\browser'
$edgeDefaultUrl = 'https://beta.music.apple.com'

[Console]::Out.WriteLine('{"event":"ready"}')
[Console]::Out.Flush()

$stdinTask = $null

while ($true) {
	if ($null -eq $stdinTask) {
		$stdinTask = [Console]::In.ReadLineAsync()
	}

	# Pump both stdin commands AND async WebSocket push events concurrently.
	while (-not $stdinTask.IsCompleted) {
		$wsTask = Ensure-RecvStarted
		if ($null -ne $wsTask) {
			$tasks = [System.Threading.Tasks.Task[]]@($stdinTask, $wsTask)
			$idx = [System.Threading.Tasks.Task]::WaitAny($tasks, 250)
			if ($idx -eq 1 -or $wsTask.IsCompleted) {
				try {
					$text = Complete-RecvFragment
					if ($null -ne $text) {
						Handle-AsyncText $text
					}
				} catch {
					Close-Socket
				}
			}
		} else {
			$stdinTask.Wait(250) | Out-Null
		}
	}

	$line = $stdinTask.Result
	$stdinTask = $null
	if ($null -eq $line) { break }
	$line = $line.Trim()
	if ($line -eq '') { continue }

	$request = $null
	try {
		$request = $line | ConvertFrom-Json
	} catch {
		Write-Diag "bad request: $line"
		continue
	}

	$id = $request.id
	$port = if ($request.port) { [int]$request.port } else { $edgeDefaultPort }
	$profileDir = if ($request.profileDir) { $request.profileDir } else { $edgeDefaultProfile }
	$startUrl = if ($request.startUrl) { $request.startUrl } else { $edgeDefaultUrl }
	$mode = if ($request.mode -eq 'visible') { 'visible' } else { 'hidden' }

	try {
		switch ($request.op) {
			'quit' {
				Close-Socket
				$grace = if ($null -ne $request.graceSeconds) { [int]$request.graceSeconds } else { 300 }
				if (Unregister-Client $profileDir) {
					Start-GraceWatchdog -port $port -profileDir $profileDir -graceSeconds $grace
				}
				Reply $id 'bye'
				break
			}
			'targets' {
				Reply $id @(Get-Targets $port)
			}
			'launch' {
				$wantReady = -not $request.headlessOnly
				if ($wantReady) {
					Wait-ForUsablePage -port $port -profileDir $profileDir -startUrl $startUrl -mode $mode
					Reply $id 'attached'
				} else {
					Ensure-Connection -port $port -profileDir $profileDir -startUrl $startUrl -AllowLaunch $true -mode $mode
					Reply $id 'attached'
				}
			}
			'send' {
				Ensure-Connection -port $port -profileDir $profileDir -startUrl $startUrl -AllowLaunch $false -mode $mode
				$result = Invoke-Cdp $request.method $request.params
				Reply $id $result
			}
			'evaluate' {
				Ensure-Connection -port $port -profileDir $profileDir -startUrl $startUrl -AllowLaunch $false -mode $mode
				$result = Invoke-Cdp 'Runtime.evaluate' @{
					expression = $request.expression
					returnByValue = $true
					awaitPromise = $true
				}
				if ($result.exceptionDetails) {
					throw ("page exception: " + $result.exceptionDetails.text)
				}
				Reply $id $result.result.value
			}
			default {
				Fail $id "unknown op: $($request.op)"
			}
		}
	} catch {
		Close-Socket
		Fail $id $_.Exception.Message
	}

	if ($request.op -eq 'quit') { break }
}
