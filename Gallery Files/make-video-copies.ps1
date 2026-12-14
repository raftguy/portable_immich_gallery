<#  make-video-copies.ps1 - makes browser-playable MP4 copies of videos the gallery can't play directly,
    and cleans up camcorder tapes (Digital8 / MiniDV / other interlaced video) while doing it.

    Copies go to  gallery\playback\<same folders as library>\<name>.mp4 , which is where START HERE.html
    already looks for them. The originals in library\ are never changed.

    For tape video (DV or anything interlaced) the filter chain is:
      bwdif   deinterlace to 59.94 (NTSC) / 50 (PAL) full frames per second: removes the comb lines on movement
              and keeps the smooth motion of the original tape
      crop    trims the 8 px black side bars and the noisy "head switching" lines at the bottom of tape video
      hqdn3d  light noise reduction
      scale   to square pixels at the right 4:3 / 16:9 shape, upscaled to 720 lines with a sharp (lanczos) scaler
      unsharp gentle sharpening
    Everything else is just converted to H.264 MP4 as is.

    Usage (normally through "Make better video copies.bat"):
      -Height 720     output height for tape video (540, 720 or 1080; 720 is a good balance of size and sharpness)
      -Crf 20         quality (lower = better and bigger; 18-23 is sensible)
      -Plain          convert tapes without the clean-up (deinterlace only)
      -Force          redo copies that already exist
      -Only "*.avi"   limit to some files
#>
param([int]$Height = 720, [int]$Crf = 20, [switch]$Plain, [switch]$Force, [string]$Only = '*', [string]$Root = $PSScriptRoot)
$ErrorActionPreference = 'Stop'

$lib = Join-Path $Root 'library'
$out = Join-Path $Root 'gallery\playback'
if (-not (Test-Path $lib)) { Write-Host "No 'library' folder next to this script ($Root)."; exit 1 }

function Find-Tool($n) {
  $p = Join-Path $Root "tools\ffmpeg\bin\$n.exe"
  if (Test-Path $p) { return $p }
  $c = Get-Command $n -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  Write-Host "Can't find $n. Put ffmpeg in tools\ffmpeg\bin (from https://www.gyan.dev/ffmpeg/builds/)."; exit 1
}
$ffmpeg = Find-Tool 'ffmpeg'; $ffprobe = Find-Tool 'ffprobe'

# formats browsers can't play (same list the gallery uses)
$exts = '.avi','.dv','.mkv','.wmv','.mpg','.mpeg','.mts','.m2ts','.ts','.3gp','.flv','.vob','.divx','.asf'
$files = Get-ChildItem -Path $lib -Recurse -File -Filter $Only | Where-Object { $exts -contains $_.Extension.ToLower() }
if (-not $files) { Write-Host 'No videos that need converting were found.'; exit 0 }

$i = 0; $made = 0; $skipped = 0; $failed = @()
foreach ($f in $files) {
  $i++
  $rel = $f.FullName.Substring($lib.Length).TrimStart('\')
  $dest = Join-Path $out ([IO.Path]::ChangeExtension($rel, '.mp4'))
  if (-not $Force -and (Test-Path $dest) -and ((Get-Item $dest).LastWriteTime -ge $f.LastWriteTime) -and ((Get-Item $dest).Length -gt 0)) { $skipped++; continue }
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null

  $info = @{}
  & $ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,field_order,height -of default=nw=1 $f.FullName 2>$null |
    ForEach-Object { $k, $v = $_ -split '=', 2; $info[$k] = $v }
  $tape = ($info['codec_name'] -eq 'dvvideo') -or (@('tt','bb','tb','bt') -contains $info['field_order'])

  if ($tape -and -not $Plain) {
    $vf = "bwdif=mode=send_field:parity=auto:deint=all,crop=iw-16:ih-8:8:0,hqdn3d=2:1.5:4:3," +
          "scale=trunc($Height*dar/2)*2:${Height}:flags=lanczos,setsar=1,unsharp=5:5:0.5:3:3:0,format=yuv420p"
    $kind = 'tape, cleaned up'
  } elseif ($tape) {
    $vf = "bwdif=mode=send_field:parity=auto:deint=all,scale=trunc(ih*dar/2)*2:ih,setsar=1,format=yuv420p"; $kind = 'tape'
  } else {
    $vf = "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p"; $kind = 'convert'
  }
  Write-Host ("[{0}/{1}] {2}  ({3})" -f $i, $files.Count, $rel, $kind)
  $tmp = $dest + '.part.mp4'
  & $ffmpeg -nostdin -hide_banner -loglevel error -stats -y -i $f.FullName -map 0:v:0 -map '0:a:0?' -vf $vf `
      -c:v libx264 -preset medium -crf $Crf -c:a aac -b:a 192k -ac 2 -movflags +faststart $tmp
  if ($LASTEXITCODE -eq 0 -and (Test-Path $tmp)) { Move-Item -Force $tmp $dest; $made++ }
  else { $failed += $rel; if (Test-Path $tmp) { Remove-Item -Force $tmp } }
}
Write-Host ''
Write-Host "Done. Made $made, already had $skipped, failed $($failed.Count)."
$failed | ForEach-Object { Write-Host "  failed: $_" }
