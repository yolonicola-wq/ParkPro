# Pilot: Luftbilder (Kanton Zuerich, OGD) fuer ein Gebiet laden und jeden Parkplatz als kleinen Bildausschnitt speichern.
# Aufruf: powershell -ExecutionPolicy Bypass -File tools\sat\fetch-pilot.ps1 [-Lat 47.3716 -Lon 8.5330 -Radius 300]
# Ausgabe: data\raw\sat\<layer>\tile_*.jpg  und  data\raw\sat\crops\<layer>\<spotId>.png  und  data\raw\sat\spots.csv
param([double]$Lat = 47.3716, [double]$Lon = 8.5330, [double]$Radius = 300,
      [string[]]$Layers = @('ortho_s_2014', 'ortho_w_2015', 'ortho_s_18', 'ortho_s_2020', 'ortho_w_2021', 'ortho_s_2024'),
      [double]$Mpp = 0.08, [int]$TileM = 100, [double]$CropM = 5)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$out = Join-Path $root 'data\raw\sat'
$inv = [Globalization.CultureInfo]::InvariantCulture
$kx = 111320 * [math]::Cos($Lat * [math]::PI / 180); $ky = 111200

# Parkplaetze mit voller Genauigkeit aus den Rohdaten
$geo = [IO.File]::ReadAllText((Join-Path $root 'data\raw\strassenparkplaetze.geojson'), [Text.Encoding]::UTF8) | ConvertFrom-Json
$spots = foreach ($f in $geo.features) {
  $c = $f.geometry.coordinates
  $dx = ([double]$c[0] - $Lon) * $kx; $dy = ([double]$c[1] - $Lat) * $ky
  if ([math]::Sqrt($dx * $dx + $dy * $dy) -gt $Radius) { continue }
  $art = [string]$f.properties.art
  $cat = if ($art -like 'Blaue*') { 'blau' } elseif ($art -like 'Weiss*') { if ([string]$f.properties.gebuehrenpflichtig -like 'nicht*') { 'weiss' } else { 'gebuehr' } } else { 'andere' }
  [pscustomobject]@{ id = [int]$f.properties.objectid; lon = [double]$c[0]; lat = [double]$c[1]; x = $dx; y = $dy; cat = $cat }
}
Write-Host "$(@($spots).Count) Parkplaetze im Pilotgebiet"
New-Item -ItemType Directory -Force $out | Out-Null
$spots | Export-Csv (Join-Path $out 'spots.csv') -NoTypeInformation -Encoding UTF8

# Kacheln, die Parkplaetze enthalten
$tiles = @{}
foreach ($s in $spots) { $tiles["$([math]::Floor($s.x / $TileM)),$([math]::Floor($s.y / $TileM))"] = $true }
$px = [int]($TileM / $Mpp)
$cropPx = [int]($CropM / $Mpp)

foreach ($layer in $Layers) {
  $ldir = Join-Path $out $layer; $cdir = Join-Path $out "crops\$layer"
  New-Item -ItemType Directory -Force $ldir, $cdir | Out-Null
  foreach ($t in $tiles.Keys) {
    $tx, $ty = $t.Split(',') | % { [int]$_ }
    $file = Join-Path $ldir "tile_${tx}_${ty}.jpg"
    if (-not (Test-Path $file)) {
      $s = $Lat + $ty * $TileM / $ky; $n = $Lat + ($ty + 1) * $TileM / $ky
      $w = $Lon + $tx * $TileM / $kx; $e = $Lon + ($tx + 1) * $TileM / $kx
      $bbox = '{0},{1},{2},{3}' -f $s.ToString('R', $inv), $w.ToString('R', $inv), $n.ToString('R', $inv), $e.ToString('R', $inv)
      $u = "https://wms.zh.ch/OrthoZHWMS?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=$layer&STYLES=&CRS=EPSG:4326&BBOX=$bbox&WIDTH=$px&HEIGHT=$px&FORMAT=image/jpeg"
      Invoke-WebRequest -UseBasicParsing $u -OutFile $file -TimeoutSec 120
      Start-Sleep -Milliseconds 200
    }
  }
  # Ausschnitte pro Parkplatz
  $cache = @{}
  foreach ($sp in $spots) {
    $tx = [math]::Floor($sp.x / $TileM); $ty = [math]::Floor($sp.y / $TileM)
    $key = "${tx}_${ty}"
    if (-not $cache.ContainsKey($key)) { $cache[$key] = [Drawing.Bitmap]::FromFile((Join-Path $ldir "tile_$key.jpg")) }
    $bmp = $cache[$key]
    if ($bmp.Width -lt 10) { continue }
    $cx = [int](($sp.x - $tx * $TileM) / $Mpp); $cy = [int]($px - ($sp.y - $ty * $TileM) / $Mpp)
    $rect = New-Object Drawing.Rectangle ([math]::Max(0, $cx - $cropPx / 2)), ([math]::Max(0, $cy - $cropPx / 2)), $cropPx, $cropPx
    if ($rect.Right -gt $bmp.Width) { $rect.X = $bmp.Width - $cropPx }
    if ($rect.Bottom -gt $bmp.Height) { $rect.Y = $bmp.Height - $cropPx }
    $crop = $bmp.Clone($rect, $bmp.PixelFormat)
    $crop.Save((Join-Path $cdir "$($sp.id).png"), [Drawing.Imaging.ImageFormat]::Png)
    $crop.Dispose()
  }
  $cache.Values | % { $_.Dispose() }
  Write-Host "$layer : $($tiles.Count) Kacheln, Ausschnitte fertig"
}
