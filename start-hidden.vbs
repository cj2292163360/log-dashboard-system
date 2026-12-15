' log-dashboard-system: hidden launcher + auto restart
' Locates itself and the node binary, so the project folder can move.
Dim sh, fso, dir, nodeExe
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FileExists(dir & "\supervise.mjs") Then
  ' fallback: when copied into the Startup folder instead of a shortcut
  dir = "D:\JavaProjects\log-dashboard-system"
End If
sh.CurrentDirectory = dir
nodeExe = "node.exe"
Do
  sh.Run """" & nodeExe & """ """ & dir & "\supervise.mjs""", 0, True
  WScript.Sleep 3000
Loop
