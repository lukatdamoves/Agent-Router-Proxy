' Agent Router Proxy - silent launcher (no console window)
Option Explicit
Dim sh, fso, dir, cmd
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
' -STA is required so the tray icon stays visible on Windows 10/11
cmd = "powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\app.ps1"""
' 0 = hidden window, False = do not wait
sh.Run cmd, 0, False
