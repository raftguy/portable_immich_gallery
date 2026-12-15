<#  Family Gallery updater.

    Updates the gallery's app files (START HERE.html, gallery\*.js / *.css, the Electron app's app.asar, helper
    scripts) on a gallery drive. It NEVER touches photos or videos (library\), the photo list (gallery\data.js),
    favorites (gallery\favorites.js), thumbnails or playback copies. Every file it changes is backed up first, so
    an update can be undone.

    Where updates come from, in this order:
      1. -Package <folder>   an unzipped update (this is what "Install update.bat" in an update zip uses)
      2. -Zip <file>         an update zip
      3. a gallery-update-*.zip found on the gallery drive, in tools\update\, in Downloads or on the Desktop
      4. online, if tools\update\update-url.txt holds a web address: only the files that changed are downloaded

    Other switches:  -Root <folder> (the gallery folder; found automatically if left out)
                     -Check (only say whether an update is available)   -Undo (put back the previous version)
                     -Force (install even if the version is not newer)   -Yes (do not ask questions)
                     -Relaunch (used by the app's "Check for updates": reopen the gallery afterwards, even if nothing changed)
                     -Ffmpeg (also install ffmpeg if it is missing or too old, without asking)   -NoFfmpeg (never offer it)
                     -Gyroflow (install or update the optional Gyroflow stabilizer in tools\gyroflow)
    Works with the PowerShell 5.1 that comes with Windows 10 and 11.
#>
param([string]$Package, [string]$Zip, [string]$Root, [switch]$Check, [switch]$Undo, [switch]$Force, [switch]$Yes, [switch]$Relaunch, [switch]$Ffmpeg, [switch]$NoFfmpeg, [switch]$Gyroflow)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$AppExe = 'Family Gallery.exe'
$KeepBackups = 3
$script:Log = $null

function Say([string]$m, [string]$c = 'Gray') { Write-Host $m -ForegroundColor $c; if ($script:Log) { try { Add-Content -LiteralPath $script:Log -Value ((Get-Date -Format 's') + '  ' + $m) } catch {} } }
function Ask([string]$q, [bool]$def = $true) {
    if ($Yes) { return $def }
    $s = if ($def) { ' [Y/n] ' } else { ' [y/N] ' }
    $a = Read-Host ($q + $s)
    if ([string]::IsNullOrWhiteSpace($a)) { return $def }
    return $a.Trim().ToLower().StartsWith('y')
}
function Hash([string]$f) { (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLower() }
function Write-Json($obj, [string]$path) {
    $d = Split-Path -Parent $path; if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    [IO.File]::WriteAllText($path, ($obj | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding $false))
}
function JP([string]$b) { foreach ($a in $args) { foreach ($s in ([string]$a -split '[\\/]')) { if ($s) { $b = Join-Path $b $s } } }; return $b }
function Read-Json([string]$path) { [IO.File]::ReadAllText($path) | ConvertFrom-Json }
function Ver([string]$v) { try { return [version]$v } catch { return [version]'0.0' } }

# ---------- safety: the only places an update may write ----------
function Test-SafeTarget([string]$t, [bool]$createOnly = $false) {
    if ([string]::IsNullOrWhiteSpace($t)) { return $false }
    $t = $t.Replace('\', '/')
    if ($t -match '(^|/)\.\.(/|$)' -or $t -match ':' -or $t.StartsWith('/')) { return $false }
    if ($t -match '^(library|gallery/playback|gallery/thumbs?|gallery/preview|gallery/people)(/|$)') { return $false }
    if ($t -match '^gallery/site-config\.js$') { return $createOnly }   # the gallery's name: may be created once, never replaced
    if ($t -match '^gallery/(data|favorites|people)\.js$') { return $false }
    $ok = @(
        '^START HERE\.html$',
        '^[^/]+\.(bat|cmd|ps1|txt)$',                 # helper scripts and notes at the top of the drive
        '^gallery/[^/]+\.(js|css)$',                  # viewer code next to data.js (data.js / favorites.js refused above)
        '^tools/(update|server)/[^/]+$',              # this updater, the node server script
        '^\{app\}/resources/app\.asar$'               # the Electron app's code (about 10 KB)
    )
    foreach ($p in $ok) { if ($t -match $p) { return $true } }
    return $false
}

# ---------- finding things ----------
function Test-GalleryRoot([string]$d) {
    if (-not $d) { return $false }
    try { return (Test-Path -LiteralPath (Join-Path $d 'START HERE.html')) -and (Test-Path -LiteralPath (Join-Path $d 'gallery')) } catch { return $false }
}
function Find-Near([string]$d) {               # this folder, or a gallery folder right inside it (e.g. "Gallery Files")
    if (Test-GalleryRoot $d) { return @((Resolve-Path -LiteralPath $d).Path) }
    $hits = @()
    try { foreach ($c in @(Get-ChildItem -LiteralPath $d -Directory -ErrorAction SilentlyContinue)) {
            if ($c.Name -notmatch '^(library|gallery|tools|Windows|Program Files.*|ProgramData|Users|\$.*|System Volume Information)$' -and (Test-GalleryRoot $c.FullName)) { $hits += $c.FullName } } } catch {}
    return $hits
}
function Find-Roots {                         # only near this updater: no drive scanning
    $found = New-Object System.Collections.ArrayList
    $starts = @($PSScriptRoot); try { $starts += (Get-Location).Path } catch {}
    foreach ($s in $starts) {
        $d = $s
        for ($i = 0; $i -lt 4 -and $d; $i++) {
            $h = @(Find-Near $d)
            if ($h.Count -gt 0) { foreach ($x in $h) { if (-not $found.Contains($x)) { [void]$found.Add($x) } }; return $found }
            $d = Split-Path -Parent $d
        }
    }
    return $found
}
$MemoryFile = $null
if ($env:LOCALAPPDATA) { $MemoryFile = Join-Path $env:LOCALAPPDATA 'Family Gallery\last-gallery-folder.txt' }
function Remember-Root([string]$r) {
    if (-not $MemoryFile) { return }
    try { New-Item -ItemType Directory -Path (Split-Path -Parent $MemoryFile) -Force | Out-Null; Set-Content -LiteralPath $MemoryFile -Value $r -Encoding UTF8 } catch {}
}
function Remembered-Root {
    if ($MemoryFile -and (Test-Path -LiteralPath $MemoryFile)) { $r = (Get-Content -LiteralPath $MemoryFile | Select-Object -First 1); if ($r -and (Test-GalleryRoot $r.Trim())) { return $r.Trim() } }
    return $null
}
function Choose-Folder {                      # a folder picker where Windows has one, otherwise type or paste the path
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        $f = New-Object System.Windows.Forms.FolderBrowserDialog
        $f.Description = 'Choose the gallery folder (the one with START HERE.html in it, or the folder that holds "Gallery Files")'
        $f.ShowNewFolderButton = $false
        $top = New-Object System.Windows.Forms.Form; $top.TopMost = $true
        if ($f.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) { return $f.SelectedPath }
        return ''
    } catch {}
    $a = Read-Host 'Paste the gallery folder''s path (the one with START HERE.html), or Q to quit'
    if ($a -match '^\s*q\s*$') { return $null }
    return $a.Trim().Trim('"')
}
function Pick-Root {
    if ($Root) { $h = @(Find-Near $Root); if ($h.Count -eq 1) { return $h[0] }; throw "No gallery in '$Root' (it needs START HERE.html and a gallery folder)." }
    $r = @(Find-Roots)
    if ($r.Count -eq 0) { $m = Remembered-Root; if ($m) { $r = @($m) } }
    if ($r.Count -eq 1) {
        if ($Yes -or (Ask ('Update the gallery in ' + $r[0] + '?'))) { return $r[0] }
    } elseif ($r.Count -gt 1) {
        Say 'More than one gallery was found:' 'Yellow'
        for ($i = 0; $i -lt $r.Count; $i++) { Say ('  ' + ($i + 1) + ')  ' + $r[$i]) 'White' }
        if ($Yes) { throw 'More than one gallery found; use -Root.' }
        $n = Read-Host 'Type the number of the one to update (or press Enter to choose another folder)'
        $k = 0; if ([int]::TryParse($n, [ref]$k) -and $k -ge 1 -and $k -le $r.Count) { return $r[$k - 1] }
    }
    if ($Yes) { throw 'No gallery folder found next to the updater; use -Root.' }
    while ($true) {
        Say 'Choose the gallery folder in the window that opens.' 'White'
        $c = Choose-Folder
        if ($null -eq $c -or $c -eq '') { Say 'Nothing was changed.'; exit 1 }
        $h = @(Find-Near $c)
        if ($h.Count -ge 1) { return $h[0] }
        Say ('"' + $c + '" has no START HERE.html (and no gallery folder inside it). Try again.') 'Yellow'
    }
}
function Find-AppDir([string]$root) {
    foreach ($c in @('tools\gallery-app', 'gallery-app', 'tools\Family Gallery', 'Family Gallery', 'app')) {
        $d = JP $root $c; if (Test-Path -LiteralPath (Join-Path $d $AppExe)) { return $d } }
    foreach ($top in @(Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch '^(library|gallery)$' })) {
        if (Test-Path -LiteralPath (Join-Path $top.FullName $AppExe)) { return $top.FullName }
        foreach ($sub in @(Get-ChildItem -LiteralPath $top.FullName -Directory -ErrorAction SilentlyContinue)) {
            if (Test-Path -LiteralPath (Join-Path $sub.FullName $AppExe)) { return $sub.FullName } }
    }
    return $null
}
function Resolve-Target([string]$root, [string]$appDir, [string]$t) {
    $parts = $t.Replace('\', '/').Split('/')
    if ($parts[0] -eq '{app}') { if (-not $appDir) { return $null }; $p = $appDir; $parts = $parts[1..($parts.Count - 1)] } else { $p = $root }
    foreach ($x in $parts) { $p = Join-Path $p $x }
    return $p
}
function Get-Installed([string]$root) {
    $f = JP $root 'tools\update\installed.json'
    if (Test-Path -LiteralPath $f) { try { return Read-Json $f } catch {} }
    return [pscustomobject]@{ version = '1.0.0'; date = ''; note = 'original version (no updater yet)' }
}

# ---------- the app must be closed while app.asar is replaced ----------
function Close-App([string]$appDir) {
    $ps = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq 'Family Gallery' })
    for ($i = 0; $i -lt 30 -and $ps.Count -gt 0 -and $Relaunch; $i++) {        # the app is closing itself: give it a moment
        Start-Sleep -Milliseconds 500; $ps = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq 'Family Gallery' }) }
    if ($ps.Count -eq 0) { return }
    Say 'The Family Gallery window is open. It needs to close for the update.' 'Yellow'
    if (-not (Ask 'Close it now?')) { throw 'Please close Family Gallery and run the update again.' }
    foreach ($p in $ps) { try { [void]$p.CloseMainWindow() } catch {} }
    Start-Sleep -Seconds 4
    foreach ($p in @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq 'Family Gallery' })) { try { $p.Kill() } catch {} }
    Start-Sleep -Seconds 1
}

