# Persistent Windows audio & OneCore TTS helper for AI Radio.
#
# Protocol: one JSON object per line on stdin/stdout.
#   stdin : {"id":N,"op":"speakSystem","text":"...","voice":"...","speed":1.0,"outPath":"C:\\...\\a.wav"}
#           {"id":N,"op":"playFile","path":"C:\\...\\a.mp3","volume":0.95}
#           {"id":N,"op":"stop"}
#           {"id":N,"op":"quit"}
#   stdout: {"id":N,"ok":true,"value":...} | {"id":N,"ok":false,"error":"..."}
# Diagnostics go to stderr so they never corrupt the protocol stream.
#
# Never opens a visible window and never touches Apple Music.

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

try {
	Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
} catch { }

Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public class MpMci {
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
  private static extern int mciSendStringW(string lpszCommand, StringBuilder lpszReturnString, int cchReturn, IntPtr hwndCallback);

  public static int LastError = 0;

  public static string Send(string command) {
    StringBuilder sb = new StringBuilder(512);
    int err = mciSendStringW(command, sb, sb.Capacity, IntPtr.Zero);
    LastError = err;
    return sb.ToString();
  }
}
'@ | Out-Null

$script:asTaskGeneric = $null
try {
	$script:asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
		$_.Name -eq 'AsTask' -and
		$_.GetParameters().Count -eq 1 -and
		$_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
	})[0]
} catch { }

function Write-Diag([string]$message) {
	[Console]::Error.WriteLine("[win-radio] $message")
}

function Reply($id, $value) {
	$payload = @{ id = $id; ok = $true; value = $value } | ConvertTo-Json -Depth 10 -Compress
	[Console]::Out.WriteLine($payload)
	[Console]::Out.Flush()
}

function Fail($id, [string]$message) {
	$payload = @{ id = $id; ok = $false; error = $message } | ConvertTo-Json -Depth 4 -Compress
	[Console]::Out.WriteLine($payload)
	[Console]::Out.Flush()
}

function Close-MciAlias {
	try { [MpMci]::Send('close mpradio') | Out-Null } catch { }
}

$script:winrtTried = $false
$script:winrtReady = $false

function Initialize-WinRtSpeech {
	if ($script:winrtTried) { return $script:winrtReady }
	$script:winrtTried = $true
	try {
		$null = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime]
		$null = [Windows.Media.SpeechSynthesis.SpeechSynthesisStream, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime]
		if ($null -eq $script:asTaskGeneric) {
			$script:asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
				$_.Name -eq 'AsTask' -and
				$_.GetParameters().Count -eq 1 -and
				$_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
			})[0]
		}
		$script:winrtReady = $true
	} catch {
		Write-Diag "WinRT speech unavailable: $($_.Exception.Message)"
		$script:winrtReady = $false
	}
	return $script:winrtReady
}

function Await-WinRt($operation, $type) {
	if ($null -eq $script:asTaskGeneric) { throw 'AsTask helper unavailable' }
	$task = $script:asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($operation))
	if (-not $task.Wait(15000)) { throw 'WinRT operation timed out' }
	return $task.Result
}

function Get-SynthVoices($synth) {
	$voices = @()
	try {
		$raw = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices
		if ($null -ne $raw) {
			$voices = @($raw | Where-Object { $null -ne $_ })
		}
	} catch { $voices = @() }
	if ($voices.Count -eq 0 -and $null -ne $synth) {
		try {
			$raw = $synth.AllVoices
			if ($null -ne $raw) {
				$voices = @($raw | Where-Object { $null -ne $_ })
			}
		} catch { $voices = @() }
	}
	return $voices
}

function Select-SynthVoice($synth, [string]$requested) {
	$voices = @(Get-SynthVoices $synth)
	$picked = $null
	$name = ''
	if ($requested) {
		foreach ($v in $voices) {
			$dn = [string]$v.DisplayName
			$id = [string]$v.Id
			if ($dn -ieq $requested -or $dn -ilike "*$requested*" -or $id -ilike "*$requested*") {
				$picked = $v
				break
			}
		}
		if ($null -eq $picked) {
			foreach ($v in $voices) {
				if (([string]$v.Language) -ilike "$requested*") {
					$picked = $v
					break
				}
			}
		}
	}
	if ($null -eq $picked) {
		foreach ($want in @('Microsoft Yaoyao', 'Microsoft Kangkang')) {
			foreach ($v in $voices) {
				if (([string]$v.DisplayName) -ilike "*$want*") {
					$picked = $v
					break
				}
			}
			if ($null -ne $picked) { break }
		}
	}
	if ($null -eq $picked) {
		foreach ($v in $voices) {
			$lang = [string]$v.Language
			$dn = [string]$v.DisplayName
			if ($lang -ilike 'zh*' -or $dn -ilike '*Huihui*' -or $dn -ilike '*Tingting*' -or $dn -ilike '*Yaoyao*' -or $dn -ilike '*Kangkang*') {
				$picked = $v
				break
			}
		}
	}
	if ($null -ne $picked) {
		try { $synth.Voice = $picked } catch { }
		$name = [string]$picked.DisplayName
	} else {
		try { $name = [string]$synth.Voice.DisplayName } catch { $name = 'Windows Speech' }
	}
	return $name
}

