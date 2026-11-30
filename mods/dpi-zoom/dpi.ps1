# Prints one JSON line describing Herdr's window: {"dpi":N,"x":..,"y":..,"w":..,"h":..}
# where w/h are physical pixels and dpi is the window's DPI (96 = 100% scale).
# Prints {"dpi":0} when no herdr-app window is open, so callers can skip.
$ErrorActionPreference = 'Stop'

try {
  if (-not ("HerdrDpi" -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Threading;
using System.Runtime.InteropServices;

public struct HerdrRect
{
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
}

public class HerdrDpi
{
    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hwnd, out HerdrRect rect);

    [DllImport("user32.dll", EntryPoint = "FindWindowW", CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetThreadDesktop(IntPtr hDesktop);

    public static IntPtr FindLiveWindow()
    {
        IntPtr hwnd = FindWindow("Zed::Window", null);
        if (hwnd == IntPtr.Zero) hwnd = FindWindow(null, "Herdr");
        if (hwnd != IntPtr.Zero) return hwnd;

        IntPtr result = IntPtr.Zero;
        Thread t = new Thread(() => {
            IntPtr d = OpenDesktop("default", 0, false, 0x01FF);
            if (d != IntPtr.Zero) {
                SetThreadDesktop(d);
                IntPtr h = FindWindow("Zed::Window", null);
                if (h == IntPtr.Zero) h = FindWindow(null, "Herdr");
                result = h;
            }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        return result;
    }
}
'@
  }

  $hwnd = [IntPtr]::Zero
  $proc = Get-Process -Name 'herdr-app' -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } |
    Select-Object -First 1

  if ($proc) {
    $hwnd = [IntPtr]$proc.MainWindowHandle
  }

  if ($hwnd -eq [IntPtr]::Zero) {
    $hwnd = [HerdrDpi]::FindLiveWindow()
  }

  if ($hwnd -eq [IntPtr]::Zero) {
    Write-Output '{"dpi":0}'
    exit 0
  }

  $dpi = [HerdrDpi]::GetDpiForWindow($hwnd)
  $rect = New-Object HerdrRect
  $gotRect = [HerdrDpi]::GetWindowRect($hwnd, [ref]$rect)

  if (-not $gotRect -or $dpi -eq 0) {
    Write-Output '{"dpi":0}'
    exit 0
  }

  $sw = 0
  $sh = 0
  try {
    Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
    $screen = [System.Windows.Forms.Screen]::FromHandle($hwnd)
    if ($screen) {
      $sw = [int]$screen.Bounds.Width
      $sh = [int]$screen.Bounds.Height
    }
  } catch {}

  $out = [ordered]@{
    dpi   = [int]$dpi
    x     = $rect.Left
    y     = $rect.Top
    w     = if ($sw -gt 0) { $sw } else { $rect.Right - $rect.Left }
    h     = if ($sh -gt 0) { $sh } else { $rect.Bottom - $rect.Top }
    win_w = $rect.Right - $rect.Left
    win_h = $rect.Bottom - $rect.Top
  }
  Write-Output ($out | ConvertTo-Json -Compress)
}
catch {
  $msg = [string]$_.Exception.Message
  $msg = $msg -replace '[\r\n]+', ' ' -replace '["\\]', ' '
  Write-Output ('{"dpi":0,"error":"' + $msg + '"}')
}
