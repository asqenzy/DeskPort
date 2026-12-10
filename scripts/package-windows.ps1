[CmdletBinding()]
param([switch] $SkipBuild)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$release = Join-Path $project 'release'
$nodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$version = (& $nodePath -p 'process.version').Trim()
$platform = (& $nodePath -p "[process.platform,process.arch].join('-')").Trim()
if ($platform -ne 'win32-x64' -or $version -notmatch '^v\d+\.\d+\.\d+$') {
    throw 'Packaging requires an official Windows x64 release of Node.js.'
}
$package = Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json
if ($package.version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$') {
    throw 'Unsupported DeskPort version.'
}
if (-not $SkipBuild) {
    Push-Location -LiteralPath $project
    try {
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) { throw 'Web build failed.' }
    } finally { Pop-Location }
}

$archiveName = "DeskPort-$($package.version)-windows-x64.zip"
[IO.Directory]::CreateDirectory($release) | Out-Null
$staging = Join-Path $release ('.build-' + [guid]::NewGuid().ToString('N'))
$payload = Join-Path $staging 'payload'
$tempZip = Join-Path $staging $archiveName
$archive = Join-Path $release $archiveName
$shaFile = "$archive.sha256"
[IO.Directory]::CreateDirectory($payload) | Out-Null

try {
    foreach ($directory in @('runtime', 'windows', 'node_modules/ws', 'relay', 'server', 'docs', 'scripts')) {
        [IO.Directory]::CreateDirectory((Join-Path $payload $directory)) | Out-Null
    }

    # Stage only release files. Local profiles, relay configs and tokens must
    # never be included when building on a configured workstation.
    $files = @(
        'LICENSE', 'README.md', 'docs/setup.md', 'THIRD_PARTY.md',
        'relay/server.mjs', 'relay/wol.mjs', 'relay/README.md', 'relay/devices.example.json',
        'server/screen-bridge.mjs', 'scripts/check-windows.ps1',
        'windows/launcher.mjs', 'windows/settings.example.json',
        'node_modules/ws/index.js', 'node_modules/ws/wrapper.mjs',
        'node_modules/ws/package.json', 'node_modules/ws/browser.js', 'node_modules/ws/LICENSE'
    )
    foreach ($file in $files) {
        Copy-Item -LiteralPath (Join-Path $project $file) -Destination (Join-Path $payload $file)
    }
    foreach ($name in @('DeskPort.cmd', 'Configure DeskPort.cmd', 'START-HERE.txt')) {
        Copy-Item -LiteralPath (Join-Path $project "windows/$name") -Destination (Join-Path $payload $name)
    }
    foreach ($directory in @('dist', 'node_modules/ws/lib')) {
        Copy-Item -LiteralPath (Join-Path $project $directory) -Destination (Join-Path $payload $directory) -Recurse
    }
    foreach ($asset in @('dist/index.html', 'dist/sw.js', 'dist/notices/index.txt', 'dist/sources/novnc/LICENSE.txt')) {
        if (-not (Test-Path -LiteralPath (Join-Path $payload $asset) -PathType Leaf)) {
            throw "Missing built web application asset: $asset"
        }
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $manifestUrl = "https://nodejs.org/dist/$version/SHASUMS256.txt"
    $manifest = (Invoke-WebRequest -UseBasicParsing -Uri $manifestUrl -TimeoutSec 60).Content
    $match = [regex]::Match($manifest, '(?m)^([a-fA-F0-9]{64})\s+win-x64/node\.exe\s*$')
    if (-not $match.Success) { throw 'Official Node.js executable checksum not found.' }
    $runtimePath = Join-Path $payload 'runtime/node.exe'
    Copy-Item -LiteralPath $nodePath -Destination $runtimePath
    $runtimeHash = (Get-FileHash -LiteralPath $runtimePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($runtimeHash -ne $match.Groups[1].Value.ToLowerInvariant()) {
        throw 'Node.js executable differs from the official release.'
    }
    $licenseUrl = "https://raw.githubusercontent.com/nodejs/node/$version/LICENSE"
    Invoke-WebRequest -UseBasicParsing -Uri $licenseUrl -TimeoutSec 60 -OutFile (Join-Path $payload 'runtime/LICENSE')
    $runtimeInfo = "Node.js $version win-x64`r`nSHA-256 $runtimeHash`r`n$manifestUrl`r`n$licenseUrl`r`n"
    [IO.File]::WriteAllText((Join-Path $payload 'runtime/VERSION.txt'), $runtimeInfo)

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($payload, $tempZip, [IO.Compression.CompressionLevel]::Optimal, $false)
    $sha = (Get-FileHash -LiteralPath $tempZip -Algorithm SHA256).Hash.ToLowerInvariant()
    Move-Item -LiteralPath $tempZip -Destination $archive -Force
    [IO.File]::WriteAllText($shaFile, "$sha  $archiveName`n")
    Write-Output "ZIP: $archive"
    Write-Output "SHA-256: $sha"
} finally {
    $actual = (Resolve-Path -LiteralPath $staging).Path
    $parent = (Resolve-Path -LiteralPath $release).Path
    if ([IO.Path]::GetDirectoryName($actual) -eq $parent -and
        [IO.Path]::GetFileName($actual) -match '^\.build-[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
