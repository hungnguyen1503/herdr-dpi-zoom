using System;
using System.Runtime.InteropServices;

public struct RECT
{
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
}

public class Program
{
    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

    [DllImport("user32.dll", EntryPoint = "FindWindowW", CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetThreadDesktop(IntPtr hDesktop);

    public static IntPtr FindHerdrWindow()
    {
        IntPtr hwnd = FindWindow("Zed::Window", null);
        if (hwnd == IntPtr.Zero) hwnd = FindWindow(null, "Herdr");
        if (hwnd != IntPtr.Zero) return hwnd;

        IntPtr d = OpenDesktop("default", 0, false, 0x01FF);
        if (d != IntPtr.Zero)
        {
            SetThreadDesktop(d);
            hwnd = FindWindow("Zed::Window", null);
            if (hwnd == IntPtr.Zero) hwnd = FindWindow(null, "Herdr");
        }
        return hwnd;
    }

    public static int Main()
    {
        try
        {
            IntPtr hwnd = FindHerdrWindow();
            if (hwnd == IntPtr.Zero)
            {
                Console.WriteLine("{\"dpi\":0}");
                return 0;
            }

            uint dpi = GetDpiForWindow(hwnd);
            RECT rect;
            bool gotRect = GetWindowRect(hwnd, out rect);

            if (!gotRect || dpi == 0)
            {
                Console.WriteLine("{\"dpi\":0}");
                return 0;
            }

            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            Console.WriteLine(string.Format("{{\"dpi\":{0},\"x\":{1},\"y\":{2},\"w\":{3},\"h\":{4},\"win_w\":{3},\"win_h\":{4}}}",
                dpi, rect.Left, rect.Top, w, h));
            return 0;
        }
        catch (Exception ex)
        {
            string msg = ex.Message.Replace("\r", " ").Replace("\n", " ").Replace("\"", " ");
            Console.WriteLine(string.Format("{{\"dpi\":0,\"error\":\"{0}\"}}", msg));
            return 0;
        }
    }
}
