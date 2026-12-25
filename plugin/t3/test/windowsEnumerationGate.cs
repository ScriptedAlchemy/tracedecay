// Windows has no FIFO that blocks an opener, and Node's child.kill('SIGINT')
// terminates a process there without running its handlers. This helper supplies
// both halves with system calls: an oplock holds whoever opens the file until
// this process exits, and a console event is what Ctrl+C delivers.
//
// It also keeps a handle to every Git under the test process. A handle stays
// tied to its process after exit, while Windows may reuse the bare ID at once.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

static class WindowsEnumerationGate {
  const uint GenericRead = 0x80000000, ShareAll = 7, OpenExisting = 3, Overlapped = 0x40000000;
  const uint RequestBatchOplock = 0x00090008, SnapshotProcesses = 2;
  const int IoPending = 997, NoMoreFiles = 18;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ProcessEntry {
    public uint Size, Usage, Id;
    public IntPtr Heap;
    public uint Module, Threads, ParentId;
    public int Priority;
    public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(IntPtr file, uint code, IntPtr input, uint inputSize, IntPtr output, uint outputSize,
    IntPtr returned, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AllocConsole();
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AttachConsole(uint processId);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GenerateConsoleCtrlEvent(uint controlEvent, uint processGroup);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  static void Check(bool ok) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  static List<ProcessEntry> Snapshot() {
    var entries = new List<ProcessEntry>();
    IntPtr snapshot = CreateToolhelp32Snapshot(SnapshotProcesses, 0);
    Check(snapshot != new IntPtr(-1));
    try {
      var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
      Check(Process32FirstW(snapshot, ref entry));
      do entries.Add(entry); while (Process32NextW(snapshot, ref entry));
      Check(Marshal.GetLastWin32Error() == NoMoreFiles);
    } finally {
      CloseHandle(snapshot);
    }
    return entries;
  }

  static List<Process> GitUnder(uint root) {
    List<ProcessEntry> entries = Snapshot();
    var tree = new HashSet<uint> { root };
    for (int size = 0; size != tree.Count;) {
      size = tree.Count;
      foreach (ProcessEntry entry in entries) if (tree.Contains(entry.ParentId)) tree.Add(entry.Id);
    }
    DateTime rootStart = Process.GetProcessById((int)root).StartTime;
    var found = new List<Process>();
    foreach (ProcessEntry entry in entries) {
      if (!tree.Contains(entry.Id) || !entry.Name.Equals("git.exe", StringComparison.OrdinalIgnoreCase)) continue;
      try {
        Process git = Process.GetProcessById((int)entry.Id);
        // Reading Handle opens it, which pins the ID. An older process only
        // appears here because its parent's ID was reused.
        if (git.Handle != IntPtr.Zero && git.StartTime >= rootStart) found.Add(git);
      } catch (ArgumentException) {
        // It exited after the snapshot, so it is not the one that is blocked.
      } catch (InvalidOperationException) {
      }
    }
    return found;
  }

  static List<int> Running(List<Process> processes) {
    var running = new List<int>();
    foreach (Process process in processes) if (!process.HasExited) running.Add(process.Id);
    return running;
  }

  // A detached Node child has no console to attach to. Start the real CLI
  // inside a private console so the test runner never receives its Ctrl+C.
  static void Launch(string node) {
    var output = Console.OpenStandardOutput();
    var errors = Console.OpenStandardError();
    FreeConsole();
    Check(AllocConsole());
    // Keep libuv's Windows quoting of the original CLI arguments, including JSON.
    const string marker = " --cli-arguments ";
    string command = Environment.CommandLine;
    int start = command.IndexOf(marker, StringComparison.Ordinal);
    if (start < 0) throw new ArgumentException("Missing CLI arguments");
    var options = new ProcessStartInfo(node, command.Substring(start + marker.Length)) {
      UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true
    };
    using (Process cli = Process.Start(options)) {
      // Install this only after starting Node. The child must not inherit it.
      Check(SetConsoleCtrlHandler(IntPtr.Zero, true));
      var stdout = cli.StandardOutput.BaseStream.CopyToAsync(output);
      var stderr = cli.StandardError.BaseStream.CopyToAsync(errors);
      cli.WaitForExit();
      System.Threading.Tasks.Task.WaitAll(stdout, stderr);
      Environment.ExitCode = cli.ExitCode;
    }
  }

  static void Interrupt(uint processId) {
    FreeConsole();
    Check(AttachConsole(processId));
    Check(SetConsoleCtrlHandler(IntPtr.Zero, true));
    Check(GenerateConsoleCtrlEvent(0, 0));
  }

  static void AwaitExit(List<Process> processes, int milliseconds) {
    Stopwatch elapsed = Stopwatch.StartNew();
    foreach (Process process in processes)
      process.WaitForExit((int)Math.Max(0, milliseconds - elapsed.ElapsedMilliseconds));
    List<int> running = Running(processes);
    Console.WriteLine(running.Count == 0 ? "exited" : "running " + string.Join(" ", running));
  }

  static void End(List<Process> processes) {
    foreach (Process process in processes) {
      try {
        if (!process.HasExited) process.Kill();
      } catch (InvalidOperationException) {
        // It exited first.
      } catch (Win32Exception) {
        // Windows refuses to end a process that is already exiting.
      }
      if (!process.WaitForExit(5000)) Console.Error.WriteLine("Git " + process.Id + " did not stop.");
    }
  }

  static void Main(string[] args) {
    if (args.Length > 1 && args[1] == "--cli-arguments") {
      Launch(args[0]);
      return;
    }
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

      List<Process> processes = GitUnder(uint.Parse(args[1]));
      string line = "opened";
      foreach (Process process in processes)
        line += " " + process.Id + ":" + (long)Math.Ceiling((DateTime.Now - process.StartTime).TotalMilliseconds);
      Console.WriteLine(line);

      // The opener stays blocked until this process exits. End Git before that,
      // so a Git left behind never resumes.
      try {
        for (string command; (command = Console.ReadLine()) != null;) {
          string[] words = command.Split(' ');
          if (words[0] == "interrupt") {
            Interrupt(uint.Parse(words[1]));
            Console.WriteLine("interrupted");
          }
          else if (words[0] == "await") AwaitExit(processes, int.Parse(words[1]));
          else throw new ArgumentException(command);
        }
      } finally {
        End(processes);
      }
    }
  }
}
