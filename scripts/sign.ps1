param(
    [string]$ExePath = (Join-Path $PSScriptRoot '..\dist\APFK-win32-x64\APFK.exe'),
    [Parameter(Mandatory = $true)]
    [string]$Thumbprint,
    [string]$Store = 'CurrentUser',
    [string]$TimestampUrl = 'http://timestamp.digicert.com'
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path $ExePath)) {
    throw "File not found: $ExePath. Run 'npm run pack' first."
}

$exe = (Resolve-Path $ExePath).Path
$signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue
if ($signtool) {
    $signtoolPath = $signtool.Source
} else {
    $kits = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -match 'x64' } |
        Sort-Object FullName -Descending |
        Select-Object -First 1
    if (-not $kits) {
        throw 'signtool.exe not found. Install Windows SDK or add signtool to PATH.'
    }
    $signtoolPath = $kits.FullName
}

Write-Host "Signing $exe"
& $signtoolPath sign /sha1 $Thumbprint /s $Store /fd SHA256 /tr $TimestampUrl /td SHA256 $exe
if ($LASTEXITCODE -ne 0) {
    throw "signtool sign failed with code $LASTEXITCODE"
}

& $signtoolPath verify /pa /v $exe
if ($LASTEXITCODE -ne 0) {
    throw "signtool verify failed with code $LASTEXITCODE"
}

Write-Host "Signed successfully: $exe"
