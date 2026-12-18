'use strict';
// PC-control helper for the VR room. Run it on the PC (pc-control.bat) only while you want it.
//
// It does three small things, and nothing else:
//   1. Hotkey Ctrl+Alt+P flips the PC's physical mouse and keyboard between "VR" (they steer the
//      headset, via /pad.html) and "PC" (they work Excel and everything else as normal).
//   2. Clicking the PC screen window inside the headset hands the mouse to the PC and puts the
//      cursor where you clicked (when the whole screen is shared).
//   3. Switching back to VR brings the /pad.html window forward and recaptures the mouse.
//
// It never clicks or types anything on your behalf (the only key it presses is F24, to the pad
// page). It only talks to the VR server on this same PC. Stop it with Ctrl+C or by closing the window.
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = Number(process.env.VR_PORT) || 8443;
const SCHEME = process.env.VR_PLAIN_HTTP ? 'ws' : 'wss';
const URL = `${SCHEME}://localhost:${PORT}/relay?role=control`;

const PS = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
public static class W {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int k);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, int flags, UIntPtr extra);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  public static IntPtr FindByTitle(string part) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      StringBuilder sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      if (sb.ToString().IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static string Focus(string part) {
    IntPtr h = FindByTitle(part);
    if (h == IntPtr.Zero) return "NOWIN";
    if (IsIconic(h)) ShowWindow(h, 9);
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); // Alt tap lets us take the foreground
    SetForegroundWindow(h);
    Thread.Sleep(120);
    keybd_event(0x87, 0, 0, UIntPtr.Zero); keybd_event(0x87, 0, 2, UIntPtr.Zero); // F24: the pad page recaptures the mouse on it
    return "FOCUSED";
  }
  static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }
  public static void Start() {
    Thread t = new Thread(new ThreadStart(Poll));
    t.IsBackground = true;
    t.Start();
  }
  public static void Poll() {
    bool was = false;
    while (true) {
      bool now = Down(0x11) && Down(0x12) && Down(0x50); // Ctrl+Alt+P
      if (now && !was) Console.WriteLine("HOTKEY");
      was = now;
      Thread.Sleep(30);
    }
  }
}
"@
[void][W]::SetProcessDPIAware()
[W]::Start()
Write-Output ("SIZE " + [W]::GetSystemMetrics(0) + " " + [W]::GetSystemMetrics(1))
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $p = $line.Trim().Split(' ')
  switch ($p[0]) {
    'POS' { [void][W]::SetCursorPos([int]$p[1], [int]$p[2]); Write-Output 'MOVED' }
    'GETPOS' { $pt = New-Object W+POINT; [void][W]::GetCursorPos([ref]$pt); Write-Output ("POS " + $pt.X + " " + $pt.Y) }
    'FOCUS' { Write-Output ([W]::Focus('PC mouse and keyboard')) }
    'QUIT' { break }
  }
}
`;

let screen = { w: 1920, h: 1080 };
let locked = false; // whether the pad page currently has the mouse (VR mode)
let surface = 'monitor';
let ws = null;
let alive = true;

const fs = require('fs');
const os = require('os');
const path = require('path');
const scriptPath = path.join(os.tmpdir(), 'hammgrid-vr-pc-control.ps1');
fs.writeFileSync(scriptPath, PS, 'utf8');
const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '';
ps.stdout.on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) onPs(line);
  }
});
ps.on('exit', () => { if (alive) { console.log('The Windows helper stopped.'); process.exit(1); } });

function psSend(cmd) { if (ps.stdin.writable) ps.stdin.write(cmd + '\n'); }
function relay(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function onPs(line) {
  const p = line.split(' ');
  if (p[0] === 'SIZE') { screen = { w: Number(p[1]), h: Number(p[2]) }; console.log(`Screen: ${screen.w} x ${screen.h}`); }
  else if (p[0] === 'HOTKEY') {
    if (locked) { console.log('Hotkey: mouse and keyboard to the PC'); relay({ t: 'pcc', k: 'release' }); }
    else { console.log('Hotkey: mouse and keyboard back to the VR room'); psSend('FOCUS'); }
  } else if (p[0] === 'NOWIN') console.log('Could not find the VR pad page window. Is https://localhost:8443/pad.html open in a browser?');
}

function connect() {
  ws = new WebSocket(URL, { rejectUnauthorized: false }); // our own self-signed cert, on this PC only
  ws.on('open', () => console.log('Connected to the VR server. Hotkey Ctrl+Alt+P flips the mouse between VR and PC.'));
  ws.on('message', (data) => {
    let m;
    try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (!m || m.t !== 'pcc') return;
    if (m.k === 'lock') locked = !!m.v;
    else if (m.k === 'surface') surface = m.surface === 'window' ? 'window' : 'monitor';
    else if (m.k === 'take') {
      relay({ t: 'pcc', k: 'release' });
      const x = Number(m.x), y = Number(m.y);
      if (m.pos !== false && surface === 'monitor' && Number.isFinite(x) && Number.isFinite(y)) {
        const px = Math.round(Math.min(1, Math.max(0, x)) * (screen.w - 1));
        const py = Math.round(Math.min(1, Math.max(0, y)) * (screen.h - 1));
        setTimeout(() => psSend(`POS ${px} ${py}`), 250); // after the pad page lets go of the mouse
        console.log(`Headset click: cursor to ${px},${py}`);
      } else console.log('Headset click: mouse handed to the PC');
    }
  });
  ws.on('close', () => { if (alive) setTimeout(connect, 2000); });
  ws.on('error', () => {});
}
connect();

function quit() { alive = false; try { psSend('QUIT'); ps.kill(); } catch (e) { /* gone */ } process.exit(0); }
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
