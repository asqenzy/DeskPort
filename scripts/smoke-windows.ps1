[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string] $Archive,
    [Parameter(Mandatory = $true)][string] $ScratchDirectory
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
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
try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $appRoot)
    foreach ($required in @('DeskPort.cmd', 'Configure DeskPort.cmd', 'runtime/LICENSE', 'dist/sw.js')) {
        if (-not (Test-Path -LiteralPath (Join-Path $appRoot $required) -PathType Leaf)) { throw "Missing $required." }
    }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $setup = $utf8.GetString([IO.File]::ReadAllBytes((Join-Path $appRoot 'docs/setup.md')))
    if (-not $setup.Contains([string][char]0x041F)) { throw 'Russian setup instructions are missing.' }

    $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    try { $probe.Start(); $port = $probe.LocalEndpoint.Port } finally { $probe.Stop() }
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
    $info.EnvironmentVariables['DESKPORT_PORT'] = [string] $port
    $child = [Diagnostics.Process]::Start($info)
    $child.StandardInput.Close()
    $base = "http://127.0.0.1:$port"
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    $ready = $false
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($child.HasExited) { throw ('Packaged launcher exited. ' + $child.StandardError.ReadToEnd()) }
        try {
            $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 2
            if ($health.ok -eq $true) { $ready = $true; break }
        } catch { Start-Sleep -Milliseconds 150 }
    }
    if (-not $ready) { throw 'Packaged relay did not become ready.' }
    $ui = Invoke-WebRequest -UseBasicParsing -Uri "$base/" -TimeoutSec 5
    $manifest = Invoke-RestMethod -Uri "$base/manifest.webmanifest" -TimeoutSec 5
    if ($ui.StatusCode -ne 200 -or $ui.Content -notmatch 'DeskPort' -or $manifest.short_name -ne 'DeskPort') {
        throw 'Packaged UI or web app manifest is invalid.'
    }
    if (Test-Path -LiteralPath (Join-Path $appRoot 'deskport.local.json')) {
        throw 'Default launch unexpectedly produced or shipped a local settings file.'
    }
    if ($child.HasExited) { throw 'CMD did not keep the bundled server running.' }
    Write-Output "Portable CMD smoke passed in a Unicode directory. HTTP 200: /api/health, /, /manifest.webmanifest. SHA-256: $actual"
} finally {
    if ($child) {
        if (-not $child.HasExited) {
            # CMD owns exactly the runtime started by this test. Validate both
            # the parent PID and executable path before stopping the child.
            $expectedExe = Join-Path $appRoot 'runtime/node.exe'
            $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($child.Id)"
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
        # CMD normally exits as soon as its Node process stops. Wait for that
        # transition before considering a forced stop.
        if (-not $child.WaitForExit(2500)) {
            try { $child.Kill() } catch { if (-not $child.HasExited) { throw } }
            $child.WaitForExit()
        }
        $child.Dispose()
    }
    $actualDir = (Resolve-Path -LiteralPath $extracted).Path
    if ([IO.Path]::GetDirectoryName($actualDir) -eq $scratch -and
        [IO.Path]::GetFileName($actualDir) -match '^deskport-smoke-[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $actualDir -Recurse -Force
    }
}
