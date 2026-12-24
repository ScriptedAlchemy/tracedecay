// Windows has no FIFO that blocks an opener, and Node's child.kill('SIGINT')
// terminates a process there without running its handlers. This helper supplies
// both halves with system calls: an oplock holds whoever opens the file until
// this process exits, and a console event is what Ctrl+C delivers.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;

static class WindowsEnumerationGate {
  const uint GenericRead = 0x80000000, ShareAll = 7, OpenExisting = 3, Overlapped = 0x40000000;
  const uint RequestBatchOplock = 0x00090008;
  const int IoPending = 997;

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(IntPtr file, uint code, IntPtr input, uint inputSize, IntPtr output, uint outputSize,
    IntPtr returned, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AttachConsole(uint processId);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GenerateConsoleCtrlEvent(uint controlEvent, uint processGroup);

  static void Check(bool ok) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  static void Main(string[] args) {
    IntPtr file = CreateFileW(args[0], GenericRead, ShareAll, IntPtr.Zero, OpenExisting, Overlapped, IntPtr.Zero);
    Check(file != new IntPtr(-1));
    using (var broken = new ManualResetEvent(false)) {
      var request = new NativeOverlapped { EventHandle = broken.SafeWaitHandle.DangerousGetHandle() };
      IntPtr overlapped = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(NativeOverlapped)));
      Marshal.StructureToPtr(request, overlapped, false);
      // A granted oplock stays pending until another process opens the file.
      if (DeviceIoControl(file, RequestBatchOplock, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, overlapped))
        throw new InvalidOperationException("The oplock was not held.");
      Check(Marshal.GetLastWin32Error() == IoPending);
      Console.WriteLine("held");
      broken.WaitOne();
      Console.WriteLine("opened");

      string processId = Console.ReadLine();
      if (processId == null) return;
      FreeConsole();
      Check(AttachConsole(uint.Parse(processId)));
      Check(SetConsoleCtrlHandler(IntPtr.Zero, true));
      Check(GenerateConsoleCtrlEvent(0, 0));
      // Keep the opener blocked until the test ends this process.
      Console.ReadLine();
    }
  }
}