function Invoke-SpeakSystem($p) {
	$text = [string]$p.text
	if (-not $text) { throw 'speakSystem requires text' }
	$outPath = [string]$p.outPath
	if (-not $outPath) { throw 'speakSystem requires outPath' }
	$voice = [string]$p.voice
	$speed = 1.0
	try { $speed = [double]$p.speed } catch { $speed = 1.0 }
	if ([double]::IsNaN($speed) -or $speed -le 0) { $speed = 1.0 }
	$speed = [Math]::Max(0.5, [Math]::Min(2.0, $speed))

	$parent = Split-Path -Parent $outPath
	if ($parent -and -not (Test-Path -LiteralPath $parent)) {
		New-Item -ItemType Directory -Path $parent -Force | Out-Null
	}

	$selectedName = ''
	$spoke = $false
	if (Initialize-WinRtSpeech) {
		try {
			$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
			try { $selectedName = Select-SynthVoice $synth $voice } catch { }
			try { $synth.Options.SpeakingRate = $speed } catch { }
			$stream = Await-WinRt ($synth.SynthesizeTextToStreamAsync($text)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
			$netStream = $null
			try {
				$netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
			} catch {
				$netStream = $stream.AsStreamForRead()
			}
			$fs = [System.IO.File]::Open($outPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
			try {
				$netStream.CopyTo($fs)
			} finally {
				$fs.Dispose()
			}
			try { $netStream.Dispose() } catch { }
			try { $stream.Dispose() } catch { }
			$spoke = $true
		} catch {
			Write-Diag "WinRT synthesis failed: $($_.Exception.Message)"
			$spoke = $false
		}
	}

	if (-not $spoke) {
		try {
			Add-Type -AssemblyName System.Speech | Out-Null
			$sp = New-Object System.Speech.Synthesis.SpeechSynthesizer
			$selectedName = 'System.Speech'
			if ($voice) {
				try {
					$voiceMatches = @($sp.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Name -ilike "*$voice*" } | Select-Object -First 1)
					if ($voiceMatches.Count -gt 0) {
						$sp.SelectVoice($voiceMatches[0].VoiceInfo.Name)
						$selectedName = [string]$voiceMatches[0].VoiceInfo.Name
					}
				} catch { }
			}
			if (-not $voice -or $selectedName -eq 'System.Speech') {
				try {
					$pref = @($sp.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -ilike 'zh*' } | Select-Object -First 1)
					if ($pref.Count -gt 0) {
						$sp.SelectVoice($pref[0].VoiceInfo.Name)
						$selectedName = [string]$pref[0].VoiceInfo.Name
					} else {
						$selectedName = [string]$sp.Voice.Name
					}
				} catch { }
			}
			try {
				$rate = [int][Math]::Max(-10, [Math]::Min(10, [Math]::Round(($speed - 1.0) * 8)))
				$sp.Rate = $rate
			} catch { }
			$sp.SetOutputToWaveFile($outPath)
			try {
				$sp.Speak($text)
			} finally {
				try { $sp.SetOutputToNull() } catch { }
				try { $sp.Dispose() } catch { }
			}
			$spoke = $true
		} catch {
			throw "speech synthesis failed: $($_.Exception.Message)"
		}
	}

	$len = 0
	if (Test-Path -LiteralPath $outPath) {
		$len = (Get-Item -LiteralPath $outPath).Length
	}
	return @{ path = $outPath; voice = $selectedName; bytes = [int64]$len }
}