# ---------- getting an update ----------
function Find-PackageDir([string]$dir) {
    $m = Get-ChildItem -LiteralPath $dir -Recurse -Filter 'update.json' -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $m) { throw "No update.json inside '$dir'." }
    return $m.DirectoryName
}
function Open-Zip([string]$zip) {
    $t = Join-Path ([IO.Path]::GetTempPath()) ('gallery-update-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    Expand-Archive -LiteralPath $zip -DestinationPath $t -Force
    return Find-PackageDir $t
}
function Find-Zips([string]$root) {
    $places = @($root, (JP $root 'tools\update'))
    if ($env:USERPROFILE) { $places += (Join-Path $env:USERPROFILE 'Downloads'); $places += (Join-Path $env:USERPROFILE 'Desktop') }
    $z = foreach ($p in $places) { if (Test-Path -LiteralPath $p) { Get-ChildItem -LiteralPath $p -Filter 'gallery-update-*.zip' -File -ErrorAction SilentlyContinue } }
    return @($z | Sort-Object { Ver ($_.BaseName -replace '^gallery-update-', '') } -Descending)
}
function Get-Url([string]$url, [string]$dest, [int]$tries = 5) {
    $d = Split-Path -Parent $dest; if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    for ($i = 1; $i -le $tries; $i++) {
        try {
            if (Get-Command Start-BitsTransfer -ErrorAction SilentlyContinue) {   # BITS resumes on a flaky connection
                try { Start-BitsTransfer -Source $url -Destination $dest -ErrorAction Stop; return } catch {}
            }
            Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing -TimeoutSec 120; return
        } catch { if ($i -ge $tries) { throw "Download failed: $url ($($_.Exception.Message))" }; Say "  connection problem, trying again ($i of 4)..." 'Yellow'; Start-Sleep -Seconds (3 * $i) }
    }
}
function Get-OnlineBase([string]$root) {
    $f = JP $root 'tools\update\update-url.txt'
    if (-not (Test-Path -LiteralPath $f)) { return $null }
    $u = (Get-Content -LiteralPath $f | Where-Object { $_ -match '^\s*https?://' } | Select-Object -First 1)
    if (-not $u) { return $null }
    $u = $u.Trim(); if (-not $u.EndsWith('/')) { $u += '/' }; return $u
}
# Downloads update.json, then only the files whose contents differ from what is on the drive.
function Get-OnlinePackage([string]$base, [string]$root, [string]$appDir, [int]$tries = 5) {
    $t = Join-Path ([IO.Path]::GetTempPath()) ('gallery-update-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    Get-Url ($base + 'update.json?' + [DateTime]::UtcNow.Ticks) (Join-Path $t 'update.json') $tries
    $m = Read-Json (Join-Path $t 'update.json')
    if ($m.zip) {                                    # the release has one small update zip: get it and use that
        if ((Ver $m.version) -le (Ver (Get-Installed $root).version) -and -not $Force) { return @{ dir = $t; manifest = $m; base = $null; upToDate = $true } }
        Say ('Downloading version ' + $m.version + '...') 'Cyan'
        $z = Join-Path $t ([string]$m.zip)
        Get-Url ($base + [string]$m.zip) $z
        if ($m.zipSha256 -and (Hash $z) -ne ([string]$m.zipSha256).ToLower()) { throw 'The downloaded update is damaged. Nothing was changed. Try again later.' }
        $d = Open-Zip $z
        return @{ dir = $d; manifest = (Read-Json (Join-Path $d 'update.json')); base = $null }
    }
    return @{ dir = $t; manifest = $m; base = $base }
}
function Fetch-Needed($pkg, [object[]]$need) {
    if (-not $pkg.base) { return }
    $prefix = 'files/'; if ($null -ne $pkg.manifest.fileUrlPrefix) { $prefix = [string]$pkg.manifest.fileUrlPrefix }
    $total = 0; foreach ($n in $need) { $total += [int64]$n.size }
    Say ('Downloading ' + $need.Count + ' file(s), ' + [math]::Round($total / 1KB) + ' KB...') 'Cyan'
    foreach ($n in $need) {
        $dest = Join-Path (Join-Path $pkg.dir 'files') $n.sha256
        if ((Test-Path -LiteralPath $dest) -and (Hash $dest) -eq $n.sha256) { continue }
        Get-Url ($pkg.base + $prefix + $n.sha256) $dest
    }
}

# ---------- installing ----------
function Plan([object]$m, [string]$root, [string]$appDir) {
    $need = @(); $skipped = @()
    foreach ($f in $m.files) {
        if (-not (Test-SafeTarget $f.target ([bool]$f.onlyIfMissing))) { Say ("  refused (not an app file): " + $f.target) 'Red'; continue }
        $dest = Resolve-Target $root $appDir $f.target
        if (-not $dest) { $skipped += $f.target; continue }
        if ($f.onlyIfMissing -and (Test-Path -LiteralPath $dest)) { continue }
        if ($f.onlyIfPresent) {                     # true: only if this file is there; "path": only if that file is there
            $cond = $dest; if ($f.onlyIfPresent -is [string]) { $cond = Resolve-Target $root $appDir ([string]$f.onlyIfPresent) }
            if (-not $cond -or -not (Test-Path -LiteralPath $cond)) { continue } }   # e.g. tools\server\server.js on drives that use it
        if ((Test-Path -LiteralPath $dest) -and (Hash $dest) -eq $f.sha256.ToLower()) { continue }
        $need += [pscustomobject]@{ target = $f.target; sha256 = $f.sha256.ToLower(); size = $f.size; dest = $dest; existed = (Test-Path -LiteralPath $dest) }
    }
    if ($skipped.Count) { Say ('  The gallery app (' + $AppExe + ') is not on this drive, so these were skipped: ' + ($skipped -join ', ')) 'Yellow' }
    return , $need
}
function Install([object]$m, [string]$pkgDir, [object[]]$need, [string]$root, [string]$appDir, [string]$fromVersion) {
    foreach ($n in $need) {                                         # check everything before changing anything
        $src = Join-Path (Join-Path $pkgDir 'files') $n.sha256
        if (-not (Test-Path -LiteralPath $src)) { throw "The update is missing a file for $($n.target)." }
        if ((Hash $src) -ne $n.sha256) { throw "A file in the update is damaged ($($n.target)). Nothing was changed. Download the update again." }
    }
    $free = (Get-Item -LiteralPath $root).PSDrive.Free
    $total = 0; foreach ($n in $need) { $total += 2 * [int64]$n.size }
    if ($free -and $free -lt $total + 1MB) { throw 'The drive is full. Nothing was changed.' }
    if (@($need | Where-Object { $_.target -like '{app}*' }).Count -gt 0) { Close-App $appDir }

    $bdir = JP $root 'tools\update\backup' ($fromVersion + '_' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Path $bdir -Force | Out-Null
    $inst = JP $root 'tools\update\installed.json'
    if (Test-Path -LiteralPath $inst) { Copy-Item -LiteralPath $inst -Destination (Join-Path $bdir 'installed.json') -Force }
    $restore = @{ fromVersion = $fromVersion; toVersion = $m.version; files = @() }
    $done = @()
    try {
        foreach ($n in $need) {
            $src = Join-Path (Join-Path $pkgDir 'files') $n.sha256
            $dd = Split-Path -Parent $n.dest; if (-not (Test-Path -LiteralPath $dd)) { New-Item -ItemType Directory -Path $dd -Force | Out-Null }
            if ($n.existed) { $b = Resolve-Target (Join-Path $bdir 'files') (JP $bdir 'files\{app}') $n.target
                              New-Item -ItemType Directory -Path (Split-Path -Parent $b) -Force | Out-Null; Copy-Item -LiteralPath $n.dest -Destination $b -Force }
            $restore.files += @{ target = $n.target; existed = $n.existed }
            Write-Json $restore (Join-Path $bdir 'restore.json')
            $tmp = $n.dest + '.new'
            Copy-Item -LiteralPath $src -Destination $tmp -Force
            if ((Hash $tmp) -ne $n.sha256) { Remove-Item -LiteralPath $tmp -Force; throw "Writing $($n.target) to the drive failed (the copy does not match)." }
            Move-Item -LiteralPath $tmp -Destination $n.dest -Force
            $done += $n
            Say ('  updated  ' + $n.target) 'Green'
        }
    } catch {
        Say ('Problem: ' + $_.Exception.Message) 'Red'
        Say 'Putting back the files that were already changed...' 'Yellow'
        Restore-Backup $bdir $root $appDir | Out-Null
        throw 'The update did not finish. Your gallery is as it was before.'
    }
    Write-Json @{ version = $m.version; date = (Get-Date -Format 's'); from = $fromVersion } $inst
    $old = @(Get-ChildItem -LiteralPath (JP $root 'tools\update\backup') -Directory | Sort-Object LastWriteTime -Descending | Select-Object -Skip $KeepBackups)
    foreach ($o in $old) { Remove-Item -LiteralPath $o.FullName -Recurse -Force -ErrorAction SilentlyContinue }
}
function Restore-Backup([string]$bdir, [string]$root, [string]$appDir) {
    $r = Read-Json (Join-Path $bdir 'restore.json')
    foreach ($f in $r.files) {
        if (-not (Test-SafeTarget $f.target $true)) { continue }
        if ($f.target -match '^(tools/update/|Update Gallery\.bat$)') { continue }   # keep the updater itself, so it can update again
        $dest = Resolve-Target $root $appDir $f.target; if (-not $dest) { continue }
        if ($f.existed) { $b = Resolve-Target (Join-Path $bdir 'files') (JP $bdir 'files\{app}') $f.target
                          if (Test-Path -LiteralPath $b) { Copy-Item -LiteralPath $b -Destination $dest -Force; Say ('  restored ' + $f.target) 'Green' } }
        elseif (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Force; Say ('  removed  ' + $f.target) 'Green' }
    }
    $inst = JP $root 'tools\update\installed.json'
    if (Test-Path -LiteralPath (Join-Path $bdir 'installed.json')) { Copy-Item -LiteralPath (Join-Path $bdir 'installed.json') -Destination $inst -Force }
    elseif (Test-Path -LiteralPath $inst) { Remove-Item -LiteralPath $inst -Force }
    return $r
}

# ---------- optional component: ffmpeg (tools\ffmpeg\bin) ----------
function Get-Components([string]$root) {
    foreach ($f in @((JP $root 'tools\update\components.json'), (Join-Path $PSScriptRoot 'components.json'))) {
        if (Test-Path -LiteralPath $f) { try { return Read-Json $f } catch {} } }
    return $null
}
function Get-FfmpegStatus([string]$root, $c) {
    $bin = JP $root 'tools\ffmpeg\bin'
    $ff = Join-Path $bin 'ffmpeg.exe'; $fp = Join-Path $bin 'ffprobe.exe'
    if (-not (Test-Path -LiteralPath $ff)) { return @{ ok = $false; installed = $null; reason = 'ffmpeg is not in tools\ffmpeg\bin' } }
    if (-not (Test-Path -LiteralPath $fp)) { return @{ ok = $false; installed = $null; reason = 'ffprobe.exe is missing from tools\ffmpeg\bin' } }
    $line = ''
    try { $line = [string](& $ff -hide_banner -version 2>$null | Select-Object -First 1) } catch {}
    if (-not $line) { try { $line = [string](& $ff -version 2>$null | Select-Object -First 1) } catch {} }
    $v = ''; if ($line -match 'version\s+(\S+)') { $v = $Matches[1] }
    if ($v -match '^n?(\d+(\.\d+)+)') {
        $ok = (Ver $Matches[1]) -ge (Ver ([string]$c.minVersion))
        return @{ ok = $ok; installed = $v; reason = $(if ($ok) { '' } else { 'ffmpeg ' + $Matches[1] + ' is older than ' + $c.minVersion }) }
    }
    if ($v -match '^(\d{4}-\d{2}-\d{2})-git') {
        $ok = $Matches[1] -ge [string]$c.minGitDate
        return @{ ok = $ok; installed = $v; reason = $(if ($ok) { '' } else { 'this ffmpeg build (' + $Matches[1] + ') is older than ' + $c.minVersion }) }
    }
    return @{ ok = $true; installed = $v; reason = '' }        # unknown style (e.g. N-12345 nightly): don't nag
}
function Install-Ffmpeg([string]$root, $c) {
    $mb = [math]::Round([int64]$c.size / 1MB)
    Say ('Downloading ffmpeg ' + $c.version + ' (' + $mb + ' MB, ' + $c.source + ')...') 'Cyan'
    $t = Join-Path ([IO.Path]::GetTempPath()) ('gallery-ffmpeg-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    $z = Join-Path $t 'ffmpeg.zip'
    Get-Url ([string]$c.url) $z
    if ((Hash $z) -ne ([string]$c.sha256).ToLower()) { Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction SilentlyContinue; throw 'The ffmpeg download does not match its checksum. Nothing was changed.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($z)
    try {
        $pairs = @()
        foreach ($p in $c.files.PSObject.Properties) {
            $e = $zip.GetEntry($p.Name); if (-not $e) { throw ('The ffmpeg download is missing ' + $p.Name + '. Nothing was changed.') }
            if ($p.Value -notmatch '^tools/ffmpeg/[^/]+(/[^/]+)?$') { throw 'Refusing an ffmpeg file outside tools\ffmpeg.' }
            $dest = JP $root $p.Value
            New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
            [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $dest + '.new', $true)
            $pairs += $dest
        }
        foreach ($d in $pairs) { Move-Item -LiteralPath ($d + '.new') -Destination $d -Force }
    } finally { $zip.Dispose(); Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction SilentlyContinue }
    Say ('  installed ffmpeg ' + $c.version + ' in tools\ffmpeg\bin') 'Green'
}
function Install-Folder([string]$root, $c, [string]$name) {    # a whole program folder (e.g. tools\gyroflow), swapped in at the end
    if ([string]$c.extractTo -notmatch '^tools/[A-Za-z0-9_-]+$') { throw ('Refusing to install ' + $name + ' outside tools\.') }
    $mb = [math]::Round([int64]$c.size / 1MB)
    Say ('Downloading ' + $name + ' ' + $c.version + ' (' + $mb + ' MB, ' + $c.source + ')...') 'Cyan'
    $t = Join-Path ([IO.Path]::GetTempPath()) ('gallery-' + $name + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    $z = Join-Path $t 'download.zip'
    Get-Url ([string]$c.url) $z
    if ((Hash $z) -ne ([string]$c.sha256).ToLower()) { Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction SilentlyContinue; throw ('The ' + $name + ' download does not match its checksum. Nothing was changed.') }
    $dest = JP $root ([string]$c.extractTo); $new = $dest + '.new'; $old = $dest + '.old'
    if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($z)
    try {
        foreach ($e in $zip.Entries) {
            $n = $e.FullName.Replace('\', '/')
            if ($n -match '(^|/)\.\.(/|$)' -or $n.StartsWith('/') -or $n -match ':') { throw ('Unsafe path in the ' + $name + ' download: ' + $n) }
            if ($n.EndsWith('/')) { continue }
            $out = JP $new $n
            New-Item -ItemType Directory -Path (Split-Path -Parent $out) -Force | Out-Null
            [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $out, $true)
        }
    } finally { $zip.Dispose(); Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction SilentlyContinue }
    Set-Content -LiteralPath (Join-Path $new 'installed-version.txt') -Value ([string]$c.version)
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $dest) { Move-Item -LiteralPath $dest -Destination $old }
    Move-Item -LiteralPath $new -Destination $dest
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
    Say ('  installed ' + $name + ' ' + $c.version + ' in ' + ([string]$c.extractTo).Replace('/', '\')) 'Green'
}
function Invoke-GyroflowStep([string]$root) {
    if (-not $Gyroflow -or -not $root) { return 0 }
    $comp = Get-Components $root; if (-not $comp -or -not $comp.gyroflow) { Say 'This update has no Gyroflow download.' 'Yellow'; return 0 }
    $c = $comp.gyroflow
    $vf = JP $root ([string]$c.extractTo) 'installed-version.txt'
    if ((Test-Path -LiteralPath $vf) -and ((Get-Content -LiteralPath $vf | Select-Object -First 1) -eq [string]$c.version)) { Say ('Gyroflow ' + $c.version + ' is already installed.') 'Green'; return 0 }
    try { Install-Folder $root $c 'Gyroflow'; return 0 } catch { Say ('Gyroflow was not installed: ' + $_.Exception.Message) 'Red'; return 2 }
}
function Invoke-FfmpegStep([string]$root) {
    if ($NoFfmpeg -or -not $root) { return 0 }
    $comp = Get-Components $root; if (-not $comp -or -not $comp.ffmpeg) { return 0 }
    $c = $comp.ffmpeg; $st = Get-FfmpegStatus $root $c
    if ($st.ok) { return 0 }
    Say ''
    Say ('ffmpeg: ' + $st.reason + '. It is needed for HEIC/RAW photos and some videos.') 'Yellow'
    if ($Check) { return 0 }
    $go = [bool]$Ffmpeg
    if (-not $go -and -not $Yes) { $go = Ask ('Download ffmpeg ' + $c.version + ' (' + [math]::Round([int64]$c.size / 1MB) + ' MB) into tools\ffmpeg now?') }
    if (-not $go) { Say 'Skipped. You can get it later with Check for updates.' 'DarkGray'; return 0 }
    try { Close-App (Find-AppDir $root); Install-Ffmpeg $root $c; return 0 } catch { Say ('ffmpeg was not installed: ' + $_.Exception.Message) 'Red'; return 2 }
}

function Open-Gallery([string]$root) {
    if (-not $root) { return }
    $ad = Find-AppDir $root
    if ($ad) { Start-Process -FilePath (Join-Path $ad $AppExe) -WorkingDirectory $ad; return }
    $start = Join-Path $root 'Start Gallery.bat'
    if (Test-Path -LiteralPath $start) { Start-Process -FilePath $start -WorkingDirectory $root }
}

# ================= main =================
function Invoke-Main {
try {
    Say ''
    Say '  Family Gallery updater' 'Cyan'
    Say '  (photos, videos and favorites are never changed)' 'DarkGray'
    Say ''
    $root = Pick-Root
    $script:GalleryRoot = $root
    Remember-Root $root
    New-Item -ItemType Directory -Path (JP $root 'tools\update') -Force | Out-Null
    $script:Log = JP $root 'tools\update\update-log.txt'
    $appDir = Find-AppDir $root
    $cur = Get-Installed $root
    Say ('Gallery: ' + $root + '    installed version: ' + $cur.version) 'White'

    if ($Undo) {
        $b = @(Get-ChildItem -LiteralPath (JP $root 'tools\update\backup') -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'restore.json') } | Sort-Object LastWriteTime -Descending)
        if ($b.Count -eq 0) { Say 'There is no earlier version to go back to.' 'Yellow'; return 0 }
        $r = Read-Json (Join-Path $b[0].FullName 'restore.json')
        if (-not (Ask ('Go back from version ' + $r.toVersion + ' to ' + $r.fromVersion + '?'))) { return 0 }
        if (@($r.files | Where-Object { $_.target -like '{app}*' }).Count) { Close-App $appDir }
        Restore-Backup $b[0].FullName $root $appDir | Out-Null
        Remove-Item -LiteralPath $b[0].FullName -Recurse -Force
        Say ('Done. The gallery is back to version ' + $r.fromVersion + '.') 'Green'; return 0
    }

    # where is the update?
    $pkg = $null
    if ($Package) { $d = Find-PackageDir $Package; $pkg = @{ dir = $d; manifest = (Read-Json (Join-Path $d 'update.json')) } }
    elseif ($Zip) { $d = Open-Zip $Zip; $pkg = @{ dir = $d; manifest = (Read-Json (Join-Path $d 'update.json')) } }
    else {
        # the newest of: an update zip on the drive / in Downloads, and the online release
        $zipBest = $null
        foreach ($z in (Find-Zips $root)) { if ((Ver ($z.BaseName -replace '^gallery-update-', '')) -gt (Ver $cur.version) -or $Force) { $zipBest = $z; break } }
        $online = $null
        $base = Get-OnlineBase $root
        if ($base) {
            Say 'Checking online for a new version...' 'White'
            try { $online = Get-OnlinePackage $base $root $appDir $(if ($zipBest) { 1 } else { 5 }) }
            catch { if (-not $zipBest) { Say ('Could not reach the update site: ' + $_.Exception.Message) 'Yellow'; Say 'No changes were made. Try again later, or ask for an update file.' 'Yellow'; return 1 }
                    Say 'Could not reach the update site; using the update file instead.' 'DarkGray' }
        }
        $zipVer = $null; if ($zipBest) { $zipVer = Ver ($zipBest.BaseName -replace '^gallery-update-', '') }
        if ($online -and -not $online.upToDate -and (-not $zipBest -or (Ver $online.manifest.version) -ge $zipVer)) { $pkg = $online }
        elseif ($zipBest -and (-not $online -or $online.upToDate -or $zipVer -gt (Ver $online.manifest.version))) {
            Say ('Found update file: ' + $zipBest.FullName) 'White'; $d = Open-Zip $zipBest.FullName; $pkg = @{ dir = $d; manifest = (Read-Json (Join-Path $d 'update.json')) } }
        elseif ($online) { $pkg = $online }
    }
    if (-not $pkg) { Say 'No update was found. If someone sent you an update file (gallery-update-....zip), put it in Downloads or on the gallery drive and run this again.' 'Yellow'; return 0 }

    $m = $pkg.manifest
    if ($pkg.upToDate) { Say ('Already up to date (version ' + $cur.version + ').') 'Green'; return 0 }
    if ($m.format -gt 1) { throw 'This update needs a newer updater. Ask for the full update zip.' }
    if ((Ver $m.version) -lt (Ver $cur.version) -and -not $Force) { Say ('The gallery already has version ' + $cur.version + ', which is newer than this update (' + $m.version + '). Nothing to do.') 'Green'; return 0 }
    $need = Plan $m $root $appDir
    if ($need.Count -eq 0) {
        Say ('Already up to date (version ' + $m.version + ').') 'Green'
        if (-not $Check -and (Ver $m.version) -ne (Ver $cur.version)) { Write-Json @{ version = $m.version; date = (Get-Date -Format 's'); from = $cur.version } (JP $root 'tools\update\installed.json') }
        return 0
    }
    Say ''
    Say ('Version ' + $m.version + ' is available.') 'Cyan'
    foreach ($l in @($m.notes)) { if ($l) { Say ('  - ' + $l) 'White' } }
    Say ('Files to update: ' + (($need | ForEach-Object { $_.target }) -join ', ')) 'DarkGray'
    if ($Check) { return 0 }
    if (-not (Ask 'Install it now?')) { Say 'Nothing was changed.'; return 0 }
    Fetch-Needed $pkg $need
    Install $m $pkg.dir $need $root $appDir $cur.version
    Say ''
    Say ('Done! The gallery is now version ' + $m.version + '. (To undo: run "Update Gallery.bat" with -Undo, or double-click "Undo last update.bat" in tools\update.)') 'Green'
    $start = Join-Path $root 'Start Gallery.bat'
    if (-not $Yes -and -not $Relaunch -and (Test-Path -LiteralPath $start) -and (Ask 'Open the gallery now?')) { Start-Process -FilePath $start -WorkingDirectory $root }
    return 0
} catch {
    Say ''
    Say ('Sorry, the update stopped: ' + $_.Exception.Message) 'Red'
    return 2
}
}

$script:GalleryRoot = $null
$out = @(Invoke-Main)
$code = 0; if ($out.Count -gt 0 -and $out[-1] -is [int]) { $code = $out[-1] }
if ($code -eq 0 -and -not $Undo) { $fc = @(Invoke-FfmpegStep $script:GalleryRoot); if ($fc.Count -gt 0 -and $fc[-1] -is [int]) { $code = $fc[-1] } }
if ($code -eq 0 -and -not $Undo) { $gc = @(Invoke-GyroflowStep $script:GalleryRoot); if ($gc.Count -gt 0 -and $gc[-1] -is [int]) { $code = $gc[-1] } }
if ($Relaunch) {
    if ($code -ne 0) { Read-Host 'Press Enter to reopen the gallery' | Out-Null } else { Say 'Reopening the gallery...' 'Cyan'; Start-Sleep -Seconds 2 }
    try { Open-Gallery $script:GalleryRoot } catch { Say ('Could not reopen the gallery: ' + $_.Exception.Message) 'Yellow' }
}
exit $code
