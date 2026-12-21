// Send window messages to the offscreen application a test launched. Nothing moves the real pointer, changes the
// focus of the desktop or reaches another program. Modifier keys are set in the keyboard state of the application's
// own window thread.
import { createInterface } from 'node:readline'
import { ownSpawn, spawnedPids } from '../_procs.mjs'

const source = `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class EditorInput {
  delegate bool Each(IntPtr hwnd, IntPtr data);
  struct Point { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr mode);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern int MapVirtualKeyW(int key, int kind);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Point point);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int how);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(int from, int to, bool attach);
  [DllImport("user32.dll")] static extern bool SetKeyboardState(byte[] keys);
  [DllImport("user32.dll")] static extern IntPtr GetCursor();
  [DllImport("user32.dll")] static extern IntPtr LoadCursorW(IntPtr module, IntPtr name);
  [DllImport("kernel32.dll")] static extern int GetCurrentThreadId();

  public static IntPtr Main;
  static readonly int[] Keypad = { 0x2d, 0x23, 0x28, 0x22, 0x25, 0x0c, 0x27, 0x24, 0x26, 0x21 };

  // Panels are the other visible windows of the process, oldest last.
  public static IntPtr Panel(int pid) {
    var found = IntPtr.Zero;
    EnumWindows((hwnd, _) => {
      int owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner == pid && hwnd != Main && IsWindowVisible(hwnd)) { found = hwnd; return false; }
      return true;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) throw new Exception("No panel window");
    return found;
  }

  static void Post(IntPtr hwnd, int msg, long w, long l) {
    if (!PostMessageW(hwnd, msg, (IntPtr)w, (IntPtr)l)) throw new Exception("Window event failed");
  }

  // The cursor belongs to the attached threads together.
  public static string Cursor() {
    var now = GetCursor();
    if (now == IntPtr.Zero) return "none";
    foreach (var known in new Dictionary<string, int> { { "arrow", 32512 }, { "text", 32513 }, { "pointer", 32649 }, { "no-drop", 32648 } })
      if (LoadCursorW(IntPtr.Zero, (IntPtr)known.Value) == now) return known.Key;
    return "other";
  }

  static long Pair(int low, int high) { return (uint)(low & 65535) + ((long)(high & 65535) << 16); }

  // Attached threads share one keyboard state, which Windows resets when they part.
  public static void Attach() {
    int pid;
    if (!AttachThreadInput(GetCurrentThreadId(), GetWindowThreadProcessId(Main, out pid), true)) throw new Exception("Cannot attach");
    Hold(new int[0]);
  }

  // The virtual keys in the list stay down until the next call.
  static void Hold(int[] keys) {
    var state = new byte[256];
    foreach (var key in keys) state[key] = 0x80;
    state[0x90] = 1; // Num Lock is on, whatever the real keyboard says.
    if (!SetKeyboardState(state)) throw new Exception("Cannot hold keys");
  }

  public static void Send(IntPtr hwnd, string name, int x, int y, int value, int[] keys) {
    long at = Pair(x, y);
    switch (name) {
      case "move": Post(hwnd, 0x200, value, at); break;
      case "down": Post(hwnd, 0x201, 1, at); break;
      case "up": Post(hwnd, 0x202, 0, at); break;
      case "rightDown": Post(hwnd, 0x204, 2, at); break;
      case "rightUp": Post(hwnd, 0x205, 0, at); break;
      case "middleDown": Post(hwnd, 0x207, 16, at); break;
      case "middleUp": Post(hwnd, 0x208, 0, at); break;
      case "backDown": Post(hwnd, 0x20b, (1 << 16) | 32, at); break;
      case "backUp": Post(hwnd, 0x20c, 1 << 16, at); break;
      case "wheel": case "pinch": case "tilt":
        var pos = new Point { X = x, Y = y };
        if (!ClientToScreen(hwnd, ref pos)) throw new Exception("Cannot locate the window");
        Post(hwnd, name == "tilt" ? 0x20e : 0x20a, Pair(name == "pinch" ? 8 : 0, value), Pair(pos.X, pos.Y));
        break;
      case "hold": Hold(keys); break;
      case "setCursor": Post(hwnd, 0x20, (long)hwnd, Pair(1, 0x200)); break;
      case "keyDown": case "keyUp": case "sysKeyDown": case "sysKeyUp":
        int key = value, scan = MapVirtualKeyW(value, 0);
        // Without Num Lock the same key sends an arrow. Its scan code says that it is the keypad's.
        if (key >= 0x60 && key <= 0x69) scan = MapVirtualKeyW(Keypad[key - 0x60], 0);
        bool extended = (key >= 0x21 && key <= 0x2e) || key == 0x5b || key == 0x5c || key == 0x5d;
        bool up = name.EndsWith("Up");
        int msg = name.StartsWith("sys") ? (up ? 0x105 : 0x104) : (up ? 0x101 : 0x100);
        Post(hwnd, msg, key, 1 + Pair(0, scan) + (extended ? 1L << 24 : 0) + (up ? 3L << 30 : 0));
        break;
      case "char": Post(hwnd, 0x102, value, 1); break;
      // A window has the focus only while its frame is active too.
      case "focus": Post(hwnd, 0x86, 1, 0); Post(hwnd, 0x7, 0, 0); break;
      case "blur": Post(hwnd, 0x8, 0, 0); Post(hwnd, 0x86, 0, 0); break;
      case "show": ShowWindow(hwnd, value); break;
      case "close": Post(hwnd, 0x10, 0, 0); break;
      default: throw new ArgumentException(name);
    }
  }
}
'@
$null = [EditorInput]::SetThreadDpiAwarenessContext([IntPtr](-4))
$target = [int]$env:OIP_INPUT_PID
[EditorInput]::Main = (Get-Process -Id $target).MainWindowHandle
if (![EditorInput]::Main.ToInt64()) { throw 'No editor window' }
[EditorInput]::Attach()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    foreach ($step in ($line | ConvertFrom-Json)) {
      $window = if ($step.panel) { [EditorInput]::Panel($target) } else { [EditorInput]::Main }
      [EditorInput]::Send($window, $step.name, $step.x, $step.y, $step.value, [int[]]@($step.keys | Where-Object { $_ }))
      # Windows adds the character of a key behind the messages that already wait. A person leaves time between them.
      Start-Sleep -Milliseconds 12
    }
    [Console]::Out.WriteLine('ok ' + [EditorInput]::Cursor())
  } catch { [Console]::Out.WriteLine([string]$_) }
}
`

/** A line to the windows of `child`. Each step is `{ name, x, y, value, keys, panel }` in physical client pixels. */
export function nativeInput(child) {
  if (!spawnedPids.has(child.pid) || child.exitCode !== null) throw Error('Native editor process is unavailable')
  const shell = ownSpawn('powershell.exe', ['-NoProfile', '-Command', source], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, OIP_INPUT_PID: String(child.pid) },
  })
  shell.on('exit', () => spawnedPids.delete(shell.pid))
  const replies = createInterface(shell.stdout)[Symbol.asyncIterator]()
  return {
    /** Resolves to the cursor of the window once the steps are sent. */
    async send(...steps) {
      shell.stdin.write(JSON.stringify(steps.flat()) + '\n')
      const { value, done } = await replies.next()
      if (done || !value.startsWith('ok ')) throw Error('Native input failed: ' + value)
      return value.slice(3)
    },
    close() { shell.stdin.end() },
  }
}

export const clickAt = ({ x, y }, panel) => ['move', 'down', 'up'].map(name => ({ name, x, y, panel }))
export const tap = (value, panel) => ['keyDown', 'keyUp'].map(name => ({ name, value, panel }))