function Invoke-PlayFile($p) {
	$path = [string]$p.path
	if (-not $path) { throw 'playFile requires path' }
	if (-not (Test-Path -LiteralPath $path)) { throw "audio file not found: $path" }
	$volume = 1.0
	try { $volume = [double]$p.volume } catch { $volume = 1.0 }
	if ([double]::IsNaN($volume) -or $volume -lt 0) { $volume = 0 }
	if ($volume -gt 1) { $volume = 1 }
	$volInt = [int][Math]::Round($volume * 1000)

	Close-MciAlias
	$escaped = $path.Replace('"', '')
	$openCmd = 'open "' + $escaped + '" type mpegvideo alias mpradio'
	$openResult = [MpMci]::Send($openCmd)
	if ([MpMci]::LastError -ne 0) {
		throw "mci open failed ($([MpMci]::LastError)): $openResult"
	}
	[MpMci]::Send("setaudio mpradio volume to $volInt") | Out-Null
	$playResult = [MpMci]::Send('play mpradio')
	if ([MpMci]::LastError -ne 0) {
		Close-MciAlias
		throw "mci play failed ($([MpMci]::LastError)): $playResult"
	}

	$stopped = $false
	try {
		while ($true) {
			$mode = ''
			try { $mode = [string]([MpMci]::Send('status mpradio mode')) } catch { $mode = '' }
			if ($mode.Trim() -notmatch '^playing') { break }

			$gotLine = $false
			try {
				if ($script:lineTask -and $script:lineTask.Wait(45)) {
					$gotLine = $true
					$rawLine = $null
					try { $rawLine = $script:lineTask.Result } catch { $rawLine = $null }
					$script:lineTask = [Console]::In.ReadLineAsync()
					if ($null -eq $rawLine -or -not $rawLine.Trim()) {
						$script:quit = $true
						$stopped = $true
						break
					}
					$sub = $null
					try { $sub = $rawLine.Trim() | ConvertFrom-Json } catch { $sub = $null }
					if ($null -ne $sub) {
						$subId = $sub.id
						$subOp = [string]$sub.op
						if ($subOp -eq 'stop') {
							Reply $subId $true
							$stopped = $true
							break
						} elseif ($subOp -eq 'quit') {
							Reply $subId $true
							$script:quit = $true
							$stopped = $true
							break
						} else {
							Fail $subId ("busy playing: " + $subOp)
						}
					}
				}
			} catch {
				try { Start-Sleep -Milliseconds 45 } catch { }
			}
			if ($gotLine) { }
		}
	} finally {
		Close-MciAlias
	}
	return @{ stopped = $stopped }
}

function Invoke-Request($req) {
	$op = [string]$req.op
	$p = $req
	if ($null -ne $req.params) { $p = $req.params }
	switch ($op) {
		'speakSystem' { return (Invoke-SpeakSystem $p) }
		'playFile' { return (Invoke-PlayFile $p) }
		'stop' {
			Close-MciAlias
			return $true
		}
		default { throw "unknown op: $op" }
	}
}

# Windows PowerShell 5.1 wraps Console.In in a SyncTextReader whose ReadLineAsync()
# blocks synchronously. Swap in a StreamReader over the same stdin handle so both
# the idle loop and playFile polling can await stdin asynchronously.
try {
	$inField = [Console].GetField('_in', [System.Reflection.BindingFlags]'NonPublic,Static')
	if ($inField) {
		$rawIn = [Console]::OpenStandardInput()
		$asyncIn = [System.IO.StreamReader]::new($rawIn, [Console]::InputEncoding, $false, 4096, $true)
		$inField.SetValue($null, $asyncIn)
	}
} catch { }

$script:quit = $false
$script:lineTask = [Console]::In.ReadLineAsync()
try {
	while (-not $script:quit) {
		$got = $false
		try { $got = $script:lineTask.Wait(20) } catch { $got = $true }
		if (-not $got) { continue }
		$line = $null
		try { $line = $script:lineTask.Result } catch { $line = $null }
		if ($null -eq $line) { break }
		$script:lineTask = [Console]::In.ReadLineAsync()
		$trim = $line.Trim()
		if (-not $trim) { continue }
		$id = $null
		try {
			$req = $trim | ConvertFrom-Json
			$id = $req.id
			$op = [string]$req.op
			if ($op -eq 'quit') {
				Close-MciAlias
				Reply $id $true
				$script:quit = $true
			} else {
				$value = Invoke-Request $req
				Reply $id $value
			}
		} catch {
			Write-Diag "request failed: $($_.Exception.Message)"
			Fail $id $_.Exception.Message
		}
	}
} finally {
	Close-MciAlias
}
