$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$source = Join-Path $PSScriptRoot 'addon'
$output = Join-Path $PSScriptRoot 'dist'
$archive = Join-Path $output 'zotero-ai-sidebar.xpi'

# The manifest is the single source of version truth: the package version must be
# a release version and must have a matching changelog heading before we build.
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $source 'manifest.json') | ConvertFrom-Json
if ($manifest.version -notmatch '^\d+\.\d+\.\d+$') {
    throw "manifest.json 的 version 无效：$($manifest.version)"
}
$changelog = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'CHANGELOG.md')
$heading = '(?m)^## ' + [regex]::Escape($manifest.version) + '(?:\s|$)'
if ($changelog -notmatch $heading) {
    throw "CHANGELOG.md 缺少 $($manifest.version) 的条目。"
}
$tests = Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'tests') -Filter '*.test.js' |
    Sort-Object Name | ForEach-Object { $_.FullName }
& node --test @tests
if ($LASTEXITCODE -ne 0) {
    throw "测试失败（退出码 $LASTEXITCODE）。"
}

New-Item -Type Directory -Path $output -Force | Out-Null
$temporary = Join-Path $output ([guid]::NewGuid().ToString() + '.zip')
$normalized = Join-Path $output ([guid]::NewGuid().ToString() + '.fixed.zip')
try {
    [IO.Compression.ZipFile]::CreateFromDirectory($source, $temporary)
    # CreateFromDirectory on Windows writes "vendor\file" entries that Firefox
    # cannot resolve via jar:...!/vendor/file. Copy the archive with names
    # rewritten to the forward-slash form required by ZIP and the jar protocol.
    $inputZip = [IO.Compression.ZipFile]::OpenRead($temporary)
    try {
        $stream = [IO.File]::Open($normalized, [IO.FileMode]::Create)
        try {
            $outputZip = New-Object System.IO.Compression.ZipArchive($stream, [IO.Compression.ZipArchiveMode]::Create)
            try {
                foreach ($entry in $inputZip.Entries) {
                    if ($entry.FullName.EndsWith('/')) { continue }
                    $newEntry = $outputZip.CreateEntry(
                        $entry.FullName.Replace('\', '/'), [IO.Compression.CompressionLevel]::Optimal
                    )
                    $inStream = $entry.Open()
                    try {
                        $outStream = $newEntry.Open()
                        try { $inStream.CopyTo($outStream) }
                        finally { $outStream.Dispose() }
                    }
                    finally { $inStream.Dispose() }
                }
            }
            finally {
                $outputZip.Dispose()
                $outputZip = $null
            }
        }
        finally {
            $stream.Dispose()
            $stream = $null
        }
    }
    finally {
        $inputZip.Dispose()
        $inputZip = $null
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
    Move-Item -LiteralPath $normalized -Destination $archive -Force
}
finally {
    if (Test-Path -LiteralPath $temporary) {
        Remove-Item -LiteralPath $temporary
    }
    if (Test-Path -LiteralPath $normalized) {
        Remove-Item -LiteralPath $normalized
    }
}
Write-Output $archive
