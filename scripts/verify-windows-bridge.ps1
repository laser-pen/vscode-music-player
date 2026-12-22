#requires -Version 5.1
<#
.SYNOPSIS
    Non-destructive live verification harness for the Windows Apple Music bridge.

.DESCRIPTION
    Spawns bridge/windows-music-bridge.ps1 over NDJSON stdin/stdout and verifies:
      - hide + state: Apple Music windows are cloaked (WS_EX_LAYERED alpha=0,
        WS_EX_TOOLWINDOW, off-screen, never foreground) and state returns valid JSON
      - volume round-trip: sets a test volume, verifies state, tests mute 0, and
        ALWAYS restores the original volume/mute in a finally block
      - pause/play round-trip (only while currently playing) and ALWAYS restores
        the original playing state
      - seek verification: seeks +1s (or current position near the end), checks the
        response and that the window stays hidden / non-foreground
      - verifies the foreground window before/after EVERY operation did not switch
        to Apple Music
      - clean quit shutdown

    Run with Windows PowerShell 5.1:
        powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\verify-windows-bridge.ps1
#>

$ErrorActionPreference = 'Stop'

Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class MpVerifyWin32 {
  public const long WS_EX_TOOLWINDOW = 0x00000080L;
  public const long WS_EX_APPWINDOW = 0x00040000L;
  public const long WS_EX_LAYERED = 0x00080000L;
  public const long WS_EX_NOACTIVATE = 0x08000000L;
  public const long LWA_ALPHA = 0x00000002L;

  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr hWnd, out uint key, out byte alpha, out uint flags);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);

  public static long GetExStyle(IntPtr hWnd) {
    if (IntPtr.Size == 8) { return GetWindowLongPtr64(hWnd, -20).ToInt64(); }
    return (long)GetWindowLong32(hWnd, -20);
  }

  public static string GetTitle(IntPtr hWnd) {
    try {
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) { return ""; }
      StringBuilder sb = new StringBuilder(len + 2);
      int n = GetWindowText(hWnd, sb, sb.Capacity);
      return n > 0 ? sb.ToString(0, n) : "";
    } catch { return ""; }
  }

  public static string GetClass(IntPtr hWnd) {
    try {
      StringBuilder sb = new StringBuilder(256);
      int n = GetClassName(hWnd, sb, sb.Capacity);
      return n > 0 ? sb.ToString(0, n) : "";
    } catch { return ""; }
  }

  public static long[] GetLayeredInfo(IntPtr hWnd) {
    uint key = 0;
    byte alpha = 0;
    uint flags = 0;
    try {
      if (GetLayeredWindowAttributes(hWnd, out key, out alpha, out flags)) {
        return new long[] { 1L, (long)alpha, (long)flags };
      }
    } catch { }
    return new long[] { 0L, 0L, 0L };
  }

  public static int[] GetRectValues(IntPtr hWnd) {
    RECT rc;
    if (!GetWindowRect(hWnd, out rc)) { return new int[] { 0, 0, 0, 0 }; }
    return new int[] { rc.Left, rc.Top, rc.Right, rc.Bottom };
  }

  public static bool IsOffscreen(IntPtr hWnd) {
    RECT rc;
    if (!GetWindowRect(hWnd, out rc)) { return false; }
    if (rc.Right <= 0 || rc.Bottom <= 0) { return true; }
    if (rc.Left <= -30000 && rc.Top <= -30000) { return true; }
    return false;
  }

  public static int GetPid(IntPtr hWnd) {
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    return (int)pid;
  }

  public static bool IsForeground(IntPtr hWnd) {
    return GetForegroundWindow() == hWnd;
  }

  public static bool PidIn(int pid, int[] pids) {
    if (pids == null) { return false; }
    for (int i = 0; i < pids.Length; i++) {
      if (pids[i] == pid) { return true; }
    }
    return false;
  }

  public static IntPtr[] GetTopLevelWindows(int[] pids) {
    List<IntPtr> list = new List<IntPtr>();
    if (pids == null || pids.Length == 0) { return list.ToArray(); }
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (!PidIn((int)pid, pids)) { return true; }
      RECT rc;
      if (!GetWindowRect(h, out rc)) { return true; }
      if ((rc.Right - rc.Left) <= 1 && (rc.Bottom - rc.Top) <= 1) { return true; }
      list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }
}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MpVMMDeviceEnumeratorCom { }

