# Windows native Apple Music client bridge.
#
# Drives the installed Apple Music (UWP/MSIX) client over:
#   - `music://` deep links to open a song's album page
#   - UI Automation to activate the exact track row / transport controls
#   - Windows SMTC (Windows.Media.Control) for playback state and transport
#   - CoreAudio per-app session volume/mute
#
# Stealth: every Apple Music top-level window is cloaked (alpha=0, toolwindow,
# off-screen, taskbar tab deleted) so it never appears on screen, in the taskbar,
# or in Alt+Tab while WinUI 3 XAML + UI Automation stay alive.
#
# Protocol: one JSON object per line on stdin/stdout.
#   stdin : {"id":N,"op":"state"|"play"|"pause"|"toggle"|"next"|"previous"|"seek"|"volume"|"hide"|"playTrack"|"clearQueue"|"prepareTrack"|"queue"|"account"|"quit", ...}
#   stdout: {"id":N,"ok":true,"value":...} | {"id":N,"ok":false,"error":"..."}
#           {"event":"state","value":<WinRawState>}  (async state push)
# Diagnostics go to stderr so they never corrupt the protocol stream.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName UIAutomationClient | Out-Null
Add-Type -AssemblyName UIAutomationTypes | Out-Null
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null

Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public class MpWin32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hWnd, uint crKey, byte bAlpha, uint dwFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] private static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

  public static long GetWindowLongPtrValue(IntPtr hwnd, int index) {
    if (IntPtr.Size == 8) { return GetWindowLongPtr64(hwnd, index).ToInt64(); }
    return (long)GetWindowLong32(hwnd, index);
  }
  public static IntPtr SetWindowLongPtrValue(IntPtr hwnd, int index, long value) {
    if (IntPtr.Size == 8) { return SetWindowLongPtr64(hwnd, index, new IntPtr(value)); }
    return new IntPtr(SetWindowLong32(hwnd, index, (int)value));
  }
  public static string GetWindowClassName(IntPtr hwnd) {
    try {
      StringBuilder sb = new StringBuilder(256);
      int n = GetClassName(hwnd, sb, sb.Capacity);
      return n > 0 ? sb.ToString(0, n) : "";
    } catch { return ""; }
  }
  public static string GetWindowTitle(IntPtr hwnd) {
    try {
      int len = GetWindowTextLength(hwnd);
      if (len <= 0) { return ""; }
      StringBuilder sb = new StringBuilder(len + 2);
      int n = GetWindowText(hwnd, sb, sb.Capacity);
      return n > 0 ? sb.ToString(0, n) : "";
    } catch { return ""; }
  }
  public static bool PidIn(int pid, int[] pids) {
    if (pids == null) { return false; }
    for (int i = 0; i < pids.Length; i++) { if (pids[i] == pid) { return true; } }
    return false;
  }
  public static IntPtr FindMusicMainWindow(int[] pids) {
    if (pids == null || pids.Length == 0) { return IntPtr.Zero; }
    IntPtr bestTitledMain = IntPtr.Zero;
    IntPtr bestMain = IntPtr.Zero;
    IntPtr bestTitledOther = IntPtr.Zero;
    int bestMainArea = -1;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (!PidIn((int)pid, pids)) { return true; }
      string cls = GetWindowClassName(h);
      if (cls.IndexOf("PopupWindowSiteBridge", StringComparison.OrdinalIgnoreCase) >= 0) { return true; }
      MpWin32.RECT rc;
      if (!GetWindowRect(h, out rc)) { return true; }
      int w = rc.Right - rc.Left;
      int ht = rc.Bottom - rc.Top;
      if (w <= 1 && ht <= 1) { return true; }
      string title = GetWindowTitle(h);
      bool titled = title.IndexOf("Apple Music", StringComparison.OrdinalIgnoreCase) >= 0;
      bool mainClass = string.Equals(cls, "WinUIDesktopWin32WindowClass", StringComparison.OrdinalIgnoreCase);
      if (mainClass) {
        if (titled) {
          if (bestTitledMain == IntPtr.Zero || (IsIconic(bestTitledMain) && !IsIconic(h))) { bestTitledMain = h; }
        } else {
          int area = w * ht;
          if (bestMain == IntPtr.Zero || (IsIconic(bestMain) && !IsIconic(h)) ||
              ((!IsIconic(bestMain)) == (!IsIconic(h)) && area > bestMainArea)) {
            bestMain = h; bestMainArea = area;
          }
        }
      } else if (titled) {
        if (bestTitledOther == IntPtr.Zero || (IsIconic(bestTitledOther) && !IsIconic(h))) { bestTitledOther = h; }
      }
      return true;
    }, IntPtr.Zero);
    if (bestTitledMain != IntPtr.Zero) { return bestTitledMain; }
    if (bestMain != IntPtr.Zero) { return bestMain; }
    return bestTitledOther;
  }
  public static IntPtr FindFallbackWindow(IntPtr excludeHwnd, int[] excludePids) {
    IntPtr best = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (h == excludeHwnd || !IsWindowVisible(h) || IsIconic(h)) { return true; }
      if (GetWindowTextLength(h) <= 0) { return true; }
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (PidIn((int)pid, excludePids)) { return true; }
      long ex = GetWindowLongPtrValue(h, -20);
      if ((ex & 0x00000080L) != 0) { return true; }
      if (GetWindow(h, 4) != IntPtr.Zero) { return true; }
      best = h;
      return false;
    }, IntPtr.Zero);
    return best;
  }
  public static IntPtr FindFallbackWindow(IntPtr excludeHwnd, int excludePid) {
    return FindFallbackWindow(excludeHwnd, new int[] { excludePid });
  }
  public static bool ForceForeground(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) { return false; }
    return SetForegroundWindow(hwnd);
  }
  public static void HideFromTaskbar(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) { return; }
    long ex = GetWindowLongPtrValue(hwnd, -20);
    long next = (ex | 0x00000080L) & ~0x00040000L;
    if (next != ex) {
      SetWindowLongPtrValue(hwnd, -20, next);
      SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0020 | 0x0040);
    }
  }
}

