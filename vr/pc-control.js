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
// 4. REMOTE CONTROL (opt-in, needs the pairing code printed below): the headset can switch this helper
//    into remote mode. Then the helper itself captures the physical mouse and keyboard (global
//    Windows hooks, like Synergy/Barrier), sends them to the headset, and when the headset cursor is
//    over the PC screen window, the headset sends them back to be applied to Windows.
//    Safety: nothing is applied without the pairing code; it stops by itself 3 seconds after the
//    headset stops answering; Ctrl+Alt+K (emergency stop) or Ctrl+Alt+P always returns the PC to you;
//    Ctrl+Alt+Del and closing this window always work. Win keys, Alt+Tab, Alt+F4 are never applied.
//
// Outside remote mode it never clicks or types anything (the only key it presses is F24, to the pad
// page). It only talks to the VR server on this same PC. Stop it with Ctrl+C or by closing the window.
const { spawn } = require('child_process');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = Number(process.env.VR_PORT) || 8443;
const SCHEME = process.env.VR_PLAIN_HTTP ? 'ws' : 'wss';
const URL = `${SCHEME}://localhost:${PORT}/relay?role=control`;

const PS = `
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @"
using System;
using System.Collections.Concurrent;
using System.Windows.Forms;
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
public class RawWin : NativeWindow {
  public RawWin() { CreateParams cp = new CreateParams(); cp.ClassName = "Message"; cp.Parent = new IntPtr(-3); CreateHandle(cp); }
  protected override void WndProc(ref Message m) { if (m.Msg == 0x00FF) R.OnRaw(m.LParam); base.WndProc(ref m); }
}
public static class R {
  public static volatile int Mode = 0;
  static long beat = 0, rawTick = 0;
  static bool shift, ctrl, alt;

  static ConcurrentQueue<string> q = new ConcurrentQueue<string>();
  delegate IntPtr HookProc(int n, IntPtr w, IntPtr l);
  static HookProc mp = MouseProc, kp = KeyProc;
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc p, IntPtr mod, uint tid);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int n, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);
  [DllImport("user32.dll")] static extern bool RegisterRawInputDevices(RID[] d, uint n, uint size);
  [DllImport("user32.dll")] static extern uint GetRawInputData(IntPtr h, uint cmd, IntPtr data, ref uint size, uint hdr);
  [DllImport("user32.dll")] static extern int ToUnicode(uint vk, uint sc, byte[] ks, StringBuilder sb, int n, uint fl);
  [DllImport("user32.dll")] static extern short GetKeyState(int k);
  [DllImport("user32.dll")] static extern void mouse_event(int fl, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte sc, int fl, UIntPtr extra);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out W.POINT p);
  [StructLayout(LayoutKind.Sequential)] public struct RID { public ushort page; public ushort usage; public uint flags; public IntPtr target; }
  static long Now() { return DateTime.UtcNow.Ticks / 10000; }
  public static void Beat() { beat = Now(); }
  public static void SetMode(int m) {
    if (m == 1) { beat = Now(); shift = false; ctrl = false; alt = false; Mode = 1; }
    else { Mode = 0; ReleaseAll(); }
  }
  public static void ReleaseAll() {
    int[] ks = new int[] { 0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5 };
    foreach (int k in ks) keybd_event((byte)k, 0, 2, UIntPtr.Zero);
    mouse_event(0x4 | 0x10 | 0x40, 0, 0, 0, UIntPtr.Zero);
  }
  static bool Failsafe() {
    if (Mode == 1 && Now() - beat > 3000) { Mode = 0; ReleaseAll(); q.Enqueue("AUTOOFF"); }
    return Mode == 1;
  }
  public static void OnRaw(IntPtr h) {
    if (Mode != 1) return;
    uint size = 0;
    uint hdr = (uint)(8 + 2 * IntPtr.Size);
    GetRawInputData(h, 0x10000003, IntPtr.Zero, ref size, hdr);
    if (size == 0 || size > 1024) return;
    IntPtr buf = Marshal.AllocHGlobal((int)size);
    try {
      if (GetRawInputData(h, 0x10000003, buf, ref size, hdr) != size) return;
      if (Marshal.ReadInt32(buf, 0) != 0) return; // mouse only
      int flags = Marshal.ReadInt16(buf, (int)hdr);
      if ((flags & 1) != 0) return; // absolute devices (touch, remote desktop): not handled
      int dx = Marshal.ReadInt32(buf, (int)hdr + 12), dy = Marshal.ReadInt32(buf, (int)hdr + 16);
      if (dx != 0 || dy != 0) { rawTick = Now(); q.Enqueue("M " + dx + " " + dy); }
    } finally { Marshal.FreeHGlobal(buf); }
  }
  static IntPtr MouseProc(int n, IntPtr w, IntPtr l) {
    if (n < 0) return CallNextHookEx(IntPtr.Zero, n, w, l);
    int flags = Marshal.ReadInt32(l, 12);
    if ((flags & 1) != 0 || !Failsafe()) return CallNextHookEx(IntPtr.Zero, n, w, l);
    int msg = (int)w;
    if (msg == 0x200) { // move: swallowed. delta = where Windows wanted to go minus where the cursor really is, then re-centre
      int x = Marshal.ReadInt32(l, 0), y = Marshal.ReadInt32(l, 4);
      W.POINT cur; GetCursorPos(out cur);
      int dx = x - cur.X, dy = y - cur.Y;
      if (dx != 0 || dy != 0) q.Enqueue("M " + dx + " " + dy);
      SetCursorPos(GetSystemMetrics(0) / 2, GetSystemMetrics(1) / 2);
    }
    else if (msg == 0x201) q.Enqueue("B 0 1");
    else if (msg == 0x202) q.Enqueue("B 0 0");
    else if (msg == 0x207) q.Enqueue("B 1 1");
    else if (msg == 0x208) q.Enqueue("B 1 0");
    else if (msg == 0x204) q.Enqueue("B 2 1");
    else if (msg == 0x205) q.Enqueue("B 2 0");
    else if (msg == 0x20A) { int d = (short)((Marshal.ReadInt32(l, 8) >> 16) & 0xFFFF); q.Enqueue("W " + d); }
    return (IntPtr)1;
  }
  static IntPtr KeyProc(int n, IntPtr w, IntPtr l) {
    if (n < 0) return CallNextHookEx(IntPtr.Zero, n, w, l);
    int vk = Marshal.ReadInt32(l, 0), sc = Marshal.ReadInt32(l, 4), fl = Marshal.ReadInt32(l, 8);
    if ((fl & 0x10) != 0 || !Failsafe()) return CallNextHookEx(IntPtr.Zero, n, w, l);
    bool down = ((fl & 0x80) == 0);
    if (vk == 0x10 || vk == 0xA0 || vk == 0xA1) shift = down;
    else if (vk == 0x11 || vk == 0xA2 || vk == 0xA3) ctrl = down;
    else if (vk == 0x12 || vk == 0xA4 || vk == 0xA5) alt = down;
    if (down && ctrl && alt && (vk == 0x50 || vk == 0x4B)) { // Ctrl+Alt+P: back to the PC. Ctrl+Alt+K: emergency stop
      Mode = 0; ReleaseAll(); q.Enqueue(vk == 0x50 ? "HOTKEY" : "KILL");
      return (IntPtr)1;
    }
    int ch = 0;
    if (down) {
      byte[] ks = new byte[256];
      if (shift) ks[0x10] = 0x80;
      if ((GetKeyState(0x14) & 1) != 0) ks[0x14] = 1;
      StringBuilder sb = new StringBuilder(8);
      if (ToUnicode((uint)vk, (uint)sc, ks, sb, 8, 4) == 1 && sb[0] >= 32) ch = sb[0];
    }
    q.Enqueue("K " + vk + " " + sc + " " + (fl & 1) + " " + (down ? 1 : 0) + " " + ch);
    return (IntPtr)1;
  }
  public static void Start() {
    Thread t = new Thread(new ThreadStart(Loop));
    t.IsBackground = true;
    t.SetApartmentState(ApartmentState.STA);
    t.Start();
    Thread o = new Thread(new ThreadStart(Out));
    o.IsBackground = true;
    o.Start();
  }
  static void Out() {
    while (true) {
      string s;
      while (q.TryDequeue(out s)) Console.WriteLine(s);
      Thread.Sleep(4);
    }
  }
  static void Loop() {
    IntPtr mod = GetModuleHandle(null);
    RawWin rw = new RawWin();
    RID[] d = new RID[1];
    d[0].page = 1; d[0].usage = 2; d[0].flags = 0x100; d[0].target = rw.Handle; // RIDEV_INPUTSINK
    SetWindowsHookEx(14, mp, mod, 0);
    SetWindowsHookEx(13, kp, mod, 0);
    Application.Run();
  }
  // Applying input to Windows (only ever called for a paired, remote-mode headset)
  public static void IMV(int x, int y) { SetCursorPos(x, y); }
  public static void IBTN(int b, int d) { int f = b == 0 ? (d == 1 ? 2 : 4) : b == 2 ? (d == 1 ? 8 : 16) : (d == 1 ? 0x20 : 0x40); mouse_event(f, 0, 0, 0, UIntPtr.Zero); }
  public static void IWHL(int delta) { mouse_event(0x800, 0, 0, delta, UIntPtr.Zero); }
  public static void IKEY(int vk, int sc, int ext, int d) { keybd_event((byte)vk, (byte)sc, (ext == 1 ? 1 : 0) | (d == 1 ? 0 : 2), UIntPtr.Zero); }
}
"@
[void][W]::SetProcessDPIAware()
[W]::Start()
[R]::Start()
Write-Output ("SIZE " + [W]::GetSystemMetrics(0) + " " + [W]::GetSystemMetrics(1))
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $p = $line.Trim().Split(' ')
  switch ($p[0]) {
    'POS' { [void][W]::SetCursorPos([int]$p[1], [int]$p[2]); Write-Output 'MOVED' }
    'GETPOS' { $pt = New-Object W+POINT; [void][W]::GetCursorPos([ref]$pt); Write-Output ("POS " + $pt.X + " " + $pt.Y) }
    'FOCUS' { Write-Output ([W]::Focus('PC mouse and keyboard')) }
    'MODE' { [R]::SetMode([int]$p[1]) }
    'BEAT' { [R]::Beat() }
    'IMV' { [R]::IMV([int]$p[1], [int]$p[2]) }
    'IBTN' { [R]::IBTN([int]$p[1], [int]$p[2]) }
    'IWHL' { [R]::IWHL([int]$p[1]) }
    'IKEY' { [R]::IKEY([int]$p[1], [int]$p[2], [int]$p[3], [int]$p[4]) }
    'RELALL' { [R]::ReleaseAll() }
    'QUIT' { break }
  }
}
`;

