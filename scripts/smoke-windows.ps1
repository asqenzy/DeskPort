[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string] $Archive,
    [Parameter(Mandatory = $true)][string] $ScratchDirectory
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($PSVersionTable.PSEdition -eq 'Desktop') {
    # A child of npm or pwsh can inherit PowerShell 7 modules first.
    $nativeModules = [IO.Path]::Combine($PSHOME, 'Modules')
    $otherModules = @($env:PSModulePath -split ';' | Where-Object { $_ -and $_ -ne $nativeModules })
    $env:PSModulePath = (@($nativeModules) + $otherModules) -join ';'
}
$zip = (Resolve-Path -LiteralPath $Archive).Path
$expected = ((Get-Content -LiteralPath "$zip.sha256" -Raw) -split '\s+')[0]
$actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw 'Archive checksum mismatch.' }

[IO.Directory]::CreateDirectory($ScratchDirectory) | Out-Null
$scratch = (Resolve-Path -LiteralPath $ScratchDirectory).Path
$extracted = Join-Path $scratch ('deskport-smoke-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($extracted) | Out-Null
$appRoot = Join-Path $extracted ('DeskPort ' + [char]0x041F + [char]0x041A)
$child = $null
$blocker = $null

function Stop-SmokeChild($process, $appDirectory) {
    if (-not $process.HasExited) {
        $expectedExe = Join-Path $appDirectory 'runtime/node.exe'
        $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($process.Id)"
        foreach ($entry in $children) {
            if ($entry.ExecutablePath -eq $expectedExe) {
                $runtime = Get-Process -Id $entry.ProcessId -ErrorAction SilentlyContinue
                if ($runtime -and $runtime.MainModule.FileName -eq $expectedExe) {
                    $runtime.Kill()
                    $runtime.WaitForExit()
                    $runtime.Dispose()
                }
            }
        }
    }
    if (-not $process.WaitForExit(2500)) {
        try { $process.Kill() } catch { if (-not $process.HasExited) { throw } }
        $process.WaitForExit()
    }
    $process.Dispose()
}

try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $reader = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($name in @('dist/index.html', 'runtime/node.exe')) {
            if (-not $reader.GetEntry($name)) { throw "Missing standard ZIP path: $name" }
        }
        $previousName = $null
        foreach ($entry in $reader.Entries) {
            if ($entry.FullName.Contains('\')) { throw 'Backslash found in ZIP entry name.' }
            if ($null -ne $previousName -and [StringComparer]::Ordinal.Compare($previousName, $entry.FullName) -ge 0) {
                throw 'Unsorted or duplicate ZIP entry name.'
            }
            $previousName = $entry.FullName
        }
    } finally { $reader.Dispose() }
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $appRoot)
    foreach ($required in @('DeskPort.cmd', 'Configure DeskPort.cmd', 'runtime/LICENSE', 'dist/sw.js')) {
        if (-not (Test-Path -LiteralPath (Join-Path $appRoot $required) -PathType Leaf)) { throw "Missing $required." }
    }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $setup = $utf8.GetString([IO.File]::ReadAllBytes((Join-Path $appRoot 'docs/setup.md')))
    if (-not $setup.Contains([string][char]0x041F)) { throw 'Russian setup instructions are missing.' }

    $blocker = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 8787)
    $blocker.ExclusiveAddressUse = $true
    try { $blocker.Start() } catch {
        # If another process already owns this port, leave it untouched.
        if ($_.Exception.GetBaseException().SocketErrorCode -ne [Net.Sockets.SocketError]::AddressAlreadyInUse) { throw }
    }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.WorkingDirectory = $appRoot
    $info.FileName = $env:ComSpec
    $info.Arguments = '/d /c DeskPort.cmd --no-browser'
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.RedirectStandardInput = $true
    foreach ($name in @($info.EnvironmentVariables.Keys | Where-Object { $_ -like 'DESKPORT_*' -or $_ -eq 'NODE_OPTIONS' })) {
        $info.EnvironmentVariables.Remove($name)
    }
    $portFile = Join-Path $appRoot 'deskport-port.local.json'
    if (Test-Path -LiteralPath $portFile) { throw 'Archive unexpectedly contains a saved user port.' }
    $firstPort = $null
    foreach ($round in 1, 2) {
        $child = [Diagnostics.Process]::Start($info)
        $child.StandardInput.Close()
        $deadline = [DateTime]::UtcNow.AddSeconds(12)
        $ready = $false
        while ([DateTime]::UtcNow -lt $deadline) {
            if ($child.HasExited) { throw ('Packaged launcher exited. ' + $child.StandardError.ReadToEnd()) }
            if (Test-Path -LiteralPath $portFile) {
                $port = (Get-Content -LiteralPath $portFile -Raw | ConvertFrom-Json).port
                if ($port -le 8787) { throw 'The packaged launcher did not skip the occupied port.' }
                $base = "http://127.0.0.1:$port"
                try {
                    $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 2
                    if ($health.ok -eq $true) { $ready = $true; break }
                } catch { }
            }
            Start-Sleep -Milliseconds 150
        }
        if (-not $ready) { throw 'Packaged relay did not become ready.' }
        if ($round -eq 1) { $firstPort = $port } elseif ($port -ne $firstPort) { throw 'Saved port changed on restart.' }
        $ui = Invoke-WebRequest -UseBasicParsing -Uri "$base/" -TimeoutSec 5
        $manifest = Invoke-RestMethod -Uri "$base/manifest.webmanifest" -TimeoutSec 5
        if ($ui.StatusCode -ne 200 -or $ui.Content -notmatch 'DeskPort' -or $manifest.short_name -ne 'DeskPort') {
            throw 'Packaged UI or web app manifest is invalid.'
        }
        if (Test-Path -LiteralPath (Join-Path $appRoot 'deskport.local.json')) {
            throw 'Default launch unexpectedly produced or shipped a local settings file.'
        }
        if ($child.HasExited) { throw 'CMD did not keep the bundled server running.' }
        Stop-SmokeChild $child $appRoot
        $child = $null
    }
    Write-Output "Portable CMD started twice on port $firstPort with 8787 occupied, in a Unicode directory. HTTP 200: /api/health, /, /manifest.webmanifest. SHA-256: $actual"
} finally {
    if ($child) { Stop-SmokeChild $child $appRoot }
    if ($blocker) { $blocker.Stop() }
    $actualDir = (Resolve-Path -LiteralPath $extracted).Path
    if ([IO.Path]::GetDirectoryName($actualDir) -eq $scratch -and
        [IO.Path]::GetFileName($actualDir) -match '^deskport-smoke-[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $actualDir -Recurse -Force
    }
}
