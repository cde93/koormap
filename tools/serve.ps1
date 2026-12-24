<#
.SYNOPSIS
  Statische server voor de Koormap-webapp (app/src/main/assets/web).
.EXAMPLE
  .\tools\serve.ps1 -Port 8765
#>
param(
    [int]$Port = 8765
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$webRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir '..\app\src\main\assets\web'))
if (-not (Test-Path -LiteralPath $webRoot -PathType Container)) {
    throw "Map niet gevonden: $webRoot"
}
$rootPrefix = $webRoot.TrimEnd('\') + '\'

$mime = @{
    '.html'     = 'text/html; charset=utf-8'
    '.htm'      = 'text/html; charset=utf-8'
    '.js'       = 'text/javascript; charset=utf-8'
    '.mjs'      = 'text/javascript; charset=utf-8'
    '.css'      = 'text/css; charset=utf-8'
    '.json'     = 'application/json; charset=utf-8'
    '.svg'      = 'image/svg+xml'
    '.wasm'     = 'application/wasm'
    '.xml'      = 'application/xml; charset=utf-8'
    '.musicxml' = 'application/xml; charset=utf-8'
    '.mxl'      = 'application/octet-stream'
    '.png'      = 'image/png'
    '.jpg'      = 'image/jpeg'
    '.ico'      = 'image/x-icon'
    '.txt'      = 'text/plain; charset=utf-8'
}

function Send-Text($response, [int]$code, [string]$text) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
    $response.StatusCode = $code
    $response.ContentType = 'text/plain; charset=utf-8'
    $response.ContentLength64 = $bytes.Length
    $response.OutputStream.Write($bytes, 0, $bytes.Length)
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
Write-Host "Koormap-server: http://localhost:$Port/  (map: $webRoot)"
Write-Host "Stoppen met Ctrl+C."

try {
    while ($listener.IsListening) {
        # Asynchroon wachten, zodat Ctrl+C gewoon werkt.
        $task = $listener.GetContextAsync()
        while (-not $task.AsyncWaitHandle.WaitOne(250)) { }
        $context = $task.GetAwaiter().GetResult()
        $request = $context.Request
        $response = $context.Response
        $status = 500
        try {
            $response.Headers.Add('Cache-Control', 'no-store')
            if ($request.HttpMethod -ne 'GET' -and $request.HttpMethod -ne 'HEAD') {
                $status = 405
                Send-Text $response 405 'Methode niet toegestaan'
            }
            else {
                $rel = [System.Uri]::UnescapeDataString($request.Url.AbsolutePath)
                if ($rel.Contains([string][char]0)) { $rel = '/__ongeldig__' }
                $rel = $rel.TrimStart('/')
                if ($rel -eq '') { $rel = 'index.html' }
                $rel = $rel.Replace('/', '\')
                $full = $null
                try { $full = [System.IO.Path]::GetFullPath((Join-Path $webRoot $rel)) } catch { $full = $null }

                if ($null -eq $full -or -not $full.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $status = 404
                    Send-Text $response 404 'Niet gevonden'
                }
                else {
                    if (Test-Path -LiteralPath $full -PathType Container) { $full = Join-Path $full 'index.html' }
                    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
                        $status = 404
                        Send-Text $response 404 'Niet gevonden'
                    }
                    else {
                        $ext = [System.IO.Path]::GetExtension($full).ToLowerInvariant()
                        $type = 'application/octet-stream'
                        if ($mime.ContainsKey($ext)) { $type = $mime[$ext] }
                        $bytes = [System.IO.File]::ReadAllBytes($full)
                        $status = 200
                        $response.StatusCode = 200
                        $response.ContentType = $type
                        $response.ContentLength64 = $bytes.Length
                        if ($request.HttpMethod -ne 'HEAD') {
                            $response.OutputStream.Write($bytes, 0, $bytes.Length)
                        }
                    }
                }
            }
        }
        catch {
            Write-Host "Fout: $($_.Exception.Message)"
            try { Send-Text $response 500 'Interne fout' } catch { }
        }
        finally {
            try { $response.OutputStream.Close() } catch { }
            try { $response.Close() } catch { }
            Write-Host ("{0} {1} {2} -> {3}" -f (Get-Date -Format 'HH:mm:ss'), $request.HttpMethod, $request.Url.PathAndQuery, $status)
        }
    }
}
finally {
    $listener.Stop()
    $listener.Close()
}