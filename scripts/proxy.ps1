param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('enable', 'disable')]
    [string]$Action,
    [int]$Port = 10809,
    [string]$Override = '<local>'
)

$ErrorActionPreference = 'Stop'

$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
$backupDir = Join-Path $env:LOCALAPPDATA 'APFK'
$backupFile = Join-Path $backupDir 'proxy-backup.json'

$signature = @'
using System;
using System.Runtime.InteropServices;

public static class ApfkWinet {
    [DllImport("wininet.dll", SetLastError = true)]
    public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);
}
'@

try {
    Add-Type -TypeDefinition $signature -ErrorAction SilentlyContinue | Out-Null
} catch {
    # Type already loaded in this session
}

function Refresh-SystemProxy {
    # 39 = INTERNET_OPTION_SETTINGS_CHANGED, 37 = INTERNET_OPTION_REFRESH
    [ApfkWinet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
    [ApfkWinet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null
}

function Get-RegValue([string]$Name, $Default) {
    try {
        $item = Get-ItemProperty -Path $key -Name $Name -ErrorAction Stop
        return $item.$Name
    } catch {
        return $Default
    }
}

if ($Action -eq 'enable') {
    New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

    if (-not (Test-Path $backupFile)) {
        $backup = [ordered]@{
            proxyEnable   = [int](Get-RegValue 'ProxyEnable' 0)
            proxyServer   = [string](Get-RegValue 'ProxyServer' '')
            proxyOverride = [string](Get-RegValue 'ProxyOverride' '')
            autoConfigURL = [string](Get-RegValue 'AutoConfigURL' '')
            savedAt       = (Get-Date).ToString('o')
        }
        $backup | ConvertTo-Json | Set-Content -Path $backupFile -Encoding UTF8
    }

    Set-ItemProperty -Path $key -Name 'ProxyEnable' -Value 1 -Type DWord
    Set-ItemProperty -Path $key -Name 'ProxyServer' -Value ("127.0.0.1:{0}" -f $Port) -Type String
    Set-ItemProperty -Path $key -Name 'ProxyOverride' -Value $Override -Type String
    # Disable PAC so the manual proxy is actually used
    Remove-ItemProperty -Path $key -Name 'AutoConfigURL' -ErrorAction SilentlyContinue

    Refresh-SystemProxy
    Write-Output "proxy enabled 127.0.0.1:$Port"
    exit 0
}

if ($Action -eq 'disable') {
    if (Test-Path $backupFile) {
        try {
            $backup = Get-Content -Path $backupFile -Raw | ConvertFrom-Json
            Set-ItemProperty -Path $key -Name 'ProxyEnable' -Value ([int]$backup.proxyEnable) -Type DWord
            if ([string]::IsNullOrEmpty([string]$backup.proxyServer)) {
                Remove-ItemProperty -Path $key -Name 'ProxyServer' -ErrorAction SilentlyContinue
            } else {
                Set-ItemProperty -Path $key -Name 'ProxyServer' -Value ([string]$backup.proxyServer) -Type String
            }
            if ([string]::IsNullOrEmpty([string]$backup.proxyOverride)) {
                Remove-ItemProperty -Path $key -Name 'ProxyOverride' -ErrorAction SilentlyContinue
            } else {
                Set-ItemProperty -Path $key -Name 'ProxyOverride' -Value ([string]$backup.proxyOverride) -Type String
            }
            if ([string]::IsNullOrEmpty([string]$backup.autoConfigURL)) {
                Remove-ItemProperty -Path $key -Name 'AutoConfigURL' -ErrorAction SilentlyContinue
            } else {
                Set-ItemProperty -Path $key -Name 'AutoConfigURL' -Value ([string]$backup.autoConfigURL) -Type String
            }
        } finally {
            Remove-Item -Path $backupFile -Force -ErrorAction SilentlyContinue
        }
    } else {
        Set-ItemProperty -Path $key -Name 'ProxyEnable' -Value 0 -Type DWord
    }

    Refresh-SystemProxy
    Write-Output 'proxy disabled'
    exit 0
}