[ComImport, Guid("56FDF342-FD6D-11d0-958A-006097C9A090"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface MpITaskbarList {
  [PreserveSig] int HrInit();
  [PreserveSig] int AddTab(IntPtr hwnd);
  [PreserveSig] int DeleteTab(IntPtr hwnd);
  [PreserveSig] int ActivateTab(IntPtr hwnd);
  [PreserveSig] int SetActiveAlt(IntPtr hwnd);
}

[ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090"), ClassInterface(ClassInterfaceType.None)]
public class MpTaskbarListCom { }

public static class MpStealthGuard {
  private const int GWL_EXSTYLE = -20;
  private const long WS_EX_TRANSPARENT = 0x00000020L;
  private const long WS_EX_TOOLWINDOW = 0x00000080L;
  private const long WS_EX_APPWINDOW = 0x00040000L;
  private const long WS_EX_LAYERED = 0x00080000L;
  private const long WS_EX_NOACTIVATE = 0x08000000L;
  private const uint LWA_ALPHA = 0x00000002;
  private const uint SWP_FLAGS = 0x0001 | 0x0010 | 0x0200 | 0x0020 | 0x4000;
  private const uint SWP_FLAGS_NO_FRAME = 0x0001 | 0x0010 | 0x0200 | 0x4000;
  private const int SW_SHOWNOACTIVATE = 4;
  private const int SW_HIDE = 0;

  private static readonly object cloakLock = new object();
  private static readonly object queueLock = new object();
  private static readonly Queue<IntPtr> tabQueue = new Queue<IntPtr>();
  private static readonly Dictionary<IntPtr, bool> seenWindows = new Dictionary<IntPtr, bool>();
  private static Thread worker = null;
  private static Mutex guardMutex = null;
  private static volatile bool running = false;
  private static long boostUntilTicks = 0L;
  private static AutoResetEvent wake = new AutoResetEvent(false);
  private static IntPtr lastUserFg = IntPtr.Zero;
  private static long lastRestoreTicks = 0L;

  public static void Start() {
    lock (cloakLock) {
      if (worker != null) { return; }
      bool createdNew = false;
      try {
        guardMutex = new Mutex(true, "Local\\MusicPlayerWinStealthGuard", out createdNew);
        if (!createdNew) {
          try { guardMutex.Dispose(); } catch { }
          guardMutex = null;
          return;
        }
      } catch {
        guardMutex = null;
      }
      running = true;
      worker = new Thread(new ThreadStart(WorkerLoop));
      worker.SetApartmentState(ApartmentState.STA);
      worker.IsBackground = true;
      worker.Start();
    }
  }

  public static void Stop() {
    running = false;
    try { wake.Set(); } catch { }
    Thread t = worker;
    if (t != null) { try { t.Join(600); } catch { } }
    worker = null;
    Mutex m = guardMutex;
    guardMutex = null;
    if (m != null) {
      try { m.ReleaseMutex(); } catch { }
      try { m.Dispose(); } catch { }
    }
  }

  public static void Boost(int durationMs) {
    int capped = Math.Min(Math.Max(0, durationMs), 4500);
    long ticks = DateTime.UtcNow.Ticks + (long)capped * TimeSpan.TicksPerMillisecond;
    Interlocked.Exchange(ref boostUntilTicks, ticks);
    try { wake.Set(); } catch { }
  }

  public static void EnforceNow() {
    try {
      Start();
      Boost(600);
      if (Monitor.TryEnter(cloakLock, 50)) {
        try {
          int[] pids = GetMusicPids();
          CloakAll(pids, null, false);
          TrackForeground(pids, true);
        } finally {
          Monitor.Exit(cloakLock);
        }
      }
      try { wake.Set(); } catch { }
    } catch { }
  }

  private static void AddProcessIds(List<int> ids, string name) {
    try {
      Process[] procs = Process.GetProcessesByName(name);
      for (int i = 0; i < procs.Length; i++) {
        try {
          int id = procs[i].Id;
          if (!ids.Contains(id)) { ids.Add(id); }
        } catch { }
        try { procs[i].Dispose(); } catch { }
      }
    } catch { }
  }

  private static int[] GetMusicPids() {
    List<int> ids = new List<int>();
    AddProcessIds(ids, "AppleMusic");
    return ids.ToArray();
  }

  private static void WorkerLoop() {
    MpITaskbarList taskbar = null;
    try {
      taskbar = (MpITaskbarList)new MpTaskbarListCom();
      taskbar.HrInit();
    } catch { taskbar = null; }
    while (running) {
      bool boosted = DateTime.UtcNow.Ticks < Interlocked.Read(ref boostUntilTicks);
      try {
        int[] pids = GetMusicPids();
        DrainTabQueue(taskbar);
        CloakAll(pids, taskbar, true);
        TrackForeground(pids, boosted);
      } catch { }
      try { wake.WaitOne(boosted ? 50 : 250); } catch { Thread.Sleep(boosted ? 50 : 250); }
    }
  }

  private static void DrainTabQueue(MpITaskbarList taskbar) {
    while (true) {
      IntPtr h = IntPtr.Zero;
      bool has = false;
      lock (queueLock) {
        if (tabQueue.Count > 0) { h = tabQueue.Dequeue(); has = true; }
      }
      if (!has) { break; }
      if (taskbar != null && h != IntPtr.Zero) {
        try { taskbar.DeleteTab(h); } catch { }
      }
    }
  }

  private static void EnqueueTab(IntPtr h) {
    if (h == IntPtr.Zero) { return; }
    lock (queueLock) {
      if (tabQueue.Count < 4096) { tabQueue.Enqueue(h); }
    }
  }

  private static bool ApplyStealthStyles(IntPtr h) {
    long ex = MpWin32.GetWindowLongPtrValue(h, GWL_EXSTYLE);
    long next = (ex | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED) & ~WS_EX_APPWINDOW;
    if (next != ex) {
      MpWin32.SetWindowLongPtrValue(h, GWL_EXSTYLE, next);
      return true;
    }
    return false;
  }

  private static void CloakMain(IntPtr h, MpITaskbarList taskbar, bool fromWorker) {
    bool changed = ApplyStealthStyles(h);
    bool restored = false;
    if (MpWin32.IsIconic(h)) {
      MpWin32.ShowWindowAsync(h, SW_SHOWNOACTIVATE);
      restored = true;
    }
    MpWin32.RECT rc;
    MpWin32.GetWindowRect(h, out rc);
    if (changed || restored || rc.Left > -10000 || rc.Top > -10000) {
      MpWin32.SetWindowPos(h, (IntPtr)1, -32000, -32000, 0, 0, changed ? SWP_FLAGS : SWP_FLAGS_NO_FRAME);
      MpWin32.SetLayeredWindowAttributes(h, 0, 0, LWA_ALPHA);
    }
    bool first = false;
    lock (cloakLock) {
      if (!seenWindows.ContainsKey(h)) { seenWindows[h] = true; first = true; }
    }
    if (first || changed || restored) {
      if (fromWorker && taskbar != null) {
        try { taskbar.DeleteTab(h); } catch { }
      } else {
        EnqueueTab(h);
      }
    }
  }

  private static void CloakPopup(IntPtr h, MpITaskbarList taskbar, bool fromWorker) {
    bool changed = ApplyStealthStyles(h);
    bool visible = MpWin32.IsWindowVisible(h);
    bool first = false;
    lock (cloakLock) {
      if (!seenWindows.ContainsKey(h)) { seenWindows[h] = true; first = true; }
    }
    if (first || changed || visible) {
      MpWin32.SetLayeredWindowAttributes(h, 0, 0, LWA_ALPHA);
      if (visible) {
        MpWin32.ShowWindowAsync(h, SW_HIDE);
      }
      if (fromWorker && taskbar != null) {
        try { taskbar.DeleteTab(h); } catch { }
      } else {
        EnqueueTab(h);
      }
    }
  }

  private static void CloakOther(IntPtr h, MpITaskbarList taskbar, bool fromWorker) {
    bool changed = ApplyStealthStyles(h);
    MpWin32.RECT rc;
    MpWin32.GetWindowRect(h, out rc);
    if (changed || rc.Left > -10000 || rc.Top > -10000) {
      MpWin32.SetWindowPos(h, (IntPtr)1, -32000, -32000, 0, 0, changed ? SWP_FLAGS : SWP_FLAGS_NO_FRAME);
      MpWin32.SetLayeredWindowAttributes(h, 0, 0, LWA_ALPHA);
    }
    bool first = false;
    lock (cloakLock) {
      if (!seenWindows.ContainsKey(h)) { seenWindows[h] = true; first = true; }
    }
    if (first || changed) {
      if (fromWorker && taskbar != null) {
        try { taskbar.DeleteTab(h); } catch { }
      } else {
        EnqueueTab(h);
      }
    }
  }

  private static void CloakAll(int[] pids, MpITaskbarList taskbar, bool fromWorker) {
    if (pids == null || pids.Length == 0) { return; }
    lock (cloakLock) {
      MpWin32.EnumWindows(delegate(IntPtr h, IntPtr l) {
        uint pid;
        MpWin32.GetWindowThreadProcessId(h, out pid);
        if (!MpWin32.PidIn((int)pid, pids)) { return true; }
        string cls = MpWin32.GetWindowClassName(h);
        bool isMain = string.Equals(cls, "WinUIDesktopWin32WindowClass", StringComparison.OrdinalIgnoreCase);
        bool isPopup = cls.IndexOf("PopupWindowSiteBridge", StringComparison.OrdinalIgnoreCase) >= 0;
        MpWin32.RECT rc;
        bool hasRect = MpWin32.GetWindowRect(h, out rc);
        bool tiny = hasRect && (rc.Right - rc.Left) <= 1 && (rc.Bottom - rc.Top) <= 1;
        if (isMain) {
          CloakMain(h, taskbar, fromWorker);
        } else if (isPopup) {
          CloakPopup(h, taskbar, fromWorker);
        } else if (!tiny && MpWin32.IsWindowVisible(h)) {
          CloakOther(h, taskbar, fromWorker);
        }
        return true;
      }, IntPtr.Zero);
    }
  }

  private static void TrackForeground(int[] pids, bool allowRestore) {
    IntPtr fg = MpWin32.GetForegroundWindow();
    if (fg == IntPtr.Zero) { return; }
    uint pid;
    MpWin32.GetWindowThreadProcessId(fg, out pid);
    if (MpWin32.PidIn((int)pid, pids)) {
      if (allowRestore) {
        long nowTicks = DateTime.UtcNow.Ticks;
        if (nowTicks - Interlocked.Read(ref lastRestoreTicks) >= 250 * TimeSpan.TicksPerMillisecond) {
          Interlocked.Exchange(ref lastRestoreTicks, nowTicks);
          IntPtr target = lastUserFg;
          bool targetBad = target == IntPtr.Zero || !MpWin32.IsWindow(target) || target == fg;
          if (!targetBad) {
            uint tpid;
            MpWin32.GetWindowThreadProcessId(target, out tpid);
            if (MpWin32.PidIn((int)tpid, pids)) { targetBad = true; }
          }
          if (targetBad) { target = MpWin32.FindFallbackWindow(fg, pids); }
          if (target != IntPtr.Zero && target != fg) {
            MpWin32.ForceForeground(target);
          }
        }
      }
      MpWin32.SetWindowPos(fg, (IntPtr)1, -32000, -32000, 0, 0, SWP_FLAGS_NO_FRAME);
    } else {
      if (MpWin32.IsWindowVisible(fg) && MpWin32.GetWindow(fg, 4) == IntPtr.Zero) {
        long ex = MpWin32.GetWindowLongPtrValue(fg, GWL_EXSTYLE);
        if ((ex & WS_EX_TOOLWINDOW) == 0 && MpWin32.GetWindowTitle(fg).Length > 0) {
          lastUserFg = fg;
        }
      }
    }
  }
}
'@ | Out-Null

Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MpMMDeviceEnumeratorCom { }

[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpIMMDeviceCollection {
  [PreserveSig] int GetCount(out int count);
  [PreserveSig] int Item(int index, out MpIMMDevice device);
}

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpIMMDeviceEnumerator {
  [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out MpIMMDeviceCollection devices);
  [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out MpIMMDevice device);
  [PreserveSig] int GetDevice(string id, out MpIMMDevice device);
  [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
  [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpIMMDevice {
  [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  [PreserveSig] int OpenPropertyStore(int stgmAccess, out IntPtr props);
  [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetState(out int state);
}

[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpIAudioSessionManager2 {
  [PreserveSig] int GetAudioSessionControl(IntPtr audioSessionGuid, int streamFlags, out IntPtr session);
  [PreserveSig] int GetSimpleAudioVolume(IntPtr audioSessionGuid, int streamFlags, out IntPtr volume);
  [PreserveSig] int GetSessionEnumerator(out MpIAudioSessionEnumerator sessionEnum);
  [PreserveSig] int RegisterSessionNotification(IntPtr notify);
  [PreserveSig] int UnregisterSessionNotification(IntPtr notify);
  [PreserveSig] int RegisterDuckNotification(string name, IntPtr notify);
  [PreserveSig] int UnregisterDuckNotification(IntPtr notify);
}

[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpIAudioSessionEnumerator {
  [PreserveSig] int GetCount(out int count);
  [PreserveSig] int GetSession(int index, out MpIAudioSessionControl session);
}

[ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface MpIAudioSessionControl {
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
interface MpIAudioSessionControl2 {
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
interface MpISimpleAudioVolume {
  [PreserveSig] int SetMasterVolume(float level, ref Guid eventContext);
  [PreserveSig] int GetMasterVolume(out float level);
  [PreserveSig] int SetMute(bool mute, ref Guid eventContext);
  [PreserveSig] int GetMute(out bool mute);
}

public class MpCoreAudio {
  private class SessionEntry {
    public MpISimpleAudioVolume Volume;
    public int State;
    public string Inst;
    public int Pid;
    public bool InstMatch;
    public bool PidMatch;
  }

  private static bool PidIn(int pid, int[] pids) {
    if (pids == null) { return false; }
    for (int i = 0; i < pids.Length; i++) { if (pids[i] == pid) { return true; } }
    return false;
  }

  private static bool IsInstMatch(string inst, string needle) {
    if (string.IsNullOrEmpty(inst)) { return false; }
    if (!string.IsNullOrEmpty(needle) && inst.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) { return true; }
    if (inst.IndexOf("AppleMusicWin", StringComparison.OrdinalIgnoreCase) >= 0) { return true; }
    if (inst.IndexOf("AMPLibraryAgent", StringComparison.OrdinalIgnoreCase) >= 0) { return true; }
    return false;
  }

  private static int Rank(SessionEntry e) {
    bool active = (e.State == 1);
    if (active && e.InstMatch) { return 3; }
    if (active && e.PidMatch) { return 2; }
    if (e.InstMatch) { return 1; }
    return 0;
  }

  private static List<MpIMMDevice> GetDevices() {
    List<MpIMMDevice> list = new List<MpIMMDevice>();
    List<string> seen = new List<string>();
    MpIMMDeviceEnumerator enumerator = null;
    try { enumerator = (MpIMMDeviceEnumerator)(new MpMMDeviceEnumeratorCom()); } catch { return list; }
    int[] roles = new int[] { 0, 1 };
    for (int r = 0; r < roles.Length; r++) {
      try {
        MpIMMDevice dev = null;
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
        MpIMMDeviceCollection coll = null;
        if (enumerator.EnumAudioEndpoints(0, 1, out coll) == 0 && coll != null) {
          int count = 0;
          coll.GetCount(out count);
          for (int i = 0; i < count; i++) {
            MpIMMDevice dev = null;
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

  private static List<SessionEntry> Collect(string needle, int[] pids) {
    List<SessionEntry> found = new List<SessionEntry>();
    List<MpIMMDevice> devices = GetDevices();
    for (int d = 0; d < devices.Count; d++) {
      try {
        MpIMMDevice device = devices[d];
        Guid iid = typeof(MpIAudioSessionManager2).GUID;
        object mgrObj = null;
        if (device.Activate(ref iid, 23, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) { continue; }
        MpIAudioSessionManager2 mgr = (MpIAudioSessionManager2)mgrObj;
        MpIAudioSessionEnumerator sessions = null;
        if (mgr.GetSessionEnumerator(out sessions) != 0 || sessions == null) { continue; }
        int count = 0;
        sessions.GetCount(out count);
        for (int i = 0; i < count; i++) {
          MpIAudioSessionControl ctrl = null;
          if (sessions.GetSession(i, out ctrl) != 0 || ctrl == null) { continue; }
          MpIAudioSessionControl2 c2 = ctrl as MpIAudioSessionControl2;
          if (c2 == null) { continue; }
          int state = 0;
          try { c2.GetState(out state); } catch { }
          int pid = 0;
          try { c2.GetProcessId(out pid); } catch { }
          string inst = "";
          try { c2.GetSessionInstanceIdentifier(out inst); } catch { }
          if (inst == null) { inst = ""; }
          bool instMatch = IsInstMatch(inst, needle);
          bool pidMatch = PidIn(pid, pids);
          if (!instMatch && !pidMatch) { continue; }
          MpISimpleAudioVolume sv = ctrl as MpISimpleAudioVolume;
          if (sv == null) { try { sv = c2 as MpISimpleAudioVolume; } catch { } }
          if (sv == null) { continue; }
          SessionEntry e = new SessionEntry();
          e.Volume = sv;
          e.State = state;
          e.Inst = inst;
          e.Pid = pid;
          e.InstMatch = instMatch;
          e.PidMatch = pidMatch;
          found.Add(e);
        }
      } catch { }
    }
    return found;
  }

  private static bool UpdateSessions(List<SessionEntry> sessions, float level, bool mute, bool setMute) {
    if (sessions == null || sessions.Count == 0) { return false; }
    sessions.Sort(delegate(SessionEntry a, SessionEntry b) {
      return Rank(b).CompareTo(Rank(a));
    });
    bool usableUpdated = false;
    for (int i = 0; i < sessions.Count; i++) {
      SessionEntry e = sessions[i];
      try {
        Guid ctx = Guid.Empty;
        int hr = 0;
        if (level >= 0f) {
          hr = e.Volume.SetMasterVolume(level, ref ctx);
        } else {
          hr = 0;
        }
        if (setMute) {
          int hr2 = e.Volume.SetMute(mute, ref ctx);
          if (hr == 0 && hr2 != 0 && level < 0f) { hr = hr2; }
        }
        if (hr == 0 && Rank(e) >= 1) { usableUpdated = true; }
      } catch { }
    }
    return usableUpdated;
  }

  public static float GetVolumeInfo(string needle, int[] pids, out bool muted) {
    muted = false;
    try {
      List<SessionEntry> sessions = Collect(needle, pids);
      if (sessions.Count == 0) { return -1f; }
      SessionEntry best = null;
      int bestRank = -1;
      for (int i = 0; i < sessions.Count; i++) {
        int r = Rank(sessions[i]);
        if (r > bestRank) { bestRank = r; best = sessions[i]; }
      }
      if (best == null || best.Volume == null) { return -1f; }
      float level = 1f;
      int hr = best.Volume.GetMasterVolume(out level);
      bool m = false;
      try { best.Volume.GetMute(out m); } catch { }
      if (hr != 0) { return -1f; }
      muted = m;
      if (level < 0f) { level = 0f; }
      if (level > 1f) { level = 1f; }
      return level;
    } catch {
      muted = false;
      return -1f;
    }
  }

  public static float GetVolume(string needle, int[] pids) {
    bool muted = false;
    return GetVolumeInfo(needle, pids, out muted);
  }

  public static bool GetMuted(string needle, int[] pids) {
    bool muted = false;
    GetVolumeInfo(needle, pids, out muted);
    return muted;
  }

  public static bool SetVolume(string needle, int[] pids, float level) {
    if (level < 0f) { level = 0f; }
    if (level > 1f) { level = 1f; }
    bool mute = level <= 0.001f;
    try {
      List<SessionEntry> sessions = Collect(needle, pids);
      if (sessions.Count == 0) { return false; }
      return UpdateSessions(sessions, level, mute, true);
    } catch {
      return false;
    }
  }

  public static bool RestoreVolume(string needle, int[] pids, float level, bool muted) {
    if (level < 0f) { level = 0f; }
    if (level > 1f) { level = 1f; }
    try {
      List<SessionEntry> sessions = Collect(needle, pids);
      if (sessions.Count == 0) { return false; }
      return UpdateSessions(sessions, level, muted, true);
    } catch {
      return false;
    }
  }

  public static bool SetMuteOnly(string needle, int[] pids, bool muted) {
    try {
      List<SessionEntry> sessions = Collect(needle, pids);
      if (sessions.Count == 0) { return false; }
      return UpdateSessions(sessions, -1f, muted, true);
    } catch {
      return false;
    }
  }
}
'@ | Out-Null

[MpWin32]::SetProcessDPIAware() | Out-Null

$script:asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
	$_.Name -eq 'AsTask' -and
	$_.GetParameters().Count -eq 1 -and
	$_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
$script:smtcManager = $null
$script:smtcLoaded = $false
$script:pendingVolume = $null
$script:suppressPendingVolume = $false
$script:lastBadgeTitle = ''
$script:badgeCache = ''
$script:cachedPids = [int[]]@()
$script:cachedPidsAt = [DateTime]::MinValue
$script:cachedRunning = $false
$script:cachedHwnd = [IntPtr]::Zero
$script:cachedWin = $null
$script:cachedScrubber = $null
$script:togglesCleared = $false
$script:autoplayDisabled = $false
$script:preparedCatalogId = ''
$script:preparedPageSig = ''
$script:preparedAlbumKey = ''
$script:lastPlayedCatalogId = ''
$script:lastPlayedAlbumCatalogId = ''
$script:lastPlayedAlbumKey = ''

function Write-Diag([string]$message) {
	[Console]::Error.WriteLine("[win-music] $message")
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

function Emit-Event([string]$name, $value) {
	try {
		$payload = @{ event = $name; value = $value } | ConvertTo-Json -Depth 10 -Compress
		[Console]::Out.WriteLine($payload)
		[Console]::Out.Flush()
	} catch { }
}

function Await-Op($op, $type) {
	$task = $script:asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
	$task.Wait(15000) | Out-Null
	return $task.Result
}

function Initialize-Smtc {
	if ($script:smtcLoaded) { return }
	$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
	$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
	$null = [Windows.Media.MediaPlaybackAutoRepeatMode, Windows.Media, ContentType = WindowsRuntime]
	$script:smtcLoaded = $true
}

function Request-SmtcManager {
	Initialize-Smtc
	$script:smtcManager = Await-Op ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
	return $script:smtcManager
}

function Get-SmtcSession {
	Initialize-Smtc
	if (-not $script:smtcManager) { Request-SmtcManager | Out-Null }
	foreach ($s in $script:smtcManager.GetSessions()) {
		if ($s.SourceAppUserModelId -like '*AppleMusic*') { return $s }
	}
	# A newly launched client may not be in a cached manager snapshot yet.
	$proc = Get-Process AppleMusic -ErrorAction SilentlyContinue | Select-Object -First 1
	if ($proc) {
		Request-SmtcManager | Out-Null
		foreach ($s in $script:smtcManager.GetSessions()) {
			if ($s.SourceAppUserModelId -like '*AppleMusic*') { return $s }
		}
	}
	return $null
}

function Wait-SmtcSession([double]$seconds = 3) {
	$deadline = (Get-Date).AddSeconds($seconds)
	while ($true) {
		$s = Get-SmtcSession
		if ($s) { return $s }
		if ((Get-Date) -ge $deadline) { return $null }
		Start-Sleep -Milliseconds 150
	}
}

function Get-MusicAppPids([switch]$Force) {
	$now = [DateTime]::UtcNow
	if (-not $Force -and $script:cachedPids.Length -gt 0 -and ($now - $script:cachedPidsAt).TotalMilliseconds -lt 1500) {
		return $script:cachedPids
	}
	$ids = New-Object System.Collections.ArrayList
	$hasMain = $false
	foreach ($p in Get-Process AppleMusic, AMPLibraryAgent -ErrorAction SilentlyContinue) {
		if ($p.ProcessName -eq 'AppleMusic') { $hasMain = $true }
		[void]$ids.Add([int]$p.Id)
	}
	$script:cachedPids = [int[]]$ids.ToArray()
	$script:cachedRunning = $hasMain
	$script:cachedPidsAt = $now
	return $script:cachedPids
}

function Get-MusicHwnd {
	if ($script:cachedHwnd -ne [IntPtr]::Zero) {
		try {
			if ([MpWin32]::IsWindow($script:cachedHwnd)) {
				$pids = Get-MusicAppPids
				[uint32]$wpid = 0
				[MpWin32]::GetWindowThreadProcessId($script:cachedHwnd, [ref]$wpid) | Out-Null
				if ([MpWin32]::PidIn([int]$wpid, $pids)) { return $script:cachedHwnd }
			}
		} catch { }
		$script:cachedHwnd = [IntPtr]::Zero
		$script:cachedWin = $null
		$script:cachedScrubber = $null
	}
	try {
		$h = [MpWin32]::FindMusicMainWindow((Get-MusicAppPids -Force))
		$script:cachedHwnd = $h
		return $h
	} catch { return [IntPtr]::Zero }
}

function Get-MusicWindow {
	$h = Get-MusicHwnd
	if ($h -eq [IntPtr]::Zero) { return $null }
	if ($null -ne $script:cachedWin) { return $script:cachedWin }
	try {
		$script:cachedWin = [System.Windows.Automation.AutomationElement]::FromHandle($h)
		return $script:cachedWin
	} catch {
		$script:cachedWin = $null
		return $null
	}
}

function Ensure-ClientHidden([IntPtr]$restoreFg) {
	try { [MpStealthGuard]::EnforceNow() } catch { }
}

function Apply-PendingVolume {
	if ($null -eq $script:pendingVolume) { return }
	if ($script:suppressPendingVolume) { return }
	try {
		if ([MpCoreAudio]::SetVolume('AppleMusicWin', (Get-MusicAppPids), [float]$script:pendingVolume)) {
			$script:pendingVolume = $null
		}
	} catch { }
}

function Normalize-Title([string]$value) {
	if (-not $value) { return '' }
	return (($value -replace '\s+', ' ').Trim().ToLowerInvariant())
}

function Test-TitleEqual([string]$a, [string]$b) {
	$na = Normalize-Title $a
	$nb = Normalize-Title $b
	if (-not $na -or -not $nb) { return $false }
	return ($na -eq $nb)
}

function Test-TitleMatch([string]$a, [string]$b) {
	$na = Normalize-Title $a
	$nb = Normalize-Title $b
	if (-not $na -or -not $nb) { return $false }
	if ($na -eq $nb) { return $true }
	if ($nb.Length -ge 4 -and $na.IndexOf($nb, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
	if ($na.Length -ge 4 -and $nb.IndexOf($na, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
	return $false
}

function Make-AlbumIdentity([string]$albumCatalogId, [string]$artist, [string]$album) {
	if ($albumCatalogId) { return "id:$albumCatalogId" }
	$na = Normalize-Title $album
	if (-not $na) { return '' }
	$nart = Normalize-Title $artist
	return "$nart|$na"
}

function Test-ArtistMatch([string]$stateArtistRaw, [string]$targetArtist) {
	$nt = Normalize-Title $targetArtist
	if (-not $nt) { return $false }
	$split = Split-ArtistAlbum $stateArtistRaw
	$nsFull = Normalize-Title $stateArtistRaw
	$nsArtist = Normalize-Title $split.artist
	if ($nsArtist -and ($nsArtist -eq $nt -or $nsArtist.Contains($nt) -or $nt.Contains($nsArtist))) { return $true }
	if ($nsFull -and ($nsFull -eq $nt -or $nsFull.Contains($nt))) { return $true }
	return $false
}

function Test-IsTransientTitle([string]$value) {
	if (-not $value) { return $true }
	$trimmed = $value.Trim()
	if (-not $trimmed) { return $true }
	return [bool]($trimmed -match '^(正在载入|正在加载|正在连接|正在缓冲|loading|connecting|buffering)[.…\s]*$')
}

function Parse-TrackRow([string]$rawName) {
	$raw = if ($null -eq $rawName) { '' } else { [string]$rawName }
	$work = $raw.Trim()
	$trackNumber = 0
	$lead = [regex]::Match($work, '^(?:音轨|音軌|曲目|トラック|track)\s*(\d+)\s+', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
	if (-not $lead.Success) {
		$lead = [regex]::Match($work, '^(\d+)\s+')
	}
	if ($lead.Success) {
		$num = 0
		if ([int]::TryParse($lead.Groups[1].Value, [ref]$num)) { $trackNumber = $num }
		$work = $work.Substring($lead.Length).TrimStart()
	}
	$colonDur = [regex]::Match($work, '\s+\d+:\d+(?::\d+)?\s*$')
	if ($colonDur.Success -and $colonDur.Index -gt 0) {
		$work = $work.Substring(0, $colonDur.Index).TrimEnd()
	} else {
		$locDur = [regex]::Match($work, '(?:\s*\d+\s*(?:小时|小時|時間|hours?)[，,\s]*)?(?:\s*\d+\s*(?:分钟|分鐘|分|minutes?)[，,\s]*)?(?:\s*\d+\s*(?:秒钟|秒鐘|秒|seconds?))?\s*$', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
		if ($locDur.Success -and $locDur.Index -gt 0 -and $locDur.Value -match '\d') {
			$work = $work.Substring(0, $locDur.Index).TrimEnd()
		}
	}
	$badgePattern = '\s+(?:儿童不宜|兒童不宜|露骨|Explicit|不適切な表現|クリーン|Clean|音乐视频|音樂錄影帶|Music Video|视频|影片|Video|已添加到资料库|已加入資料庫|In Library|已下载|已下載|Downloaded|不可用|Not Available)\s*$'
	while ($true) {
		$badge = [regex]::Match($work, $badgePattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
		if (-not $badge.Success) { break }
		$candidate = $work.Substring(0, $badge.Index).TrimEnd()
		if (-not $candidate) { break }
		$work = $candidate
	}
	return [pscustomobject]@{
		trackNumber = [int]$trackNumber
		title = [string]$work
		raw = $raw
	}
}

function Test-TitleBoundaryMatch([string]$a, [string]$b) {
	$na = Normalize-Title $a
	$nb = Normalize-Title $b
	if (-not $na -or -not $nb) { return $false }
	if ($na -eq $nb) { return $true }
	$longer = $na
	$shorter = $nb
	if ($na.Length -lt $nb.Length) { $longer = $nb; $shorter = $na }
	if (-not $longer.StartsWith($shorter, [StringComparison]::Ordinal)) { return $false }
	$rest = $longer.Substring($shorter.Length)
	# Accept only a delimiter-qualified suffix (e.g. "Title (Live)", "Title - Remix"),
	# never an arbitrary word continuation like "Cry" -> "Cry For Me".
	return [bool]($rest -match '^(?:\s*[\(\[\-–—:])')
}

function Find-ByAutomationId($win, [string]$automationId) {
	if (-not $win) { return $null }
	try {
		$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $automationId)
		return $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
	} catch {
		$script:cachedWin = $null
		return $null
	}
}

function Get-AudioBadge {
	try {
		$win = Get-MusicWindow
		if (-not $win) { return '' }
		$el = Find-ByAutomationId $win 'AudioBadgeButton'
		if ($el) { return [string]$el.Current.Name }
	} catch { }
	return ''
}

function Get-PlaybackState {
	param([switch]$Lightweight)
	Apply-PendingVolume
	$pids = Get-MusicAppPids
	$out = [ordered]@{
		running    = [bool]$script:cachedRunning
		session    = $false
		status     = ''
		title      = ''
		artist     = ''
		album      = ''
		positionMs = 0
		durationMs = 0
		volume     = -1
		muted      = $false
		audioBadge = ''
	}
	$s = Get-SmtcSession
	if ($s) {
		$out.session = $true
		try {
			$info = $s.GetPlaybackInfo()
			$out.status = [string]$info.PlaybackStatus
			$tl = $s.GetTimelineProperties()
			$dur = ($tl.EndTime - $tl.StartTime).TotalMilliseconds
			$pos = $tl.Position.TotalMilliseconds
			if ($out.status -eq 'Playing') {
				try {
					$elapsed = ([DateTimeOffset]::Now - $tl.LastUpdatedTime).TotalMilliseconds
					if ($elapsed -gt 0 -and $elapsed -lt 15000) { $pos += $elapsed }
				} catch { }
			}
			if ($pos -lt 0) { $pos = 0 }
			if ($dur -gt 0 -and $pos -gt $dur) { $pos = $dur }
			$out.positionMs = [int][Math]::Round($pos)
			$out.durationMs = [int][Math]::Round($dur)
			$props = Await-Op ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
			$out.title = [string]$props.Title
			$out.artist = [string]$props.Artist
			$out.album = [string]$props.AlbumTitle
		} catch {
			Write-Diag "state read failed: $($_.Exception.Message)"
		}
	}
	try {
		$muted = $false
		$vol = [MpCoreAudio]::GetVolumeInfo('AppleMusicWin', $pids, [ref]$muted)
		if ($vol -ge 0) { $out.volume = [Math]::Round([double]$vol, 4) }
		$out.muted = [bool]$muted
	} catch { }
	if ($out.title) {
		if ($Lightweight -and $out.title -eq $script:lastBadgeTitle) {
			$out.audioBadge = $script:badgeCache
		} else {
			$badge = Get-AudioBadge
			$script:lastBadgeTitle = [string]$out.title
			$script:badgeCache = [string]$badge
			$out.audioBadge = [string]$badge
		}
	} else {
		$script:lastBadgeTitle = ''
		$script:badgeCache = ''
	}
	return $out
}

function Test-SkipTrackListItem($item) {
	if (-not $item) { return $true }
	try {
		$aid = [string]$item.AutomationId
		if ($aid.StartsWith('Sidebar', [StringComparison]::OrdinalIgnoreCase)) { return $true }
		$name = [string]$item.Name
		if (-not $name) { return $true }
		if ($name.IndexOf('AMP.Services.CommonModels.PlayQueueItem', [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
		$cls = [string]$item.ClassName
		if ($cls -ne 'ListViewItem') { return $true }
	} catch { return $true }
	return $false
}

function Get-TrackListItems($win) {
	$result = New-Object System.Collections.ArrayList
	if (-not $win) {
		$empty = @()
		return ,$empty
	}
	try {
		$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)
		$all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
		foreach ($e in $all) {
			try {
				$c = $e.Current
				if (Test-SkipTrackListItem $c) { continue }
				if (-not ([string]$c.Name)) { continue }
				[void]$result.Add($e)
			} catch { }
		}
	} catch {
		$script:cachedWin = $null
	}
	$out = $result.ToArray()
	return ,$out
}

function Get-AlbumTracks($win) {
	$tracks = New-Object System.Collections.ArrayList
	if (-not $win) { return ,@() }
	$items = Get-TrackListItems $win
	if (-not $items) { return ,@() }
	$i = 0
	foreach ($e in $items) {
		try {
			$raw = [string]$e.Current.Name
			if (-not $raw) { continue }
			$parsed = Parse-TrackRow $raw
			[void]$tracks.Add([pscustomobject]@{
				index = $i
				trackNumber = [int]$parsed.trackNumber
				title = [string]$parsed.title
				raw = [string]$raw
			})
			$i++
		} catch {
			$script:cachedWin = $null
		}
	}
	$out = $tracks.ToArray()
	return ,$out
}

function Find-AlbumIndex($albumTracks, [string]$targetTitle, [int]$trackNumber = 0, [switch]$TitleOnly) {
	$tracks = @($albumTracks)
	if ($tracks.Count -eq 0) { return -1 }
	$exact = New-Object System.Collections.ArrayList
	$boundary = New-Object System.Collections.ArrayList
	foreach ($row in $tracks) {
		if (-not $row) { continue }
		if (Test-TitleEqual ([string]$row.title) $targetTitle) {
			[void]$exact.Add($row)
		} elseif (Test-TitleBoundaryMatch ([string]$row.title) $targetTitle) {
			[void]$boundary.Add($row)
		}
	}
	if ($exact.Count -gt 0) {
		if ($trackNumber -gt 0 -and $exact.Count -gt 1) {
			foreach ($row in $exact) {
				if ([int]$row.trackNumber -eq $trackNumber) { return [int]$row.index }
			}
		}
		return [int]$exact[0].index
	}
	if ($boundary.Count -gt 0) {
		if ($trackNumber -gt 0 -and $boundary.Count -gt 1) {
			foreach ($row in $boundary) {
				if ([int]$row.trackNumber -eq $trackNumber) { return [int]$row.index }
			}
		}
		return [int]$boundary[0].index
	}
	if (-not $TitleOnly -and $trackNumber -gt 0) {
		foreach ($row in $tracks) {
			if ($row -and [int]$row.trackNumber -eq $trackNumber) { return [int]$row.index }
		}
	}
	return -1
}

function Find-AlbumIndexByTitle($albumTracks, [string]$smtcTitle) {
	if (Test-IsTransientTitle $smtcTitle) { return -1 }
	$tracks = @($albumTracks)
	if ($tracks.Count -eq 0) { return -1 }
	foreach ($row in $tracks) {
		if ($row -and (Test-TitleEqual ([string]$row.title) $smtcTitle)) { return [int]$row.index }
	}
	foreach ($row in $tracks) {
		if ($row -and (Test-TitleBoundaryMatch ([string]$row.title) $smtcTitle)) { return [int]$row.index }
	}
	return -1
}

function Test-TrackRowExact($row, [string]$title) {
	if (-not $row -or -not $title) { return $false }
	try {
		$name = [string]$row.Current.Name
		if (-not $name) { return $false }
		if (Test-TitleEqual $name $title) { return $true }
		if ($name.IndexOf($title, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
	} catch { }
	return $false
}

function Find-TrackRowInItems($items, [string]$title, [int]$trackNumber, [switch]$ExactOnly) {
	if (-not $items -or -not $title) { return $null }
	$exact = New-Object System.Collections.ArrayList
	$partial = New-Object System.Collections.ArrayList
	$nt = Normalize-Title $title
	foreach ($e in $items) {
		try {
			$c = $e.Current
			if (Test-SkipTrackListItem $c) { continue }
			$name = [string]$c.Name
			if (-not $name) { continue }
			$nn = Normalize-Title $name
			if ($nn -eq $nt -or $name.IndexOf($title, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
				[void]$exact.Add($e)
			} elseif (-not $ExactOnly -and $name.IndexOf($title, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
				[void]$partial.Add($e)
			}
		} catch { }
	}
	if ($exact.Count -gt 0) {
		if ($exact.Count -eq 1 -or $trackNumber -le 0) { return $exact[0] }
		foreach ($e in $exact) {
			try {
				$m = [regex]::Match([string]$e.Current.Name, '\d+')
				if ($m.Success -and [int]$m.Value -eq $trackNumber) { return $e }
			} catch { }
		}
		return $exact[0]
	}
	if ($ExactOnly) { return $null }
	if ($partial.Count -gt 0) {
		if ($partial.Count -eq 1 -or $trackNumber -le 0) { return $partial[0] }
		foreach ($e in $partial) {
			try {
				$m = [regex]::Match([string]$e.Current.Name, '\d+')
				if ($m.Success -and [int]$m.Value -eq $trackNumber) { return $e }
			} catch { }
		}
		return $partial[0]
	}
	if ($trackNumber -gt 0) {
		$byNumber = New-Object System.Collections.ArrayList
		foreach ($e in $items) {
			try {
				$c = $e.Current
				if (Test-SkipTrackListItem $c) { continue }
				$name = [string]$c.Name
				if (-not $name) { continue }
				$m = [regex]::Match($name, '\d+')
				if ($m.Success -and [int]$m.Value -eq $trackNumber) { [void]$byNumber.Add($e) }
			} catch { }
		}
		if ($byNumber.Count -eq 1) { return $byNumber[0] }
	}
	return $null
}

function Find-TrackRow($win, [string]$title, [int]$trackNumber, [switch]$ExactOnly) {
	if (-not $win -or -not $title) { return $null }
	$items = Get-TrackListItems $win
	return (Find-TrackRowInItems $items $title $trackNumber -ExactOnly:$ExactOnly)
}

function Invoke-Pattern($element, $pattern) {
	if (-not $element) { return $false }
	try {
		$p = $null
		if ($element.TryGetCurrentPattern($pattern, [ref]$p)) {
			$p.Invoke()
			return $true
		}
	} catch { }
	return $false
}

function Set-ToggleOff($win, [string]$automationId) {
	if (-not $win) { return $false }
	try {
		$el = Find-ByAutomationId $win $automationId
		if ($el) {
			$tp = $null
			if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
				$guard = 0
				while ($tp.Current.ToggleState.ToString() -ne 'Off' -and $guard -lt 4) {
					$tp.Toggle()
					$guard++
					Start-Sleep -Milliseconds 80
				}
				return ($tp.Current.ToggleState.ToString() -eq 'Off')
			}
		}
	} catch { return $false }
	return $false
}

function Play-Track([string]$catalogId, [string]$title, [int]$trackNumber, [string]$storefront, [string]$album = '', [string]$artist = '', [string]$albumCatalogId = '') {
	if (-not $catalogId) { throw 'missing catalogId' }
	$sf = if ($storefront) { $storefront } else { 'jp' }
	Write-Diag "playTrack $title ($catalogId)"

	$targetAlbumKey = Make-AlbumIdentity $albumCatalogId $artist $album
	$preparedCatalogId = $script:preparedCatalogId
	$preparedAlbumKey = $script:preparedAlbumKey
	$script:preparedCatalogId = ''
	$script:preparedPageSig = ''
	$script:preparedAlbumKey = ''

	# Serialize playback across multiple VS Code windows/bridges.
	$playLock = $null
	$lockTaken = $false
	try {
		$playLock = New-Object System.Threading.Mutex($false, 'Local\MusicPlayerWinPlayLock')
		try {
			$lockTaken = $playLock.WaitOne(10000)
		} catch {
			$ex = $_.Exception
			if ($ex -is [System.Threading.AbandonedMutexException] -or $ex.InnerException -is [System.Threading.AbandonedMutexException]) {
				$lockTaken = $true
			} else {
				throw
			}
		}
		if (-not $lockTaken) { throw 'timed out waiting for another playTrack request' }

		$overallDeadline = (Get-Date).AddSeconds(26)
		$beforeState = Get-PlaybackState -Lightweight
		$attempts = 0
		$restarted = $false
		$usedPrepared = $false
		$state = $null
		$targetIdx = -1
		$curIdx = -1
		$sameAlbumVerified = $false

		[MpStealthGuard]::Boost(25000)
		Ensure-ClientHidden ([IntPtr]::Zero)

		# Fast same-album jump: verify via the UIA album track list and step with SMTC
		# instead of navigating through music:// when the client is already on this album.
		$win = Get-MusicWindow
		$beforeAlbumTracks = Get-AlbumTracks $win
		$beforeSig = ''
		if ($beforeAlbumTracks.Count -gt 0) {
			$beforeSig = (($beforeAlbumTracks | Select-Object -First 3 | ForEach-Object { [string]$_.raw }) -join '|')
		}
		if ($beforeAlbumTracks.Count -gt 0 -and $beforeState.session -and -not (Test-IsTransientTitle $beforeState.title)) {
			$curIdx = Find-AlbumIndexByTitle $beforeAlbumTracks $beforeState.title
			$albumMatches = $false
			if ($album) {
				$splitArtistAlbum = Split-ArtistAlbum ([string]$beforeState.artist)
				$nAlbum = Normalize-Title $album
				$nStateAlbum = Normalize-Title ([string]$beforeState.album)
				$nSplitAlbum = Normalize-Title ([string]$splitArtistAlbum.album)
				if ($nAlbum -and ($nAlbum -eq $nStateAlbum -or $nAlbum -eq $nSplitAlbum)) { $albumMatches = $true }
			}
			$artistMatches = if ($artist) { Test-ArtistMatch ([string]$beforeState.artist) $artist } else { $true }
			$sameAlbumById = ($albumCatalogId -and $script:lastPlayedAlbumCatalogId -and $albumCatalogId -eq $script:lastPlayedAlbumCatalogId)
			$sameAlbumVerified = [bool]($sameAlbumById -or ($albumMatches -and $artistMatches))
			$fastTargetIdx = Find-AlbumIndex $beforeAlbumTracks $title $trackNumber -TitleOnly
			if ($fastTargetIdx -lt 0 -and $sameAlbumVerified) {
				$fastTargetIdx = Find-AlbumIndex $beforeAlbumTracks $title $trackNumber
			}
			$fastTitleMatch = $false
			if ($fastTargetIdx -ge 0 -and $fastTargetIdx -lt $beforeAlbumTracks.Count) {
				$fastRow = $beforeAlbumTracks[$fastTargetIdx]
				if ((Test-TitleEqual ([string]$fastRow.title) $title) -or (Test-TitleBoundaryMatch ([string]$fastRow.title) $title)) {
					$fastTitleMatch = $true
				}
			}
			$canFastInPlace = ($catalogId -eq $script:lastPlayedCatalogId) -or ((Test-TitleEqual ([string]$beforeState.title) $title) -and $sameAlbumVerified)
			if ($curIdx -ge 0 -and $fastTargetIdx -ge 0 -and $sameAlbumVerified -and (($curIdx -ne $fastTargetIdx) -or $canFastInPlace)) {
				$targetIdx = $fastTargetIdx
				if ($curIdx -eq $fastTargetIdx) {
					try { [void](Set-Seek 0) } catch { }
					if ($beforeState.status -eq 'Paused') {
						try { [void](Invoke-Transport 'play') } catch { }
					}
					$fresh = Get-PlaybackState -Lightweight
					$freshDeadline = (Get-Date).AddMilliseconds(1500)
					while ((Get-Date) -lt $freshDeadline -and (Test-IsTransientTitle $fresh.title)) {
						Start-Sleep -Milliseconds 40
						$fresh = Get-PlaybackState -Lightweight
					}
					if ($fresh.session) {
						$fresh['ok'] = $true
						$fresh['requestedTitle'] = $title
						$fresh['skips'] = 0
						$fresh['attempts'] = 0
						$fresh['restarted'] = $true
						$fresh['usedPrepared'] = [bool]$usedPrepared
						$fresh['targetIdx'] = $fastTargetIdx
						$fresh['landedIdx'] = $curIdx
						$fresh['navigated'] = $false
						$script:lastPlayedCatalogId = $catalogId
						$script:lastPlayedAlbumCatalogId = $albumCatalogId
						$script:lastPlayedAlbumKey = $targetAlbumKey
						return $fresh
					}
				}
				if ([Math]::Abs($fastTargetIdx - $curIdx) -le 12) {
					Write-Diag "fast same-album jump: $($beforeState.title) [$curIdx] -> $title [$fastTargetIdx]"
					$jumpState = $beforeState
					$delta = $fastTargetIdx - $curIdx
					$rewindExtra = 0
					if ($delta -lt 0 -and [double]$beforeState.positionMs -gt 2500) { $rewindExtra = 1 }
					$steps = [Math]::Abs($delta) + $rewindExtra
					$sess = Wait-SmtcSession 2
					if ($sess) {
						for ($step = 0; $step -lt $steps; $step++) {
							if ((Get-Date) -ge $overallDeadline) { break }
							try {
								if ($delta -gt 0) { [void](Await-Op ($sess.TrySkipNextAsync()) ([bool])) }
								else { [void](Await-Op ($sess.TrySkipPreviousAsync()) ([bool])) }
							} catch { break }
							$attempts++
							Start-Sleep -Milliseconds 115
							$probe = Get-PlaybackState -Lightweight
							if (-not (Test-IsTransientTitle $probe.title) -and (Test-TitleEqual $probe.title $title)) {
								$jumpState = $probe
								break
							}
						}
						$beforeBatchTitle = [string]$beforeState.title
						$jumpState = Get-PlaybackState -Lightweight
						$settleDeadline = (Get-Date).AddMilliseconds(2200)
						while ((Get-Date) -lt $settleDeadline) {
							$cur = Get-PlaybackState -Lightweight
							$jumpState = $cur
							if (-not (Test-IsTransientTitle $cur.title)) {
								$idxProbe = Find-AlbumIndexByTitle $beforeAlbumTracks $cur.title
								if ($cur.title -ne $beforeBatchTitle -or $idxProbe -eq $fastTargetIdx) { break }
							}
							Start-Sleep -Milliseconds 40
						}
						$landed = Find-AlbumIndexByTitle $beforeAlbumTracks $jumpState.title
						for ($fastFix = 0; $fastFix -lt 2 -and $landed -ne $fastTargetIdx -and $landed -ge 0; $fastFix++) {
							if ((Get-Date) -ge $overallDeadline) { break }
							$fixDelta = $fastTargetIdx - $landed
							if ($fixDelta -eq 0) { break }
							$fixSteps = [Math]::Abs($fixDelta)
							if ($fixDelta -lt 0 -and [double]$jumpState.positionMs -gt 2500) { $fixSteps++ }
							$sessFix = Wait-SmtcSession 2
							if (-not $sessFix) { break }
							$fixBatchTitle = [string]$jumpState.title
							for ($step = 0; $step -lt $fixSteps; $step++) {
								if ((Get-Date) -ge $overallDeadline) { break }
								try {
									if ($fixDelta -gt 0) { [void](Await-Op ($sessFix.TrySkipNextAsync()) ([bool])) }
									else { [void](Await-Op ($sessFix.TrySkipPreviousAsync()) ([bool])) }
								} catch { break }
								$attempts++
								Start-Sleep -Milliseconds 115
								$probe = Get-PlaybackState -Lightweight
								if (-not (Test-IsTransientTitle $probe.title) -and (Test-TitleEqual $probe.title $title)) {
									$jumpState = $probe
									break
								}
							}
							$settleDeadline = (Get-Date).AddMilliseconds(2200)
							$jumpState = Get-PlaybackState -Lightweight
							while ((Get-Date) -lt $settleDeadline) {
								$cur = Get-PlaybackState -Lightweight
								$jumpState = $cur
								if (-not (Test-IsTransientTitle $cur.title)) {
									$idxProbe = Find-AlbumIndexByTitle $beforeAlbumTracks $cur.title
									if ($cur.title -ne $fixBatchTitle -or $idxProbe -eq $fastTargetIdx) { break }
								}
								Start-Sleep -Milliseconds 40
							}
							$landed = Find-AlbumIndexByTitle $beforeAlbumTracks $jumpState.title
						}
						if ($landed -eq $fastTargetIdx) {
							$fresh = Get-PlaybackState -Lightweight
							$freshDeadline = (Get-Date).AddMilliseconds(1500)
							while ((Get-Date) -lt $freshDeadline -and (Test-IsTransientTitle $fresh.title)) {
								Start-Sleep -Milliseconds 40
								$fresh = Get-PlaybackState -Lightweight
							}
							if ($fresh.session -and $fresh.status -eq 'Paused') {
								$resumeSess = Get-SmtcSession
								if ($resumeSess) {
									try { [void](Await-Op ($resumeSess.TryPlayAsync()) ([bool])) } catch { }
								}
								$resumeDeadline = (Get-Date).AddMilliseconds(500)
								while ((Get-Date) -lt $resumeDeadline) {
									Start-Sleep -Milliseconds 40
									$probeResume = Get-PlaybackState -Lightweight
									if ($probeResume.status -eq 'Playing') { $fresh = $probeResume; break }
								}
							}
							if ($fresh.session) {
								$fresh['ok'] = $true
								$fresh['requestedTitle'] = $title
								$fresh['skips'] = $attempts
								$fresh['attempts'] = $attempts
								$fresh['restarted'] = $false
								$fresh['usedPrepared'] = [bool]$usedPrepared
								$fresh['targetIdx'] = $fastTargetIdx
								$fresh['landedIdx'] = $landed
								$fresh['navigated'] = $false
								$script:lastPlayedCatalogId = $catalogId
								$script:lastPlayedAlbumCatalogId = $albumCatalogId
								$script:lastPlayedAlbumKey = $targetAlbumKey
								return $fresh
							}
						}
					}
					Write-Diag "fast same-album jump did not land; falling back to navigation"
					$winNow = Get-MusicWindow
					$tracksNow = Get-AlbumTracks $winNow
					$beforeSig = ''
					if ($tracksNow.Count -gt 0) {
						$beforeSig = (($tracksNow | Select-Object -First 3 | ForEach-Object { [string]$_.raw }) -join '|')
					}
				}
			}
		}

		# Use the pre-navigated page if Prepare-Track already loaded this song's album.
		$win = $null
		$play = $null
		$albumTracks = @()
		if ($preparedCatalogId -and $catalogId -eq $preparedCatalogId) {
			$win = Get-MusicWindow
			$prepTracks = Get-AlbumTracks $win
			$prepPlay = Find-ByAutomationId $win 'PlayButtonElement'
			if ($prepTracks.Count -gt 0 -and $prepPlay -and (((Find-AlbumIndex $prepTracks $title $trackNumber -TitleOnly) -ge 0) -or ($trackNumber -gt 0 -and $trackNumber -gt $prepTracks.Count) -or ($targetAlbumKey -and $targetAlbumKey -eq $preparedAlbumKey))) {
				$albumTracks = $prepTracks
				$play = $prepPlay
				$usedPrepared = $true
				Write-Diag "playTrack hit prepared page: $title ($catalogId)"
			}
		}

		$sigNow = $beforeSig
		$targetOnPage = $false
		if (-not $usedPrepared) {
			# Navigate to the target song's album page via music://.
			$wasColdStart = (@(Get-MusicAppPids -Force).Length -eq 0)
			$null = Start-Process -FilePath "music://music.apple.com/$sf/song/$catalogId"

			$win = $null
			$play = $null
			$albumTracks = @()
			$navStart = Get-Date
			$navBudgetMs = if ($wasColdStart) { 14000 } else { 10500 }
			$navDeadline = $navStart.AddMilliseconds($navBudgetMs)
			if ($navDeadline -gt $overallDeadline) { $navDeadline = $overallDeadline }
			$retryAfterSec = if ($wasColdStart) { 5.5 } else { 4.2 }
			$retriedNav = $false
			$sigChangedAt = $null
			$navChanged = $false
			$tick = 0
			while ((Get-Date) -lt $navDeadline) {
				$elapsed = ((Get-Date) - $navStart).TotalSeconds
				try {
					$win = Get-MusicWindow
					if ($win) {
						$albumTracks = Get-AlbumTracks $win
						$play = Find-ByAutomationId $win 'PlayButtonElement'
						if ($albumTracks.Count -gt 0 -and $play) {
							$sigNow = (($albumTracks | Select-Object -First 3 | ForEach-Object { [string]$_.raw }) -join '|')
							$targetOnPage = (Find-AlbumIndex $albumTracks $title 0 -TitleOnly) -ge 0
							if ($sigNow -ne $beforeSig) {
								$navChanged = $true
								if ($targetOnPage) { break }
								if (-not $sigChangedAt) { $sigChangedAt = Get-Date }
								elseif (((Get-Date) - $sigChangedAt).TotalMilliseconds -ge 350) { break }
							} else {
								if ($targetOnPage -and ($sameAlbumVerified -or ($targetAlbumKey -and $targetAlbumKey -eq $script:lastPlayedAlbumKey) -or (-not $beforeSig)) -and $elapsed -ge 0.9) { break }
								if ($targetOnPage -and $elapsed -ge 1.5) {
									$targetExactOnPage = $false
									foreach ($exactRow in @($albumTracks)) {
										if ($exactRow -and (Test-TitleEqual ([string]$exactRow.title) $title)) { $targetExactOnPage = $true; break }
									}
									$beforeTitleExact = Test-TitleEqual ([string]$beforeState.title) $title
									$beforeArtistMismatch = ($artist -and (-not (Test-ArtistMatch ([string]$beforeState.artist) $artist)))
									if ($targetExactOnPage -and (-not ($beforeTitleExact -and $beforeArtistMismatch))) { break }
								}
							}
						}
					}
				} catch { }
				if (-not $retriedNav -and $elapsed -ge $retryAfterSec) {
					$retriedNav = $true
					$script:cachedWin = $null
					$retryUri = if ($albumCatalogId) { "music://music.apple.com/$sf/album/${albumCatalogId}?i=$catalogId" } else { "music://music.apple.com/$sf/song/$catalogId" }
					Write-Diag "playTrack nav retry: $title ($retryUri)"
					$null = Start-Process -FilePath $retryUri
					[MpStealthGuard]::Boost(15000)
				}
				$tick++
				if (($tick % 50) -eq 0) { try { [MpStealthGuard]::Boost(4500) } catch { } }
				Start-Sleep -Milliseconds 60
			}
			if (-not $win) { $win = Get-MusicWindow }
			if ($win -and $albumTracks.Count -eq 0) {
				$albumTracks = Get-AlbumTracks $win
			}
			if (-not $play -and $win) { $play = Find-ByAutomationId $win 'PlayButtonElement' }
			if ($albumTracks.Count -gt 0) {
				$sigNow = (($albumTracks | Select-Object -First 3 | ForEach-Object { [string]$_.raw }) -join '|')
				$targetOnPage = (Find-AlbumIndex $albumTracks $title 0 -TitleOnly) -ge 0
			}
		}

		if (-not $play) {
			$acct = Get-AccountName
			if (-not $acct) {
				throw "track not found in Apple Music client: $title (make sure the client is signed in and loaded)"
			}
			throw "track not found in Apple Music client: $title"
		}

		if ((-not $usedPrepared) -and $beforeSig -and ($sigNow -eq $beforeSig) -and (-not $sameAlbumVerified)) {
			if (-not $targetOnPage) {
				throw "Apple Music client did not navigate to target track: $title"
			}
			$targetExactMatch = $false
			foreach ($row in @($albumTracks)) {
				if ($row -and (Test-TitleEqual ([string]$row.title) $title)) { $targetExactMatch = $true; break }
			}
			if (-not $targetExactMatch) {
				throw "Apple Music client did not navigate to target track: $title"
			}
		}

		[MpStealthGuard]::Boost(15000)
		if ($win -and -not $script:togglesCleared) {
			[void](Set-ToggleOff $win 'ShuffleButton')
			[void](Set-ToggleOff $win 'RepeatButton')
			$script:togglesCleared = $true
		}

		$targetIdxByTitle = Find-AlbumIndex $albumTracks $title $trackNumber -TitleOnly
		$targetFromTrackNumber = $false
		if ($targetIdxByTitle -ge 0) {
			$targetIdx = $targetIdxByTitle
		} elseif ($trackNumber -gt 0) {
			$targetIdx = $trackNumber - 1
			$targetFromTrackNumber = $true
		} else {
			$targetIdx = -1
		}

		# Invoke the album Play button and wait for a real, non-transient track title.
		for ($playAttempt = 0; $playAttempt -lt 2; $playAttempt++) {
			if ((Get-Date) -ge $overallDeadline) { break }
			$beforePlay = Get-PlaybackState -Lightweight
			$playEl = $null
			if ($playAttempt -eq 0) {
				$playEl = $play
			} else {
				$winNow = Get-MusicWindow
				if ($winNow) { $playEl = Find-ByAutomationId $winNow 'PlayButtonElement' }
			}
			if (-not $playEl) { continue }
			$invoked = Invoke-Pattern $playEl ([System.Windows.Automation.InvokePattern]::Pattern)
			if (-not $invoked) { continue }
			$waitStart = Get-Date
			$waitMs = if ($playAttempt -eq 0) { 4000 } else { 3000 }
			$waitDeadline = (Get-Date).AddMilliseconds($waitMs)
			if ($waitDeadline -gt $overallDeadline) { $waitDeadline = $overallDeadline }
			while ((Get-Date) -lt $waitDeadline) {
				Start-Sleep -Milliseconds 50
				$cur = Get-PlaybackState -Lightweight
				if (Test-IsTransientTitle $cur.title) { continue }
				if (-not ($cur.session -and ($cur.status -eq 'Playing' -or $cur.status -eq 'Paused'))) { continue }
				$curIdxNow = Find-AlbumIndexByTitle $albumTracks $cur.title
				$inAlbum = $curIdxNow -ge 0
				$elapsedWaitMs = ((Get-Date) - $waitStart).TotalMilliseconds
				$startedCond = ($cur.title -ne $beforePlay.title) -or ($beforePlay.status -ne 'Playing' -and $cur.status -eq 'Playing') -or ($curIdxNow -eq 0 -and $cur.positionMs -le 600 -and $elapsedWaitMs -ge 350) -or (($beforePlay.positionMs - $cur.positionMs) -gt 1000)
				if (($inAlbum -and $startedCond) -or ([string]$beforePlay.title -and ($cur.title -ne $beforePlay.title)) -or (-not $beforePlay.title)) {
					$restarted = $true
					$state = $cur
					break
				}
			}
			if ($restarted) { break }
		}
		if (-not $state) { $state = Get-PlaybackState -Lightweight }
		if (-not $restarted) {
			Write-Diag "playTrack restart not detected; continuing"
		}

		# Index-guided bidirectional fast skip loop (verified against the album track list).
		$curIdx = Find-AlbumIndexByTitle $albumTracks $state.title
		if ($curIdx -lt 0 -and $restarted) { $curIdx = 0 }
		for ($round = 0; $round -lt 6; $round++) {
			if ((Get-Date) -ge $overallDeadline) { break }
			if ((Test-TitleEqual $state.title $title) -or ($targetIdx -ge 0 -and $curIdx -eq $targetIdx)) { break }
			if ($targetIdx -lt 0 -or $curIdx -lt 0) { break }
			$delta = $targetIdx - $curIdx
			if ($delta -eq 0) { break }
			if ((-not $targetFromTrackNumber) -and $albumTracks.Count -gt 0 -and $targetIdx -ge $albumTracks.Count) {
				$targetIdx = $albumTracks.Count - 1
				$delta = $targetIdx - $curIdx
				if ($delta -eq 0) { break }
			}
			$steps = [Math]::Abs($delta)
			$sess = Wait-SmtcSession 2
			if (-not $sess) { break }
			$beforeBatchTitle = $state.title
			for ($step = 0; $step -lt $steps; $step++) {
				if ((Get-Date) -ge $overallDeadline) { break }
				try {
					if ($delta -gt 0) { [void](Await-Op ($sess.TrySkipNextAsync()) ([bool])) }
					else { [void](Await-Op ($sess.TrySkipPreviousAsync()) ([bool])) }
				} catch { break }
				$attempts++
				Start-Sleep -Milliseconds 115
				$probe = Get-PlaybackState -Lightweight
				if (-not (Test-IsTransientTitle $probe.title) -and (Test-TitleEqual $probe.title $title)) {
					$state = $probe
					$curIdx = $targetIdx
					break
				}
			}
			$settleDeadline = (Get-Date).AddMilliseconds(2200)
			$cur = Get-PlaybackState -Lightweight
			while ((Get-Date) -lt $settleDeadline) {
				$cur = Get-PlaybackState -Lightweight
				if (-not (Test-IsTransientTitle $cur.title)) {
					$idxProbe = Find-AlbumIndexByTitle $albumTracks $cur.title
					if (($cur.title -ne $beforeBatchTitle) -or ($idxProbe -eq $targetIdx)) { break }
				}
				Start-Sleep -Milliseconds 40
			}
			$state = $cur
			$nextCurIdx = Find-AlbumIndexByTitle $albumTracks $state.title
			if ($nextCurIdx -ge 0) {
				$curIdx = $nextCurIdx
			} elseif (Test-TitleEqual $state.title $title) {
				$curIdx = $targetIdx
			} elseif ($targetFromTrackNumber -and $curIdx -ge 0) {
				$curIdx = [Math]::Max(0, $curIdx + $delta)
			} else {
				break
			}
		}

		# Final non-transient settle & playback check.
		if (-not $state) { $state = Get-PlaybackState -Lightweight }
		$finalDeadline = (Get-Date).AddMilliseconds(2500)
		while ((Get-Date) -lt $finalDeadline -and (Test-IsTransientTitle $state.title)) {
			Start-Sleep -Milliseconds 40
			$state = Get-PlaybackState -Lightweight
		}
		$switchedToTarget = $restarted -or ($state -and ((Test-TitleEqual ([string]$state.title) $title) -or (Test-TitleBoundaryMatch ([string]$state.title) $title))) -or ($targetIdx -ge 0 -and $curIdx -eq $targetIdx)
		if (-not $switchedToTarget -and $state -and $beforeState -and $beforeState.title -and ([string]$state.title -eq [string]$beforeState.title)) {
			# Never call TryPlayAsync() on the previous paused track (e.g. paused by AI Radio serial mode);
			# fail explicitly so callers report the failure instead of resuming the old playlist.
			throw "Apple Music client did not switch to target track: $title"
		}
		if ($switchedToTarget -and $state -and $state.session -and $state.status -eq 'Paused') {
			$s = Get-SmtcSession
			if ($s) {
				try { [void](Await-Op ($s.TryPlayAsync()) ([bool])) } catch { }
			}
			$playDeadline = (Get-Date).AddMilliseconds(500)
			while ((Get-Date) -lt $playDeadline) {
				Start-Sleep -Milliseconds 40
				$probe = Get-PlaybackState -Lightweight
				if ($probe.status -eq 'Playing') { $state = $probe; break }
			}
		}

		if ($null -ne $state -and $state.session) {
			$script:lastPlayedCatalogId = $catalogId
			$script:lastPlayedAlbumCatalogId = $albumCatalogId
			$script:lastPlayedAlbumKey = $targetAlbumKey
			$state['ok'] = $true
			$state['requestedTitle'] = $title
			$state['skips'] = $attempts
			$state['attempts'] = $attempts
			$state['restarted'] = $restarted
			$state['usedPrepared'] = [bool]$usedPrepared
			$state['navigated'] = $true
			$state['targetIdx'] = $targetIdx
			$state['landedIdx'] = $curIdx
			return $state
		}
		throw "Apple Music client did not start playback: $title"
	} finally {
		if ($playLock) {
			if ($lockTaken) {
				try { $playLock.ReleaseMutex() } catch { }
			}
			try { $playLock.Dispose() } catch { }
		}
	}
}

function Invoke-Transport([string]$action) {
	$before = Get-PlaybackState -Lightweight
	if ($action -eq 'play' -and $before.status -eq 'Playing') { return $before }
	if ($action -eq 'pause' -and $before.status -eq 'Paused') { return $before }
	$done = $false
	$s = Get-SmtcSession
	if ($s) {
		try {
			if ($action -eq 'play') { $done = [bool](Await-Op ($s.TryPlayAsync()) ([bool])) }
			elseif ($action -eq 'pause') { $done = [bool](Await-Op ($s.TryPauseAsync()) ([bool])) }
			else { $done = [bool](Await-Op ($s.TryTogglePlayPauseAsync()) ([bool])) }
		} catch { $done = $false }
		if (-not $done -and $action -ne 'toggle') {
			try {
				if ($action -eq 'play' -and $before.status -eq 'Paused') {
					$done = [bool](Await-Op ($s.TryTogglePlayPauseAsync()) ([bool]))
				} elseif ($action -eq 'pause' -and $before.status -eq 'Playing') {
					$done = [bool](Await-Op ($s.TryTogglePlayPauseAsync()) ([bool]))
				}
			} catch { $done = $false }
		}
	}
	if (-not $done) {
		$win = Get-MusicWindow
		if ($win) {
			$btn = Find-ByAutomationId $win 'TransportControl_PlayPauseStop'
			if ($btn) { $done = Invoke-Pattern $btn ([System.Windows.Automation.InvokePattern]::Pattern) }
		}
	}
	$targetStatus = if ($action -eq 'play') { 'Playing' } elseif ($action -eq 'pause') { 'Paused' } else { '' }
	$deadline = (Get-Date).AddMilliseconds(220)
	$cur = $before
	while ((Get-Date) -lt $deadline) {
		Start-Sleep -Milliseconds 25
		$cur = Get-PlaybackState -Lightweight
		if ($targetStatus -and $cur.status -eq $targetStatus) { return $cur }
		if (-not $targetStatus -and $cur.status -ne $before.status) { return $cur }
	}
	return $cur
}

function Invoke-Skip([string]$direction) {
	$before = Get-PlaybackState -Lightweight
	$done = $false
	$s = Get-SmtcSession
	if ($s) {
		try {
			if ($direction -eq 'next') { $done = [bool](Await-Op ($s.TrySkipNextAsync()) ([bool])) }
			else { $done = [bool](Await-Op ($s.TrySkipPreviousAsync()) ([bool])) }
		} catch { $done = $false }
	}
	if (-not $done) {
		$win = Get-MusicWindow
		if ($win) {
			$aid = if ($direction -eq 'next') { 'TransportControl_SkipForward' } else { 'TransportControl_SkipBack' }
			$btn = Find-ByAutomationId $win $aid
			if ($btn) { $done = Invoke-Pattern $btn ([System.Windows.Automation.InvokePattern]::Pattern) }
		}
	}
	$normalDeadline = (Get-Date).AddMilliseconds(650)
	$hardDeadline = (Get-Date).AddMilliseconds(1500)
	$cur = $before
	while ((Get-Date) -lt $hardDeadline) {
		Start-Sleep -Milliseconds 25
		$cur = Get-PlaybackState -Lightweight
		if (Test-IsTransientTitle $cur.title) { continue }
		$titleChanged = ($cur.title -and $cur.title -ne $before.title)
		$posJump = ([Math]::Abs([double]$cur.positionMs - [double]$before.positionMs) -gt 1500)
		if ($titleChanged -or $posJump) { return $cur }
		if ((Get-Date) -ge $normalDeadline) { return $cur }
	}
	return $cur
}

function Set-Seek([double]$seconds) {
	$rv = $null
	if ($null -ne $script:cachedScrubber) {
		try {
			if (-not $script:cachedScrubber.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$rv)) {
				$rv = $null
				$script:cachedScrubber = $null
			}
		} catch {
			$rv = $null
			$script:cachedScrubber = $null
		}
	}
	if ($null -eq $rv) {
		$win = Get-MusicWindow
		if (-not $win) { throw 'Apple Music client window is unavailable' }
		$slider = Find-ByAutomationId $win 'LCDScrubber'
		if (-not $slider) { throw 'client progress control not found' }
		if (-not $slider.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$rv)) {
			throw 'client progress control does not support seeking'
		}
		$script:cachedScrubber = $slider
	}
	$min = [double]$rv.Current.Minimum
	$max = [double]$rv.Current.Maximum
	$value = [Math]::Max($min, [Math]::Min($max, $seconds))
	$targetMs = $value * 1000.0
	[MpStealthGuard]::Boost(1000)
	$rv.SetValue($value)
	[MpStealthGuard]::EnforceNow()
	$deadline = (Get-Date).AddMilliseconds(750)
	$cur = $null
	while ((Get-Date) -lt $deadline) {
		Start-Sleep -Milliseconds 25
		$cur = Get-PlaybackState -Lightweight
		if ([Math]::Abs([double]$cur.positionMs - $targetMs) -lt 2500) { return $cur }
	}
	if (-not $cur) { $cur = Get-PlaybackState -Lightweight }
	if ($cur -and $cur.session -and [Math]::Abs([double]$cur.positionMs - $targetMs) -gt 4000) {
		$cur.positionMs = [int][Math]::Round($targetMs)
	}
	return $cur
}

function Set-AppVolume([double]$level) {
	$value = [Math]::Max(0.0, [Math]::Min(1.0, $level))
	Apply-PendingVolume
	$ok = $false
	try { $ok = [bool][MpCoreAudio]::SetVolume('AppleMusicWin', (Get-MusicAppPids), [float]$value) } catch { $ok = $false }
	if (-not $ok) {
		$script:pendingVolume = $value
		Write-Diag "audio session not ready; queued volume $value"
		return $false
	}
	$script:pendingVolume = $null
	return $true
}

function Get-AccountName {
	$win = Get-MusicWindow
	if (-not $win) { return '' }
	$el = Find-ByAutomationId $win 'lowerAccountName'
	if ($el) { return [string]$el.Current.Name }
	return ''
}

function Convert-DurationTextToMs([string]$text) {
	if (-not $text) { return 0 }
	$trimmed = $text.Trim()
	if (-not $trimmed) { return 0 }
	$parts = $trimmed.Split(':')
	try {
		if ($parts.Length -eq 2) {
			return [int]((([int]$parts[0].Trim() * 60) + [int]$parts[1].Trim()) * 1000)
		}
		if ($parts.Length -eq 3) {
			return [int](((([int]$parts[0].Trim() * 3600) + ([int]$parts[1].Trim() * 60)) + [int]$parts[2].Trim()) * 1000)
		}
		if ($parts.Length -eq 1) {
			return [int]([int]$parts[0].Trim() * 1000)
		}
	} catch { }
	return 0
}

function Split-ArtistAlbum([string]$value) {
	$result = @{ artist = ''; album = '' }
	if (-not $value) { return $result }
	$trimmed = $value.Trim()
	if (-not $trimmed) { return $result }
	$match = [regex]::Match($trimmed, '^(.*?)\s+[\u2013\u2014-]\s+(.*)$')
	if ($match.Success) {
		$result.artist = $match.Groups[1].Value.Trim()
		$result.album = $match.Groups[2].Value.Trim()
	} else {
		$result.artist = $trimmed
	}
	return $result
}

function Get-PlayQueueLists($win) {
	$result = New-Object System.Collections.ArrayList
	if (-not $win) {
		$empty = @()
		return ,$empty
	}
	try {
		$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::List)
		$lists = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
		foreach ($list in $lists) {
			try {
				$aid = [string]$list.Current.AutomationId
				if ($aid.IndexOf('PlayQueue', [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
				if ($aid.IndexOf('History', [StringComparison]::OrdinalIgnoreCase) -ge 0) { continue }
				[void]$result.Add($list)
			} catch { }
		}
	} catch { }
	$out = $result.ToArray()
	return ,$out
}

function Get-ClientQueue {
	[MpStealthGuard]::Boost(25000)
	$win = Get-MusicWindow
	if (-not $win) { return @{ items = @() } }
	$toggle = Find-ByAutomationId $win 'PlayQueueToggleButton'
	if (-not $toggle) { return @{ items = @() } }
	$tp = $null
	if (-not $toggle.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
		return @{ items = @() }
	}
	$originalState = ''
	try { $originalState = $tp.Current.ToggleState.ToString() } catch { return @{ items = @() } }
	$restore = ($originalState -eq 'Off')
	$items = New-Object System.Collections.ArrayList
	$listItemCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)
	$textCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
	try {
		if ($restore) {
			$tp.Toggle()
			$deadline = (Get-Date).AddMilliseconds(450)
			while ($true) {
				$hasChildren = $false
				foreach ($list in (Get-PlayQueueLists $win)) {
					try {
						$children = $list.FindAll([System.Windows.Automation.TreeScope]::Children, $listItemCond)
						if ($children.Count -gt 0) { $hasChildren = $true; break }
					} catch { }
				}
				if ($hasChildren -or (Get-Date) -ge $deadline) { break }
				Start-Sleep -Milliseconds 80
			}
		}
		foreach ($list in (Get-PlayQueueLists $win)) {
			if ($items.Count -ge 50) { break }
			try {
				$aid = [string]$list.Current.AutomationId
				$source = if ($aid.IndexOf('Autoplay', [StringComparison]::OrdinalIgnoreCase) -ge 0) { 'autoplay' } else { 'upnext' }
				$children = $list.FindAll([System.Windows.Automation.TreeScope]::Children, $listItemCond)
				foreach ($li in $children) {
					if ($items.Count -ge 50) { break }
					try {
						$texts = $li.FindAll([System.Windows.Automation.TreeScope]::Descendants, $textCond)
						if ($texts.Count -lt 1) { continue }
						$title = ([string]$texts[0].Current.Name).Trim()
						if (-not $title -or $title -match '^(正在载入|正在加载|loading)[.…]*$') { continue }
						$artist = ''
						$album = ''
						if ($texts.Count -ge 2) {
							$aa = Split-ArtistAlbum ([string]$texts[1].Current.Name)
							$artist = $aa.artist
							$album = $aa.album
						}
						$durationText = ''
						if ($texts.Count -ge 3) { $durationText = ([string]$texts[2].Current.Name).Trim() }
						[void]$items.Add([ordered]@{
							title = $title
							artist = $artist
							album = $album
							durationText = $durationText
							durationMs = (Convert-DurationTextToMs $durationText)
							source = $source
						})
					} catch { }
				}
			} catch { }
		}
	} finally {
		if ($restore) {
			try {
				if ($tp.Current.ToggleState.ToString() -ne 'Off') {
					$tp.Toggle()
					$deadline = (Get-Date).AddMilliseconds(600)
					while ((Get-Date) -lt $deadline) {
						if ($tp.Current.ToggleState.ToString() -eq 'Off') { break }
						Start-Sleep -Milliseconds 60
					}
				}
			} catch { }
		}
	}
	return @{ items = @($items.ToArray()) }
}

function Get-PlayQueueListViewChildCount($win) {
	if (-not $win) { return -1 }
	try {
		$list = Find-ByAutomationId $win 'PlayQueueListView'
		if (-not $list) {
			foreach ($l in (Get-PlayQueueLists $win)) {
				try {
					if ([string]$l.Current.AutomationId -like '*PlayQueueListView*') { $list = $l; break }
				} catch { }
			}
		}
		if (-not $list) { return -1 }
		$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)
		$children = $list.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
		return [int]$children.Count
	} catch { return -1 }
}

function Clear-ClientUpNext([bool]$keepUpNext = $false) {
	if ($keepUpNext -and $script:autoplayDisabled) {
		return @{ ok = $true; skipped = $true; autoplayDisabled = $true; cleared = $false }
	}

	$playLock = $null
	$lockTaken = $false
	try {
		try {
			$playLock = New-Object System.Threading.Mutex($false, 'Local\MusicPlayerWinPlayLock')
			try {
				$lockTaken = $playLock.WaitOne(2000)
			} catch {
				$ex = $_.Exception
				if ($ex -is [System.Threading.AbandonedMutexException] -or $ex.InnerException -is [System.Threading.AbandonedMutexException]) {
					$lockTaken = $true
				} else {
					throw
				}
			}
		} catch {
			$lockTaken = $false
		}
		if (-not $lockTaken) {
			return @{ ok = $false; busy = $true }
		}

		[MpStealthGuard]::Boost(5000)
		Ensure-ClientHidden ([IntPtr]::Zero)

		$win = Get-MusicWindow
		if (-not $win) { return @{ ok = $false; reason = 'unavailable' } }
		$toggle = Find-ByAutomationId $win 'PlayQueueToggleButton'
		if (-not $toggle) { return @{ ok = $false; reason = 'unavailable' } }
		$tp = $null
		try {
			if (-not $toggle.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
				return @{ ok = $false; reason = 'unavailable' }
			}
		} catch {
			return @{ ok = $false; reason = 'unavailable' }
		}

		$restore = ($tp.Current.ToggleState.ToString() -eq 'Off')
		$cleared = $false
		$buttonCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
		try {
			if ($restore) {
				$tp.Toggle()
				$readyDeadline = (Get-Date).AddMilliseconds(350)
				while ($true) {
					$ready = $false
					try {
						$probeButtons = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCond)
						foreach ($b in $probeButtons) {
							try {
								$nm = [string]$b.Current.Name
								if ($nm -match '^(清除|Clear|自动连播|自動連播|Autoplay)$') { $ready = $true; break }
							} catch { }
						}
					} catch { }
					if (-not $ready) {
						try {
							if ((Get-PlayQueueLists $win).Count -gt 0) { $ready = $true }
						} catch { }
					}
					if ($ready -or (Get-Date) -ge $readyDeadline) { break }
					Start-Sleep -Milliseconds 50
				}
			}

			$buttons = @()
			try { $buttons = @($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCond)) } catch { $buttons = @() }

			if (-not $script:autoplayDisabled) {
				foreach ($b in $buttons) {
					try {
						$nm = [string]$b.Current.Name
						if ($nm -match '^(自动连播|自動連播|Autoplay)$') {
							$atp = $null
							if ($b.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$atp)) {
								try {
									if ($atp.Current.ToggleState.ToString() -ne 'Off') {
										$atp.Toggle()
										$offDeadline = (Get-Date).AddMilliseconds(150)
										while ((Get-Date) -lt $offDeadline) {
											if ($atp.Current.ToggleState.ToString() -eq 'Off') { break }
											Start-Sleep -Milliseconds 40
										}
									}
								} catch { }
								try { $script:autoplayDisabled = ($atp.Current.ToggleState.ToString() -eq 'Off') } catch { }
							}
							break
						}
					} catch { }
				}
			}

			if (-not $keepUpNext) {
				foreach ($b in $buttons) {
					try {
						$nm = [string]$b.Current.Name
						if ($nm -match '^(清除|Clear)$') {
							$cip = $null
							if ($b.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$cip)) {
								try {
									$cip.Invoke()
									$cleared = $true
								} catch { }
								$clearDeadline = (Get-Date).AddMilliseconds(200)
								while ((Get-Date) -lt $clearDeadline) {
									if ((Get-PlayQueueListViewChildCount $win) -eq 0) { break }
									Start-Sleep -Milliseconds 40
								}
								break
							}
						}
					} catch { }
				}
			}
		} finally {
			if ($restore) {
				try {
					if ($tp.Current.ToggleState.ToString() -ne 'Off') {
						$tp.Toggle()
						$offDeadline = (Get-Date).AddMilliseconds(400)
						while ((Get-Date) -lt $offDeadline) {
							if ($tp.Current.ToggleState.ToString() -eq 'Off') { break }
							Start-Sleep -Milliseconds 50
						}
					}
				} catch { }
			}
		}

		return @{ ok = $true; autoplayDisabled = [bool]$script:autoplayDisabled; cleared = [bool]$cleared }
	} finally {
		if ($playLock) {
			if ($lockTaken) {
				try { $playLock.ReleaseMutex() } catch { }
			}
			try { $playLock.Dispose() } catch { }
		}
	}
}

function Prepare-Track([string]$catalogId, [string]$title, [int]$trackNumber, [string]$storefront, [string]$album = '', [string]$artist = '', [string]$albumCatalogId = '') {
	if (-not $catalogId) { return @{ prepared = $false } }
	$sf = if ($storefront) { $storefront } else { 'jp' }
	$targetAlbumKey = Make-AlbumIdentity $albumCatalogId $artist $album

	if ($catalogId -eq $script:preparedCatalogId) {
		$winNow = Get-MusicWindow
		if ($winNow) {
			$tracksNow = Get-AlbumTracks $winNow
			if ($tracksNow.Count -gt 0 -and (Find-ByAutomationId $winNow 'PlayButtonElement') -and ((Find-AlbumIndex $tracksNow $title $trackNumber -TitleOnly) -ge 0) -and (($catalogId -eq $script:lastPlayedCatalogId) -or ($targetAlbumKey -and $targetAlbumKey -eq $script:lastPlayedAlbumKey))) {
				$script:preparedAlbumKey = $targetAlbumKey
				return @{ prepared = $true; alreadyLoaded = $true; catalogId = $catalogId }
			}
		}
	}

	$playLock = $null
	$lockTaken = $false
	try {
		try {
			$playLock = New-Object System.Threading.Mutex($false, 'Local\MusicPlayerWinPlayLock')
			try {
				$lockTaken = $playLock.WaitOne(500)
			} catch {
				$ex = $_.Exception
				if ($ex -is [System.Threading.AbandonedMutexException] -or $ex.InnerException -is [System.Threading.AbandonedMutexException]) {
					$lockTaken = $true
				} else {
					throw
				}
			}
		} catch {
			$lockTaken = $false
		}
		if (-not $lockTaken) {
			return @{ prepared = $false; busy = $true }
		}

		[MpStealthGuard]::Boost(8000)
		Ensure-ClientHidden ([IntPtr]::Zero)

		$win = Get-MusicWindow
		$beforeAlbumTracks = Get-AlbumTracks $win
		$beforeSig = ''
		if ($beforeAlbumTracks.Count -gt 0) {
			$beforeSig = (($beforeAlbumTracks | Select-Object -First 3 | ForEach-Object { [string]$_.raw }) -join '|')
		}
		if ($beforeAlbumTracks.Count -gt 0 -and (Find-AlbumIndex $beforeAlbumTracks $title $trackNumber -TitleOnly) -ge 0 -and (Find-ByAutomationId $win 'PlayButtonElement') -and (($catalogId -eq $script:lastPlayedCatalogId) -or ($targetAlbumKey -and $targetAlbumKey -eq $script:lastPlayedAlbumKey))) {
			$script:preparedCatalogId = $catalogId
			$script:preparedPageSig = $beforeSig
			$script:preparedAlbumKey = $targetAlbumKey
			return @{ prepared = $true; alreadyLoaded = $true; catalogId = $catalogId }
		}

		$null = Start-Process -FilePath "music://music.apple.com/$sf/song/$catalogId"

		$navStart = Get-Date
		$navDeadline = $navStart.AddMilliseconds(6500)
		$albumTracks = @()
		$sigNow = $beforeSig
		$sigChangedAt = $null
		$loaded = $false
		$tick = 0
		while ((Get-Date) -lt $navDeadline) {
			try {
				$win = Get-MusicWindow
				if ($win) {
					$albumTracks = Get-AlbumTracks $win
					if ($albumTracks.Count -gt 0) {
						$play = Find-ByAutomationId $win 'PlayButtonElement'
						if ($play) {
							$sigNow = (($albumTracks | Select-Object -First 3 | ForEach-Object { [string]$_.raw }) -join '|')
							$elapsed = ((Get-Date) - $navStart).TotalSeconds
							$targetOnPage = (Find-AlbumIndex $albumTracks $title $trackNumber -TitleOnly) -ge 0
							if ($sigNow -ne $beforeSig) {
								if ($targetOnPage) { $loaded = $true; break }
								if (-not $sigChangedAt) { $sigChangedAt = Get-Date }
								elseif (((Get-Date) - $sigChangedAt).TotalMilliseconds -ge 250) { $loaded = $true; break }
							} elseif ($targetOnPage -and $targetAlbumKey -and $targetAlbumKey -eq $script:lastPlayedAlbumKey -and $elapsed -ge 0.9) {
								$loaded = $true
								break
							}
						}
					}
				}
			} catch { }
			$tick++
			if (($tick % 50) -eq 0) { try { [MpStealthGuard]::Boost(8000) } catch { } }
			Start-Sleep -Milliseconds 70
		}

		if ($loaded) {
			$script:preparedCatalogId = $catalogId
			$script:preparedPageSig = $sigNow
			$script:preparedAlbumKey = $targetAlbumKey
			return @{ prepared = $true; alreadyLoaded = $false; catalogId = $catalogId; trackCount = $albumTracks.Count }
		}
		$script:preparedCatalogId = ''
		$script:preparedPageSig = ''
		$script:preparedAlbumKey = ''
		return @{ prepared = $false; catalogId = $catalogId }
	} finally {
		if ($playLock) {
			if ($lockTaken) {
				try { $playLock.ReleaseMutex() } catch { }
			}
			try { $playLock.Dispose() } catch { }
		}
	}
}

function Invoke-Request($req) {
	$op = [string]$req.op
	switch ($op) {
		'state' { return Get-PlaybackState }
		'play' { return Invoke-Transport 'play' }
		'pause' { return Invoke-Transport 'pause' }
		'toggle' { return Invoke-Transport 'toggle' }
		'next' { return Invoke-Skip 'next' }
		'previous' { return Invoke-Skip 'previous' }
		'seek' { return Set-Seek ([double]$req.seconds) }
		'volume' {
			$clamped = [Math]::Max(0.0, [Math]::Min(1.0, [double]$req.level))
			$ok = Set-AppVolume $clamped
			return @{ volume = $clamped; muted = ($clamped -le 0.001); applied = [bool]$ok }
		}
		'hide' {
			try { [MpStealthGuard]::EnforceNow() } catch { }
			Start-Sleep -Milliseconds 20
			return $true
		}
		'playTrack' {
			return Play-Track -catalogId ([string]$req.catalogId) -title ([string]$req.title) -trackNumber ([int]$req.trackNumber) -storefront ([string]$req.storefront) -album ([string]$req.album) -artist ([string]$req.artist) -albumCatalogId ([string]$req.albumCatalogId)
		}
		'clearQueue' { return Clear-ClientUpNext ([bool]$req.keepUpNext) }
		'prepareTrack' {
			return Prepare-Track -catalogId ([string]$req.catalogId) -title ([string]$req.title) -trackNumber ([int]$req.trackNumber) -storefront ([string]$req.storefront) -album ([string]$req.album) -artist ([string]$req.artist) -albumCatalogId ([string]$req.albumCatalogId)
		}
		'queue' { return Get-ClientQueue }
		'account' { return Get-AccountName }
		default { throw "unknown op: $($req.op)" }
	}
}

function Get-StateSignature($st) {
	if ($null -eq $st) { return '' }
	$vol = -1
	if ($null -ne $st.volume -and [double]$st.volume -ge 0) {
		$vol = [Math]::Round([double]$st.volume, 3)
	}
	$volText = ([double]$vol).ToString('0.###', [System.Globalization.CultureInfo]::InvariantCulture)
	return ("{0}|{1}|{2}|{3}|{4}|{5}|{6}|{7}" -f $st.running, $st.session, $st.status, $st.title, $st.artist, $volText, $st.muted, $st.audioBadge)
}

$script:lastStateSig = $null
$script:lastStatePos = -1.0
$script:lastStateDur = 0.0
$script:lastStateAt = [DateTime]::MinValue
$script:lastStateStatus = ''

function Update-StatePush {
	$st = Get-PlaybackState -Lightweight
	if ($st.session -and ($st.status -eq 'Playing' -or $st.status -eq 'Paused') -and (Test-IsTransientTitle $st.title)) {
		return
	}
	$sig = Get-StateSignature $st
	$now = [DateTime]::UtcNow
	$jump = $false
	if ($st.session -and $script:lastStateAt -ne [DateTime]::MinValue -and $script:lastStatePos -ge 0) {
		$elapsed = 0.0
		if ($script:lastStateStatus -eq 'Playing' -and $st.status -eq 'Playing') {
			$elapsed = ($now - $script:lastStateAt).TotalMilliseconds
		}
		if ($elapsed -ge 0 -and $elapsed -lt 5000) {
			$expected = $script:lastStatePos + $elapsed
			if ([Math]::Abs([double]$st.positionMs - $expected) -gt 2500) { $jump = $true }
		}
	}
	$changed = ($null -eq $script:lastStateSig) -or ($sig -ne $script:lastStateSig)
	if ($changed -or $jump) {
		Emit-Event 'state' $st
	}
	$script:lastStateSig = $sig
	$script:lastStatePos = [double]$st.positionMs
	$script:lastStateDur = [double]$st.durationMs
	$script:lastStateAt = $now
	$script:lastStateStatus = [string]$st.status
}

function Stop-StaleBridgeInstances {
	try {
		$others = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
			Where-Object {
				$_.ProcessId -ne $PID -and
				$_.CommandLine -and
				$_.CommandLine -like '*windows-music-bridge.ps1*'
			})
		foreach ($p in $others) {
			$ppid = [int]$p.ParentProcessId
			$parentAlive = $false
			if ($ppid -gt 0) {
				$parentAlive = [bool](Get-Process -Id $ppid -ErrorAction SilentlyContinue)
			}
			if (-not $parentAlive) {
				try { Stop-Process -Id ([int]$p.ProcessId) -Force -ErrorAction SilentlyContinue } catch { }
			}
		}
	} catch { }
}

Stop-StaleBridgeInstances
[MpStealthGuard]::Start()
Ensure-ClientHidden ([IntPtr]::Zero)

# Windows PowerShell 5.1 wraps Console.In in a SyncTextReader whose ReadLineAsync()
# blocks synchronously. Swap in a StreamReader over the same stdin handle so the
# main loop's ReadLineAsync() is truly asynchronous and idle state ticks keep running.
try {
	$inField = [Console].GetField('_in', [System.Reflection.BindingFlags]'NonPublic,Static')
	if ($inField) {
		$rawIn = [Console]::OpenStandardInput()
		$asyncIn = [System.IO.StreamReader]::new($rawIn, [Console]::InputEncoding, $false, 4096, $true)
		$inField.SetValue($null, $asyncIn)
	}
} catch { }

$quit = $false
try {
	$lineTask = [Console]::In.ReadLineAsync()
	$lastTick = [DateTime]::MinValue
	while (-not $quit) {
		$got = $false
		try { $got = $lineTask.Wait(10) } catch { $got = $true }
		if ($got) {
			$line = $null
			try { $line = $lineTask.Result } catch { $line = $null }
			if ($null -eq $line) { break }
			$lineTask = [Console]::In.ReadLineAsync()
			$trim = $line.Trim()
			if ($trim) {
				$id = $null
				try {
					$req = $trim | ConvertFrom-Json
					$id = $req.id
					if ([string]$req.op -eq 'quit') {
						try { [MpStealthGuard]::Stop() } catch { }
						Reply $id $true
						$quit = $true
					} else {
						$value = Invoke-Request $req
						Reply $id $value
					}
				} catch {
					Write-Diag "request failed: $($_.Exception.Message)"
					Fail $id $_.Exception.Message
				}
			}
		}
		if ($quit) { break }
		$tickMs = 450
		if ($script:lastStateStatus -eq 'Playing' -and $script:lastStateDur -gt 0 -and ($script:lastStateDur - $script:lastStatePos) -le 3500) {
			$tickMs = 150
		}
		$now = [DateTime]::UtcNow
		if ($lastTick -eq [DateTime]::MinValue -or ($now - $lastTick).TotalMilliseconds -ge $tickMs) {
			$lastTick = $now
			try { Update-StatePush } catch { }
		}
	}
} finally {
	try { [MpStealthGuard]::Stop() } catch { }
}
