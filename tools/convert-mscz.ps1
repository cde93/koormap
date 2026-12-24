<#
.SYNOPSIS
  Zet MuseScore-bestanden (.mscz) om naar MusicXML met MuseScore 4.
.EXAMPLE
  .\tools\convert-mscz.ps1 -Source "$HOME\Documents\MuseScore4\Scores" -Destination .\musicxml -Recurse
#>
param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [switch]$Recurse,
    [switch]$Compressed,
    [string]$MuseScore = 'C:\Program Files\MuseScore 4\bin\MuseScore4.exe'
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $MuseScore -PathType Leaf)) {
    throw "MuseScore niet gevonden: $MuseScore (gebruik -MuseScore <pad>)"
}
if (-not (Test-Path -LiteralPath $Source -PathType Container)) {
    throw "Bronmap niet gevonden: $Source"
}
$srcRoot = (Resolve-Path -LiteralPath $Source).ProviderPath.TrimEnd('\')
if (-not (Test-Path -LiteralPath $Destination)) {
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
}
$dstRoot = (Resolve-Path -LiteralPath $Destination).ProviderPath.TrimEnd('\')

$outExt = '.musicxml'
if ($Compressed) { $outExt = '.mxl' }

$files = @(Get-ChildItem -LiteralPath $srcRoot -File -Recurse:$Recurse |
    Where-Object { $_.Extension -ieq '.mscz' })

$ok = 0; $skipped = 0; $failed = 0
$failedNames = New-Object System.Collections.Generic.List[string]

foreach ($f in $files) {
    # .mscz~ en .autosave vallen al af op extensie; extra veiligheid op de naam.
    if ($f.Name -match '\.(mscz~|autosave)$') { $skipped++; continue }

    $rel = $f.FullName.Substring($srcRoot.Length).TrimStart('\')
    $outPath = Join-Path $dstRoot ([System.IO.Path]::ChangeExtension($rel, $outExt))
    $outDir = Split-Path -Parent $outPath
    if (-not (Test-Path -LiteralPath $outDir)) {
        New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    }

    if ((Test-Path -LiteralPath $outPath -PathType Leaf) -and
        ((Get-Item -LiteralPath $outPath).LastWriteTime -ge $f.LastWriteTime)) {
        Write-Host "Overgeslagen (actueel): $rel"
        $skipped++
        continue
    }

    Write-Host "Omzetten: $rel"
    # Eigen aanhalingstekens, zodat spaties, komma's, haakjes en accenten blijven werken.
    $arguments = '-o "{0}" "{1}"' -f $outPath, $f.FullName
    try {
        $p = Start-Process -FilePath $MuseScore -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden
        if ($p.ExitCode -eq 0 -and (Test-Path -LiteralPath $outPath -PathType Leaf)) {
            $ok++
        }
        else {
            Write-Warning "Mislukt (exitcode $($p.ExitCode)): $rel"
            $failed++; $failedNames.Add($rel)
        }
    }
    catch {
        Write-Warning "Mislukt: $rel - $($_.Exception.Message)"
        $failed++; $failedNames.Add($rel)
    }
}

Write-Host ''
Write-Host "Klaar: $ok gelukt, $skipped overgeslagen, $failed mislukt."
if ($failed -gt 0) {
    $failedNames | ForEach-Object { Write-Host "  mislukt: $_" }
    exit 1
}