// ---- remote control state ----
const CODE = String(crypto.randomInt(100000, 1000000));
let fails = 0;
let pairLocked = false;
let remote = false;
let remoteOffAt = 0;
const heldKeys = new Set();
const heldBtns = new Set();
const mods = { shift: false, ctrl: false, alt: false };
let moveDx = 0;
let moveDy = 0;
const KEYNAMES = { 8: 'Backspace', 9: 'Tab', 13: 'Enter', 27: 'Escape', 32: ' ', 33: 'PageUp', 34: 'PageDown', 35: 'End', 36: 'Home', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown', 45: 'Insert', 46: 'Delete' };
for (let i = 1; i <= 12; i++) KEYNAMES[111 + i] = `F${i}`;
const MODKEYS = { 16: 'shift', 160: 'shift', 161: 'shift', 17: 'ctrl', 162: 'ctrl', 163: 'ctrl', 18: 'alt', 164: 'alt', 165: 'alt' };
const NEVER = new Set([0x5B, 0x5C, 0x5D]); // Win keys and the menu key are never applied to Windows

function codeOk(c) {
  if (pairLocked || typeof c !== 'string' || c.length !== CODE.length) return false;
  const ok = crypto.timingSafeEqual(Buffer.from(c), Buffer.from(CODE));
  if (!ok && ++fails >= 5) { pairLocked = true; console.log('Too many wrong pairing codes: remote control is locked until you restart this helper.'); }
  if (ok) fails = 0;
  return ok;
}

function releaseHeld() {
  for (const k of heldKeys) psSend(`IKEY ${k} 0 0 0`);
  for (const b of heldBtns) psSend(`IBTN ${b} 0`);
  heldKeys.clear();
  heldBtns.clear();
}

function setRemote(on, why) {
  if (remote === on) return;
  remote = on;
  psSend(`MODE ${on ? 1 : 0}`);
  if (!on) { remoteOffAt = Date.now(); releaseHeld(); }
  relay({ t: 'pcc', k: 'remote', on });
  console.log(on ? 'REMOTE CONTROL ON: the headset now has your mouse and keyboard. Ctrl+Alt+K stops it.' : `Remote control off${why ? ` (${why})` : ''}: the PC has your mouse and keyboard.`);
}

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

setInterval(() => {
  if (moveDx || moveDy) { relay({ t: 'move', dx: moveDx, dy: moveDy }); moveDx = 0; moveDy = 0; }
}, 16);

function sendMods() { relay({ t: 'mods', ...mods }); }

// Physical input captured by the helper in remote mode, passed to the headset exactly like the pad page does.
function onPhysical(p) {
  if (!remote) return;
  if (p[0] === 'M') { moveDx += Number(p[1]); moveDy += Number(p[2]); }
  else if (p[0] === 'B') relay({ t: p[2] === '1' ? 'down' : 'up', b: Number(p[1]) });
  else if (p[0] === 'W') relay({ t: 'wheel', dy: -Number(p[1]) });
  else if (p[0] === 'K') {
    const vk = Number(p[1]); const sc = Number(p[2]); const ext = Number(p[3]); const down = p[4] === '1'; const ch = Number(p[5]);
    const m = MODKEYS[vk];
    if (m) {
      if (mods[m] !== down) { mods[m] = down; sendMods(); }
      relay({ t: 'mkey', vk, sc, ext, down });
      return;
    }
    const key = KEYNAMES[vk] || (ch ? String.fromCharCode(ch) : (vk >= 65 && vk <= 90 ? String.fromCharCode(vk + 32) : vk >= 48 && vk <= 57 ? String.fromCharCode(vk) : ''));
    if (!key) { relay({ t: 'mkey', vk, sc, ext, down }); return; }
    // a Ctrl or Alt combo reports the plain letter, like a browser does
    const plain = (mods.ctrl || mods.alt) && ch ? String.fromCharCode(ch).toLowerCase() : key;
    relay({ t: 'key', key: plain, down, shift: mods.shift, ctrl: mods.ctrl, alt: mods.alt, vk, sc, ext });
  }
}

function onPs(line) {
  const p = line.split(' ');
  if (p[0] === 'M' || p[0] === 'B' || p[0] === 'W' || p[0] === 'K') { onPhysical(p); return; }
  if (p[0] === 'AUTOOFF') { remote = true; setRemote(false, 'the headset stopped answering'); return; }
  if (p[0] === 'KILL') { remote = true; setRemote(false, 'emergency stop'); return; }
  if (p[0] === 'SIZE') { screen = { w: Number(p[1]), h: Number(p[2]) }; console.log(`Screen: ${screen.w} x ${screen.h}`); }
  else if (p[0] === 'HOTKEY') {
    if (remote) { setRemote(false, 'hotkey'); return; }
    if (Date.now() - remoteOffAt < 800) return; // the same key press, seen twice
    if (locked) { console.log('Hotkey: mouse and keyboard to the PC'); relay({ t: 'pcc', k: 'release' }); }
    else { console.log('Hotkey: mouse and keyboard back to the VR room'); psSend('FOCUS'); }
  } else if (p[0] === 'NOWIN') console.log('Could not find the VR pad page window. Is https://localhost:8443/pad.html open in a browser?');
}

function connect() {
  ws = new WebSocket(URL, { rejectUnauthorized: false }); // our own self-signed cert, on this PC only
  ws.on('open', () => console.log('Connected to the VR server. Hotkey Ctrl+Alt+P flips the mouse between VR and PC.'));
  ws.on('close', () => { if (remote) { remote = true; setRemote(false, 'lost the VR server'); } });
  ws.on('message', (data) => {
    let m;
    try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (!m || m.t !== 'pcc') return;
    if (m.k === 'pair') { const ok = codeOk(m.code); relay({ t: 'pcc', k: 'paired', ok, locked: pairLocked }); console.log(ok ? 'Headset paired.' : 'A pairing attempt with the wrong code was refused.'); return; }
    if (m.k === 'mode') {
      if (!codeOk(m.code)) { relay({ t: 'pcc', k: 'paired', ok: false, locked: pairLocked }); return; }
      if (m.m === 'remote') {
        if (surface !== 'monitor') { relay({ t: 'pcc', k: 'remote', on: false, err: 'Share the whole screen (not a single window) for remote control.' }); return; }
        setRemote(true);
      } else setRemote(false, 'headset');
      return;
    }
    if (m.k === 'hb') { if (remote && codeOk(m.code)) psSend('BEAT'); return; }
    if (m.k === 'in') {
      if (!remote || !codeOk(m.code)) return;
      if (m.e === 'mv') {
        const x = Number(m.x); const y = Number(m.y);
        if (Number.isFinite(x) && Number.isFinite(y)) psSend(`IMV ${Math.round(Math.min(1, Math.max(0, x)) * (screen.w - 1))} ${Math.round(Math.min(1, Math.max(0, y)) * (screen.h - 1))}`);
      } else if (m.e === 'b' && [0, 1, 2].includes(m.b)) {
        const d = m.d ? 1 : 0;
        if (d) heldBtns.add(m.b); else heldBtns.delete(m.b);
        psSend(`IBTN ${m.b} ${d}`);
      } else if (m.e === 'w' && Number.isFinite(m.d)) psSend(`IWHL ${Math.round(Math.max(-1200, Math.min(1200, m.d)))}`);
      else if (m.e === 'k' && Number.isInteger(m.vk) && m.vk > 0 && m.vk < 255) {
        const d = m.d ? 1 : 0;
        if (NEVER.has(m.vk)) return;
        if (d && mods.alt && [0x09, 0x1B, 0x73].includes(m.vk)) return; // Alt+Tab, Alt+Esc, Alt+F4
        if (d && mods.ctrl && m.vk === 0x1B) return; // Ctrl+Esc
        if (d) heldKeys.add(m.vk); else heldKeys.delete(m.vk);
        psSend(`IKEY ${m.vk} ${Number(m.sc) & 255} ${m.ext ? 1 : 0} ${d}`);
      }
      return;
    }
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
console.log('');
console.log('==================================================');
console.log(`  REMOTE CONTROL PAIRING CODE:  ${CODE}`);
console.log('  Type it into the PC screen window in the headset');
console.log('  (only needed if you want the headset to control the PC).');
console.log('  Emergency stop at any time: Ctrl+Alt+K');
console.log('==================================================');
console.log('');
connect();

function quit() { alive = false; try { psSend('QUIT'); ps.kill(); } catch (e) { /* gone */ } process.exit(0); }
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
