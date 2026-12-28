# Installs the app built by `pnpm package:win` for the signed-in user, or updates it:
#   %LOCALAPPDATA%\Programs\iPhone AI, with shortcuts on the desktop and in the Start menu.
# Your data stays in %LOCALAPPDATA%\iPhone AI and is not touched. No admin rights needed.
#   powershell -ExecutionPolicy Bypass -File scripts\install-win.ps1
param([string]$From = (Join-Path $PSScriptRoot '..\release\iPhone AI'))
$ErrorActionPreference = 'Stop'

$from = (Resolve-Path -LiteralPath $From).Path
if (-not (Test-Path -LiteralPath (Join-Path $from 'iPhone AI.exe'))) { throw "No app in $from. Run pnpm package:win first." }
$programs = Join-Path $env:LOCALAPPDATA 'Programs'
$app = Join-Path $programs 'iPhone AI'
$new = "$app.new"
$old = "$app.old"

$running = Get-Process -Name 'iPhone AI' -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$app\*" }
if ($running) { throw 'iPhone AI is open. Close its window first.' }

# Copied next to the old version first, so that a failed copy leaves that one working.
foreach ($folder in $new, $old) { if (Test-Path -LiteralPath $folder) { Remove-Item -LiteralPath $folder -Recurse -Force } }
New-Item -ItemType Directory -Force -Path $programs | Out-Null
Copy-Item -LiteralPath $from -Destination $new -Recurse
if (Test-Path -LiteralPath $app) { Rename-Item -LiteralPath $app -NewName 'iPhone AI.old' }
Rename-Item -LiteralPath $new -NewName 'iPhone AI'
if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }

$shell = New-Object -ComObject WScript.Shell
foreach ($place in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
  $link = $shell.CreateShortcut((Join-Path $place 'iPhone AI.lnk'))
  $link.TargetPath = Join-Path $app 'iPhone AI.exe'
  $link.WorkingDirectory = $app
  $link.Description = 'Watch and control your iPhone'
  $link.Save()
}
"iPhone AI $((Get-Content -LiteralPath (Join-Path $app 'version.txt') -Raw).Trim()) is installed."
