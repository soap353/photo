param(
  [string]$Target = ".\luma.exe"
)
$ErrorActionPreference = "Stop"

# Safely updates ONLY the Luma binary on Windows.
# Never touches luma-data/, luma.db, or your photo/video folders.

$Url = "https://github.com/soap353/photo/releases/download/latest/luma-windows-amd64.exe"
$Tmp = "$Target.new"

Write-Host "Downloading latest Luma for Windows..."
Invoke-WebRequest -Uri $Url -OutFile $Tmp
if (Test-Path $Target) {
  Move-Item -Force $Target "$Target.old"
}
Move-Item -Force $Tmp $Target
Write-Host "Updated $Target successfully. Your library data was untouched. Restart Luma to apply."
