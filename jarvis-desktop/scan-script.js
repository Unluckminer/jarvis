// PowerShell-Skript für den Netz-Scan (nur lesend, läuft lokal, einmalig pro Klick).
// Liefert: oberstes sichtbares Fenster (ohne Jarvis selbst), Tailscale-Status, lauschende Ports.
exports.SCAN_PS = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class JW {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
  public static string[] Top(uint self) {
    var res = new List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || IsIconic(h)) return true;
      int cloaked; DwmGetWindowAttribute(h, 14, out cloaked, 4);
      if (cloaked != 0) return true;
      var sb = new StringBuilder(256); GetWindowText(h, sb, 256);
      var title = sb.ToString();
      if (title.Length == 0 || title == "Program Manager") return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == self) return true;
      res.Add(pid + "|" + title);
      return res.Count < 1;
    }, IntPtr.Zero);
    return res.ToArray();
  }
}
"@
$win = $null
$top = [JW]::Top([uint32]__SELF__)
if ($top.Length -gt 0) {
  $i = $top[0].IndexOf('|')
  $wpid = [int]$top[0].Substring(0, $i)
  $win = @{ app = (Get-Process -Id $wpid).ProcessName; title = $top[0].Substring($i + 1) }
}
$ts = $null
$svc = Get-Service -Name 'Tailscale'
if ($svc) { $ts = [string]$svc.Status }
$ports = @(Get-NetTCPConnection -State Listen | Select-Object -ExpandProperty LocalPort | Sort-Object -Unique)
@{ win = $win; tailscale = $ts; ports = $ports } | ConvertTo-Json -Compress -Depth 4
`;

// Installierte Programme (nur Name/Hersteller aus der Registry) + Hardware-Namen. Liest keine Dateien.
exports.APPS_PS = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$paths = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*','HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
$apps = @(Get-ItemProperty $paths | Where-Object { $_.DisplayName -and -not $_.SystemComponent -and -not $_.ParentKeyName } |
  Sort-Object DisplayName -Unique | Select-Object -First 400 @{n='name';e={[string]$_.DisplayName}}, @{n='publisher';e={[string]$_.Publisher}})
$gpu = @(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name)
@{ apps = $apps; hw = @{ gpu = $gpu } } | ConvertTo-Json -Compress -Depth 4
`;