[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpVIMMDeviceCollection {
  [PreserveSig] int GetCount(out int count);
  [PreserveSig] int Item(int index, out MpVIMMDevice device);
}

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpVIMMDeviceEnumerator {
  [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out MpVIMMDeviceCollection devices);
  [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out MpVIMMDevice device);
  [PreserveSig] int GetDevice(string id, out MpVIMMDevice device);
  [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
  [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpVIMMDevice {
  [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  [PreserveSig] int OpenPropertyStore(int stgmAccess, out IntPtr props);
  [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetState(out int state);
}

[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpVIAudioSessionManager2 {
  [PreserveSig] int GetAudioSessionControl(IntPtr audioSessionGuid, int streamFlags, out IntPtr session);
  [PreserveSig] int GetSimpleAudioVolume(IntPtr audioSessionGuid, int streamFlags, out IntPtr volume);
  [PreserveSig] int GetSessionEnumerator(out MpVIAudioSessionEnumerator sessionEnum);
  [PreserveSig] int RegisterSessionNotification(IntPtr notify);
  [PreserveSig] int UnregisterSessionNotification(IntPtr notify);
  [PreserveSig] int RegisterDuckNotification(string name, IntPtr notify);
  [PreserveSig] int UnregisterDuckNotification(string name, IntPtr notify);
}

[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpVIAudioSessionEnumerator {
  [PreserveSig] int GetCount(out int count);
  [PreserveSig] int GetSession(int index, out MpVIAudioSessionControl session);
}

[ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpVIAudioSessionControl {
  [PreserveSig] int GetState(out int state);
  [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid eventContext);
  [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
  [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid eventContext);
  [PreserveSig] int GetGroupingParam(out Guid grouping);
  [PreserveSig] int SetGroupingParam(ref Guid grouping, ref Guid eventContext);
  [PreserveSig] int RegisterAudioSessionNotification(IntPtr notify);
  [PreserveSig] int UnregisterAudioSessionNotification(IntPtr notify);
}

[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpVIAudioSessionControl2 {
  [PreserveSig] int GetState(out int state);
  [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid eventContext);
  [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
  [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid eventContext);
  [PreserveSig] int GetGroupingParam(out Guid grouping);
  [PreserveSig] int SetGroupingParam(ref Guid grouping, ref Guid eventContext);
  [PreserveSig] int RegisterAudioSessionNotification(IntPtr notify);
  [PreserveSig] int UnregisterAudioSessionNotification(IntPtr notify);
  [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetProcessId(out int pid);
  [PreserveSig] int IsSystemSoundsSession();
  [PreserveSig] int SetDuckingPreference(bool optOut);
}

[ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpVISimpleAudioVolume {
  [PreserveSig] int SetMasterVolume(float level, ref Guid eventContext);
  [PreserveSig] int GetMasterVolume(out float level);
  [PreserveSig] int SetMute(bool mute, ref Guid eventContext);
  [PreserveSig] int GetMute(out bool mute);
}

public class MpVerifyAudio {
  private static bool PidIn(int pid, int[] pids) {
    if (pids == null) { return false; }
    for (int i = 0; i < pids.Length; i++) { if (pids[i] == pid) { return true; } }
    return false;
  }

  private static List<MpVIMMDevice> GetDevices() {
    List<MpVIMMDevice> list = new List<MpVIMMDevice>();
    List<string> seen = new List<string>();
    MpVIMMDeviceEnumerator enumerator = null;
    try { enumerator = (MpVIMMDeviceEnumerator)(new MpVMMDeviceEnumeratorCom()); } catch { return list; }
    int[] roles = new int[] { 0, 1 };
    for (int r = 0; r < roles.Length; r++) {
      try {
        MpVIMMDevice dev = null;
        if (enumerator.GetDefaultAudioEndpoint(0, roles[r], out dev) == 0 && dev != null) {
          string id = "";
          try { dev.GetId(out id); } catch { }
          if (id == null) { id = ""; }
          if (id.Length == 0 || !seen.Contains(id)) {
            if (id.Length > 0) { seen.Add(id); }
            list.Add(dev);
          }
        }
      } catch { }
    }
    if (list.Count == 0) {
      try {
        MpVIMMDeviceCollection coll = null;
        if (enumerator.EnumAudioEndpoints(0, 1, out coll) == 0 && coll != null) {
          int count = 0;
          coll.GetCount(out count);
          for (int i = 0; i < count; i++) {
            MpVIMMDevice dev = null;
            if (coll.Item(i, out dev) == 0 && dev != null) {
              string id = "";
              try { dev.GetId(out id); } catch { }
              if (id == null) { id = ""; }
              if (id.Length == 0 || !seen.Contains(id)) {
                if (id.Length > 0) { seen.Add(id); }
                list.Add(dev);
              }
            }
          }
        }
      } catch { }
    }
    return list;
  }

  public static int Restore(int[] pids, float level, bool muted) {
    if (level < 0f) { level = 0f; }
    if (level > 1f) { level = 1f; }
    int updated = 0;
    try {
      List<MpVIMMDevice> devices = GetDevices();
      for (int d = 0; d < devices.Count; d++) {
        try {
          MpVIMMDevice device = devices[d];
          Guid iid = typeof(MpVIAudioSessionManager2).GUID;
          object mgrObj = null;
          if (device.Activate(ref iid, 23, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) { continue; }
          MpVIAudioSessionManager2 mgr = (MpVIAudioSessionManager2)mgrObj;
          MpVIAudioSessionEnumerator sessions = null;
          if (mgr.GetSessionEnumerator(out sessions) != 0 || sessions == null) { continue; }
          int count = 0;
          sessions.GetCount(out count);
          for (int i = 0; i < count; i++) {
            MpVIAudioSessionControl ctrl = null;
            if (sessions.GetSession(i, out ctrl) != 0 || ctrl == null) { continue; }
            MpVIAudioSessionControl2 c2 = ctrl as MpVIAudioSessionControl2;
            if (c2 == null) { continue; }
            int pid = 0;
            try { c2.GetProcessId(out pid); } catch { }
            string inst = "";
            try { c2.GetSessionInstanceIdentifier(out inst); } catch { }
            if (inst == null) { inst = ""; }
            bool match = PidIn(pid, pids) ||
              inst.IndexOf("AppleMusicWin", StringComparison.OrdinalIgnoreCase) >= 0 ||
              inst.IndexOf("AMPLibraryAgent", StringComparison.OrdinalIgnoreCase) >= 0;
            if (!match) { continue; }
            MpVISimpleAudioVolume sv = ctrl as MpVISimpleAudioVolume;
            if (sv == null) { try { sv = c2 as MpVISimpleAudioVolume; } catch { } }
            if (sv == null) { continue; }
            Guid ctx = Guid.Empty;
            int hr1 = sv.SetMasterVolume(level, ref ctx);
            int hr2 = sv.SetMute(muted, ref ctx);
            if (hr1 == 0 && hr2 == 0) { updated++; }
          }
        } catch { }
      }
    } catch { }
    return updated;
  }
}
'@ | Out-Null

$script:bridgePath = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\bridge\windows-music-bridge.ps1'))
$script:proc = $null
$script:stdin = $null
$script:stdout = $null
$script:stderr = $null
$script:reqId = 0
$script:outTask = $null
$script:errTask = $null
$script:outClosed = $false
$script:stderrLines = New-Object System.Collections.ArrayList
$script:lastEvent = $null
$script:passCount = 0
$script:skipCount = 0
$script:restoreFailed = $false
$script:quitRequested = $false

function Write-Pass([string]$Message) {
	$script:passCount += 1
	Write-Host ("[PASS] " + $Message) -ForegroundColor Green
}

function Write-Skip([string]$Message) {
	$script:skipCount += 1
	Write-Host ("[SKIP] " + $Message) -ForegroundColor Yellow
}

function Write-Section([string]$Message) {
	Write-Host ("`n== " + $Message + " ==") -ForegroundColor Cyan
}

function Assert-Condition {
	param([bool]$Condition, [string]$Message)
	if (-not $Condition) { throw $Message }
	Write-Pass $Message
}

function Get-StderrSuffix {
	if ($script:stderrLines.Count -eq 0) { return '' }
	return ' (stderr: ' + ($script:stderrLines -join ' | ') + ')'
}

function Get-MusicPids {
	$pids = @()
	foreach ($name in @('AppleMusic', 'AMPLibraryAgent')) {
		$procs = @(Get-Process -Name $name -ErrorAction SilentlyContinue)
		foreach ($p in $procs) {
			$pids += [int]$p.Id
		}
	}
	return @($pids | Select-Object -Unique)
}

function Get-ForegroundInfo {
	$hwnd = [MpVerifyWin32]::GetForegroundWindow()
	$procId = 0
	if ($hwnd -ne [IntPtr]::Zero) {
		$procId = [MpVerifyWin32]::GetPid($hwnd)
	}
	$musicPids = @(Get-MusicPids)
	$isMusic = ($hwnd -ne [IntPtr]::Zero) -and ($musicPids -contains $procId)
	$title = ''
	if ($hwnd -ne [IntPtr]::Zero) {
		$title = [MpVerifyWin32]::GetTitle($hwnd)
	}
	$hex = '0'
	if ($hwnd -ne [IntPtr]::Zero) {
		$hex = '0x' + $hwnd.ToInt64().ToString('X')
	}
	return [pscustomobject]@{
		Handle  = $hwnd
		Hex     = $hex
		Pid     = $procId
		Title   = $title
		IsMusic = [bool]$isMusic
	}
}

function Assert-ForegroundNotMusic {
	param([string]$Label, $Before)
	$after = Get-ForegroundInfo
	if ($after.IsMusic) {
		throw ("foreground window switched to Apple Music after {0} (hwnd={1} pid={2} title='{3}')" -f $Label, $after.Hex, $after.Pid, $after.Title)
	}
	Write-Pass ("foreground after {0}: before=pid {1}{2} -> after=pid {3} ({4}, not Apple Music)" -f $Label, $Before.Pid, $(if ($Before.IsMusic) { ' [Apple Music]' } else { '' }), $after.Pid, $after.Hex)
}

function Get-MusicWindowReports {
	$pids = @(Get-MusicPids)
	$reports = @()
	if ($pids.Count -eq 0) { return $reports }
	$handles = [MpVerifyWin32]::GetTopLevelWindows([int[]]$pids)
	foreach ($h in $handles) {
		$ex = [MpVerifyWin32]::GetExStyle($h)
		$layered = [MpVerifyWin32]::GetLayeredInfo($h)
		$rect = [MpVerifyWin32]::GetRectValues($h)
		$reports += [pscustomobject]@{
			Handle        = $h
			Hex           = ('0x' + $h.ToInt64().ToString('X'))
			Pid           = [MpVerifyWin32]::GetPid($h)
			ClassName     = [MpVerifyWin32]::GetClass($h)
			Title         = [MpVerifyWin32]::GetTitle($h)
			Visible       = [bool][MpVerifyWin32]::IsWindowVisible($h)
			ExStyle       = [long]$ex
			IsLayered     = (($ex -band [MpVerifyWin32]::WS_EX_LAYERED) -ne 0)
			IsToolWindow  = (($ex -band [MpVerifyWin32]::WS_EX_TOOLWINDOW) -ne 0)
			IsNoActivate  = (($ex -band [MpVerifyWin32]::WS_EX_NOACTIVATE) -ne 0)
			IsAppWindow   = (($ex -band [MpVerifyWin32]::WS_EX_APPWINDOW) -ne 0)
			HasLayeredInfo = ([long]$layered[0] -eq 1L)
			Alpha         = [int]$layered[1]
			LayerFlags    = [long]$layered[2]
			HasAlphaFlag  = (([long]$layered[2] -band [MpVerifyWin32]::LWA_ALPHA) -ne 0)
			Offscreen     = [bool][MpVerifyWin32]::IsOffscreen($h)
			Foreground    = [bool][MpVerifyWin32]::IsForeground($h)
			Rect          = $rect
		}
	}
	return $reports
}

function Assert-MusicStealth([string]$Label) {
	$reports = @(Get-MusicWindowReports)
	$main = @($reports | Where-Object { $_.ClassName -ieq 'WinUIDesktopWin32WindowClass' })
	if ($main.Count -eq 0) {
		throw ("no Apple Music main window found while verifying {0} (is the client running?){1}" -f $Label, (Get-StderrSuffix))
	}
	$fg = Get-ForegroundInfo
	if ($fg.IsMusic) {
		throw ("foreground window is Apple Music while verifying {0} (hwnd={1} pid={2} title='{3}')" -f $Label, $fg.Hex, $fg.Pid, $fg.Title)
	}
	foreach ($w in $main) {
		if (-not $w.IsLayered) {
			throw ("Apple Music window {0} is missing WS_EX_LAYERED while verifying {1}" -f $w.Hex, $Label)
		}
		if (-not $w.IsToolWindow) {
			throw ("Apple Music window {0} is missing WS_EX_TOOLWINDOW while verifying {1}" -f $w.Hex, $Label)
		}
		if (-not $w.HasLayeredInfo -or -not $w.HasAlphaFlag -or $w.Alpha -ne 0) {
			throw ("Apple Music window {0} does not have layered alpha=0 while verifying {1} (hasInfo={2} alpha={3} flags={4})" -f $w.Hex, $Label, $w.HasLayeredInfo, $w.Alpha, $w.LayerFlags)
		}
		if (-not $w.Offscreen) {
			throw ("Apple Music window {0} is not off-screen while verifying {1} (rect=[{2}])" -f $w.Hex, $Label, ($w.Rect -join ','))
		}
		if ($w.Foreground) {
			throw ("Apple Music window {0} is the foreground window while verifying {1}" -f $w.Hex, $Label)
		}
	}
	foreach ($w in $reports) {
		if ($w.Visible) {
			$cloaked = ($w.HasLayeredInfo -and $w.HasAlphaFlag -and $w.Alpha -eq 0 -and $w.Offscreen)
			if (-not $cloaked) {
				throw ("visible Apple Music window {0} ({1}) is not cloaked off-screen while verifying {2} (alpha={3} offscreen={4} rect=[{5}])" -f $w.Hex, $w.ClassName, $Label, $w.Alpha, $w.Offscreen, ($w.Rect -join ','))
			}
		}
	}
	Write-Pass ("stealth window check ({0}): {1} main window(s) WS_EX_LAYERED alpha=0 + WS_EX_TOOLWINDOW + off-screen, foreground not Apple Music" -f $Label, $main.Count)
}

function Assert-StateObject {
	param($State, [string]$Label)
	if ($null -eq $State -or $State -isnot [System.Management.Automation.PSCustomObject]) {
		throw ("state op ({0}) did not return a JSON object" -f $Label)
	}
	foreach ($field in @('running', 'session', 'status', 'title', 'artist', 'album', 'positionMs', 'durationMs', 'volume', 'muted', 'audioBadge')) {
		if ($null -eq $State.PSObject.Properties[$field]) {
			throw ("state op ({0}) is missing field '{1}'" -f $Label, $field)
		}
	}
	if ($State.running -isnot [bool]) { throw ("state ({0}) field 'running' is not boolean" -f $Label) }
	if ($State.session -isnot [bool]) { throw ("state ({0}) field 'session' is not boolean" -f $Label) }
	if ($State.muted -isnot [bool]) { throw ("state ({0}) field 'muted' is not boolean" -f $Label) }
	if ($State.status -isnot [string]) { throw ("state ({0}) field 'status' is not a string" -f $Label) }
	if ($State.title -isnot [string]) { throw ("state ({0}) field 'title' is not a string" -f $Label) }
	if ($State.artist -isnot [string]) { throw ("state ({0}) field 'artist' is not a string" -f $Label) }
	if ($State.album -isnot [string]) { throw ("state ({0}) field 'album' is not a string" -f $Label) }
	if ($State.audioBadge -isnot [string]) { throw ("state ({0}) field 'audioBadge' is not a string" -f $Label) }
	if ([double]$State.positionMs -lt 0) { throw ("state ({0}) positionMs is negative: {1}" -f $Label, $State.positionMs) }
	if ([double]$State.durationMs -lt 0) { throw ("state ({0}) durationMs is negative: {1}" -f $Label, $State.durationMs) }
	if ([double]$State.volume -lt -1 -or [double]$State.volume -gt 1) {
		throw ("state ({0}) volume is out of range [-1,1]: {1}" -f $Label, $State.volume)
	}
}

function Drain-Stderr {
	while ($null -ne $script:errTask -and $script:errTask.IsCompleted) {
		$line = $null
		try { $line = $script:errTask.Result } catch { $line = $null }
		if ($null -eq $line) {
			$script:errTask = $null
			break
		}
		if ($line.Trim().Length -gt 0) {
			[void]$script:stderrLines.Add($line.Trim())
			while ($script:stderrLines.Count -gt 8) {
				$script:stderrLines.RemoveAt(0)
			}
		}
		try {
			$script:errTask = $script:stderr.ReadLineAsync()
		} catch {
			$script:errTask = $null
		}
	}
}

function Read-BridgeLine {
	param([int]$TimeoutMs = 20000)
	$deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
	while ($true) {
		Drain-Stderr
		if ($script:outClosed) {
			throw ("bridge stdout closed unexpectedly{0}" -f (Get-StderrSuffix))
		}
		if ($null -ne $script:outTask -and $script:outTask.IsCompleted) {
			$line = $null
			try { $line = $script:outTask.Result } catch { $line = $null }
			if ($null -eq $line) {
				$script:outClosed = $true
				continue
			}
			try {
				$script:outTask = $script:stdout.ReadLineAsync()
			} catch {
				$script:outClosed = $true
			}
			return $line
		}
		$remaining = [int][Math]::Max(0, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
		if ($remaining -le 0) {
			throw ("bridge response timed out after {0} ms{1}" -f $TimeoutMs, (Get-StderrSuffix))
		}
		$wait = [Math]::Min(25, $remaining)
		if ($null -ne $script:outTask) {
			[void]$script:outTask.Wait($wait)
		} else {
			Start-Sleep -Milliseconds $wait
		}
	}
}

function Invoke-BridgeOp {
	param(
		[Parameter(Mandatory = $true)][string]$Op,
		[hashtable]$Params = @{},
		[int]$TimeoutMs = 20000
	)
	if ($null -eq $script:proc -or $script:proc.HasExited) {
		throw ("bridge process is not running{0}" -f (Get-StderrSuffix))
	}
	$script:reqId += 1
	$reqId = $script:reqId
	$payload = [ordered]@{ id = $reqId; op = $Op }
	foreach ($key in $Params.Keys) {
		$payload[$key] = $Params[$key]
	}
	$json = $payload | ConvertTo-Json -Depth 10 -Compress
	try {
		$script:stdin.WriteLine($json)
		$script:stdin.Flush()
	} catch {
		throw ("failed to write bridge request '{0}': {1}{2}" -f $Op, $_.Exception.Message, (Get-StderrSuffix))
	}
	$deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
	while ($true) {
		$remaining = [int][Math]::Max(1, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
		if (($deadline - [DateTime]::UtcNow).TotalMilliseconds -le 0) {
			throw ("bridge op '{0}' timed out after {1} ms{2}" -f $Op, $TimeoutMs, (Get-StderrSuffix))
		}
		$line = Read-BridgeLine -TimeoutMs $remaining
		$trim = $line.Trim()
		if (-not $trim) { continue }
		$msg = $null
		try { $msg = $trim | ConvertFrom-Json } catch { continue }
		if ($null -eq $msg -or $msg -isnot [System.Management.Automation.PSCustomObject]) { continue }
		$hasId = ($null -ne $msg.PSObject.Properties['id'])
		$hasEvent = ($null -ne $msg.PSObject.Properties['event'])
		if ($hasEvent -and -not $hasId) {
			$script:lastEvent = $msg
			continue
		}
		if (-not $hasId) { continue }
		if ([int]$msg.id -ne $reqId) { continue }
		$ok = $false
		if ($null -ne $msg.PSObject.Properties['ok']) { $ok = [bool]$msg.ok }
		if ($ok) {
			if ($null -ne $msg.PSObject.Properties['value']) {
				return $msg.value
			}
			return $null
		}
		$errorText = 'bridge call failed'
		if ($null -ne $msg.PSObject.Properties['error'] -and $msg.error) {
			$errorText = [string]$msg.error
		}
		throw ("bridge op '{0}' failed: {1}" -f $Op, $errorText)
	}
}

function Invoke-VerifiedOp {
	param(
		[Parameter(Mandatory = $true)][string]$Label,
		[Parameter(Mandatory = $true)][string]$Op,
		[hashtable]$Params = @{},
		[int]$TimeoutMs = 20000
	)
	$before = Get-ForegroundInfo
	$result = Invoke-BridgeOp -Op $Op -Params $Params -TimeoutMs $TimeoutMs
	Start-Sleep -Milliseconds 120
	Assert-ForegroundNotMusic -Label $Label -Before $before
	Assert-MusicStealth -Label $Label
	return $result
}

function Wait-StateCondition {
	param(
		[Parameter(Mandatory = $true)][scriptblock]$Predicate,
		[Parameter(Mandatory = $true)][string]$Label,
		[int]$TimeoutMs = 5000
	)
	$deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
	while ($true) {
		$st = Invoke-VerifiedOp -Label ('state poll: ' + $Label) -Op 'state' -TimeoutMs 15000
		Assert-StateObject -State $st -Label ('state poll: ' + $Label)
		if (& $Predicate $st) {
			return $st
		}
		if ([DateTime]::UtcNow -ge $deadline) {
			throw ("state did not reach '{0}' within {1} ms (status='{2}' positionMs={3} durationMs={4} volume={5} muted={6})" -f $Label, $TimeoutMs, $st.status, $st.positionMs, $st.durationMs, $st.volume, $st.muted)
		}
		Start-Sleep -Milliseconds 250
	}
}

$exitCode = 0

try {
	Write-Section 'Starting bridge'
	if (-not (Test-Path -LiteralPath $script:bridgePath)) {
		throw ("bridge script not found: {0}" -f $script:bridgePath)
	}
	$winPs = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
	$psi = New-Object System.Diagnostics.ProcessStartInfo
	if (Test-Path -LiteralPath $winPs) {
		$psi.FileName = $winPs
	} else {
		$psi.FileName = 'powershell.exe'
	}
	$psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script:bridgePath + '"'
	$psi.UseShellExecute = $false
	$psi.CreateNoWindow = $true
	$psi.RedirectStandardInput = $true
	$psi.RedirectStandardOutput = $true
	$psi.RedirectStandardError = $true
	$psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
	$psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
	$script:proc = New-Object System.Diagnostics.Process
	$script:proc.StartInfo = $psi
	if (-not $script:proc.Start()) {
		throw 'failed to start bridge process'
	}
	$script:stdin = $script:proc.StandardInput
	$script:stdin.AutoFlush = $true
	$script:stdout = $script:proc.StandardOutput
	$script:stderr = $script:proc.StandardError
	$script:outTask = $script:stdout.ReadLineAsync()
	$script:errTask = $script:stderr.ReadLineAsync()
	Write-Pass ("spawned bridge pid={0}: {1}" -f $script:proc.Id, $script:bridgePath)

	Write-Section 'hide + state'
	$hideResult = Invoke-VerifiedOp -Label 'hide' -Op 'hide' -TimeoutMs 30000
	Assert-Condition -Condition ($hideResult -eq $true) -Message 'hide op returned true'

	$state = Invoke-VerifiedOp -Label 'state' -Op 'state' -TimeoutMs 30000
	Assert-StateObject -State $state -Label 'initial state'
	Write-Host ("  state: running={0} session={1} status='{2}' title='{3}' artist='{4}' positionMs={5} durationMs={6} volume={7} muted={8} audioBadge='{9}'" -f $state.running, $state.session, $state.status, $state.title, $state.artist, $state.positionMs, $state.durationMs, $state.volume, $state.muted, $state.audioBadge)
	Write-Pass 'hide + state returned valid JSON while Apple Music window stayed invisible and non-foreground'

	Write-Section 'Volume round-trip'
	$originalVolume = [double]$state.volume
	$originalMuted = [bool]$state.muted
	if ($originalVolume -lt 0) {
		Write-Skip ("Apple Music CoreAudio session is unavailable (state.volume=-1); skipping volume round-trip")
	} else {
		try {
			$target = 0.25
			if ([Math]::Abs($originalVolume - $target) -lt 0.01) {
				$target = 0.35
			}
			Write-Host ("  original volume={0} muted={1}; test target={2}" -f $originalVolume, $originalMuted, $target)
			$volRes = Invoke-VerifiedOp -Label ("volume={0}" -f $target) -Op 'volume' -Params @{ level = $target } -TimeoutMs 15000
			if ($null -eq $volRes -or $volRes -isnot [System.Management.Automation.PSCustomObject]) {
				throw 'volume op did not return a JSON object'
			}
			if ([Math]::Abs([double]$volRes.volume - $target) -gt 0.01) {
				throw ("volume op echoed unexpected level: {0}" -f $volRes.volume)
			}
			if ([bool]$volRes.muted) {
				throw 'volume op unexpectedly reported muted=true'
			}
			if (-not [bool]$volRes.applied) {
				Write-Host '  [WARN] bridge reported applied=false; waiting for queued volume via state' -ForegroundColor Yellow
			}
			$volState = Wait-StateCondition -Predicate {
				param($s)
				[Math]::Abs([double]$s.volume - $target) -le 0.01 -and -not [bool]$s.muted
			} -Label ("volume {0}" -f $target) -TimeoutMs 5000
			Write-Pass ("volume round-trip: state.volume={0} muted={1} matches target {2}" -f $volState.volume, $volState.muted, $target)

			$muteRes = Invoke-VerifiedOp -Label 'volume=0 (mute)' -Op 'volume' -Params @{ level = 0 } -TimeoutMs 15000
			if ($null -eq $muteRes -or $muteRes -isnot [System.Management.Automation.PSCustomObject]) {
				throw 'volume=0 op did not return a JSON object'
			}
			if ([Math]::Abs([double]$muteRes.volume) -gt 0.001) {
				throw ("volume=0 op echoed unexpected level: {0}" -f $muteRes.volume)
			}
			if (-not [bool]$muteRes.muted) {
				throw 'volume=0 op did not report muted=true'
			}
			$muteState = Wait-StateCondition -Predicate {
				param($s)
				[bool]$s.muted -or [double]$s.volume -le 0.001
			} -Label 'muted state' -TimeoutMs 5000
			Write-Pass ("mute round-trip: state.volume={0} muted={1}" -f $muteState.volume, $muteState.muted)
		} finally {
			try {
				$fgBeforeRestore = Get-ForegroundInfo
				$musicPids = [int[]]@(Get-MusicPids)
				$updated = 0
				try {
					$updated = [MpVerifyAudio]::Restore($musicPids, [float]$originalVolume, [bool]$originalMuted)
				} catch {
					$updated = 0
				}
				$restoredVia = ''
				if ($updated -gt 0) {
					$restoredVia = 'CoreAudio exact restore'
					Start-Sleep -Milliseconds 150
					Assert-ForegroundNotMusic -Label 'volume restore (CoreAudio)' -Before $fgBeforeRestore
					Assert-MusicStealth -Label 'volume restore (CoreAudio)'
				} elseif ($null -ne $script:proc -and -not $script:proc.HasExited) {
					[void](Invoke-VerifiedOp -Label 'volume restore (bridge)' -Op 'volume' -Params @{ level = $originalVolume } -TimeoutMs 15000)
					$restoredVia = 'bridge volume restore'
					if ($originalMuted) {
						throw ("could not restore muted={0} exactly (CoreAudio found no session); bridge restore leaves mute=false" -f $originalMuted)
					}
				} else {
					throw 'bridge process unavailable for restore'
				}
				$restoredState = Invoke-VerifiedOp -Label 'state after volume restore' -Op 'state' -TimeoutMs 15000
				Assert-StateObject -State $restoredState -Label 'post-restore state'
				if ([Math]::Abs([double]$restoredState.volume - $originalVolume) -gt 0.02 -or [bool]$restoredState.muted -ne $originalMuted) {
					throw ("post-restore state mismatch: volume={0} muted={1}, expected volume={2} muted={3}" -f $restoredState.volume, $restoredState.muted, $originalVolume, $originalMuted)
				}
				Write-Pass ("restored original volume={0} muted={1} ({2}); post-restore state matches" -f $originalVolume, $originalMuted, $restoredVia)
			} catch {
				$script:restoreFailed = $true
				Write-Host ("[FAIL] volume/mute restore failed: {0}" -f $_.Exception.Message) -ForegroundColor Red
			}
		}
	}

	Write-Section 'Playback pause/play round-trip'
	$initialStatus = [string]$state.status
	$wasPlaying = [bool]$state.session -and ($initialStatus -eq 'Playing')
	if (-not $wasPlaying) {
		Write-Skip ("Apple Music is not currently playing (session={0} status='{1}'); skipping pause/play round-trip" -f $state.session, $initialStatus)
	} else {
		try {
			$pauseRes = Invoke-VerifiedOp -Label 'pause' -Op 'pause' -TimeoutMs 15000
			Assert-StateObject -State $pauseRes -Label 'pause response'
			$pausedState = Wait-StateCondition -Predicate {
				param($s)
				[string]$s.status -eq 'Paused'
			} -Label 'Paused' -TimeoutMs 5000
			Write-Pass ("pause round-trip: status='{0}' title='{1}'" -f $pausedState.status, $pausedState.title)

			$playRes = Invoke-VerifiedOp -Label 'play' -Op 'play' -TimeoutMs 15000
			Assert-StateObject -State $playRes -Label 'play response'
			$playingState = Wait-StateCondition -Predicate {
				param($s)
				[string]$s.status -eq 'Playing'
			} -Label 'Playing' -TimeoutMs 5000
			Write-Pass ("play round-trip: status='{0}' title='{1}'" -f $playingState.status, $playingState.title)
		} finally {
			try {
				$current = Invoke-VerifiedOp -Label 'state before playback restore' -Op 'state' -TimeoutMs 15000
				Assert-StateObject -State $current -Label 'state before playback restore'
				if ([string]$current.status -ne 'Playing') {
					[void](Invoke-VerifiedOp -Label 'playback restore play' -Op 'play' -TimeoutMs 15000)
				}
				$restoredPlay = Wait-StateCondition -Predicate {
					param($s)
					[string]$s.status -eq 'Playing'
				} -Label 'restored Playing' -TimeoutMs 5000
				Write-Pass ("restored original playback state: status='{0}' title='{1}'" -f $restoredPlay.status, $restoredPlay.title)
			} catch {
				$script:restoreFailed = $true
				Write-Host ("[FAIL] playback state restore failed: {0}" -f $_.Exception.Message) -ForegroundColor Red
			}
		}
	}

	Write-Section 'Seek verification'
	$seekState = Invoke-VerifiedOp -Label 'state before seek' -Op 'state' -TimeoutMs 15000
	Assert-StateObject -State $seekState -Label 'state before seek'
	if (-not $seekState.session -or [double]$seekState.durationMs -le 0) {
		Write-Skip ("no active Apple Music session with a loaded track (session={0} durationMs={1}); skipping seek verification" -f $seekState.session, $seekState.durationMs)
	} else {
		$durationMs = [double]$seekState.durationMs
		$positionMs = [double]$seekState.positionMs
		$targetMs = $positionMs + 1000
		if ($targetMs -gt ($durationMs - 500)) {
			$targetMs = $positionMs
		}
		if ($targetMs -lt 0) { $targetMs = 0 }
		if ($targetMs -gt $durationMs) { $targetMs = $durationMs }
		$targetSeconds = [Math]::Round($targetMs / 1000.0, 3)
		$seekRes = Invoke-VerifiedOp -Label ("seek={0}s" -f $targetSeconds) -Op 'seek' -Params @{ seconds = $targetSeconds } -TimeoutMs 15000
		Assert-StateObject -State $seekRes -Label 'seek response'
		$seekedState = Wait-StateCondition -Predicate {
			param($s)
			[Math]::Abs([double]$s.positionMs - ($targetSeconds * 1000)) -le 4000
		} -Label ("seeked position ~{0}ms" -f ($targetSeconds * 1000)) -TimeoutMs 5000
		Write-Pass ("seek round-trip: status='{0}' positionMs={1} (target {2:0}ms)" -f $seekedState.status, $seekedState.positionMs, ($targetSeconds * 1000))
	}

	if ($script:restoreFailed) {
		$exitCode = 1
		Write-Host '[FAIL] one or more restore operations failed' -ForegroundColor Red
	}
} catch {
	$exitCode = 1
	Write-Host ("[FAIL] {0}" -f $_.Exception.Message) -ForegroundColor Red
	if ($_.ScriptStackTrace) {
		Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray
	}
} finally {
	if ($null -ne $script:proc) {
		if (-not $script:proc.HasExited -and -not $script:quitRequested) {
			try {
				$fgBeforeQuit = Get-ForegroundInfo
				$script:quitRequested = $true
				$quitRes = Invoke-BridgeOp -Op 'quit' -TimeoutMs 8000
				if ($quitRes -eq $true) {
					Write-Pass 'quit op returned true'
				} else {
					Write-Host ("[WARN] quit op returned unexpected value: {0}" -f $quitRes) -ForegroundColor Yellow
				}
				Assert-ForegroundNotMusic -Label 'quit' -Before $fgBeforeQuit
			} catch {
				Write-Host ("[FAIL] clean quit failed: {0}" -f $_.Exception.Message) -ForegroundColor Red
				$exitCode = 1
				try { $script:proc.Kill() } catch { }
			}
		}
		if (-not $script:proc.HasExited) {
			if (-not $script:proc.WaitForExit(5000)) {
				Write-Host '[FAIL] bridge did not exit within 5s after quit; killing process' -ForegroundColor Red
				try { $script:proc.Kill() } catch { }
				$exitCode = 1
			}
		}
		if ($script:proc.HasExited) {
			if ($script:proc.ExitCode -eq 0 -and $script:quitRequested) {
				Write-Pass 'bridge exited cleanly (exit code 0)'
			} elseif ($script:proc.ExitCode -ne 0) {
				Write-Host ("[FAIL] bridge exited with code {0}{1}" -f $script:proc.ExitCode, (Get-StderrSuffix)) -ForegroundColor Red
				$exitCode = 1
			} elseif (-not $script:quitRequested) {
				Write-Host '[FAIL] bridge exited before quit was requested' -ForegroundColor Red
				$exitCode = 1
			}
		}
		try { if ($null -ne $script:stdin) { $script:stdin.Close() } } catch { }
		try { $script:proc.Dispose() } catch { }
	}
}

Write-Section 'Summary'
Write-Host ("PASS={0} SKIP={1} RESTORE_FAILURES={2} EXIT={3}" -f $script:passCount, $script:skipCount, [int]$script:restoreFailed, $exitCode)
if ($exitCode -ne 0) {
	exit $exitCode
}
exit 0
