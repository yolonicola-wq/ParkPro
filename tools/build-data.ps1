# Baut die kompakten Datendateien fuer die App aus den offenen Daten der Stadt Zuerich.
# Aufruf (im Projektordner):  powershell -ExecutionPolicy Bypass -File tools\build-data.ps1
# Optional -Download, um die Rohdaten neu vom WFS der Stadt zu laden.
param([switch]$Download)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$raw  = Join-Path $root 'data\raw'
$out  = Join-Path $root 'data'
New-Item -ItemType Directory -Force $raw | Out-Null

$wfs = 'https://www.ogd.stadt-zuerich.ch/wfs/geoportal'
$q   = 'service=WFS&version=1.1.0&request=GetFeature&outputFormat=application/vnd.geo%2Bjson&srsName=EPSG:4326'
$streetRaw = Join-Path $raw 'strassenparkplaetze.geojson'
$garageRaw = Join-Path $raw 'parkhaeuser.geojson'

if ($Download -or -not (Test-Path $streetRaw)) {
  Write-Host 'Lade Strassenparkplaetze ...'
  Invoke-WebRequest -UseBasicParsing "$wfs/Oeffentlich_zugaengliche_Strassenparkplaetze_OGD?$q&typename=view_pp_ogd" -OutFile $streetRaw -TimeoutSec 300
}
if ($Download -or -not (Test-Path $garageRaw)) {
  Write-Host 'Lade Parkhaeuser ...'
  Invoke-WebRequest -UseBasicParsing "$wfs/Oeffentlich_zugaengliche_Parkhaeuser?$q&typename=poi_parkhaus_view" -OutFile $garageRaw -TimeoutSec 120
}

$inv = [Globalization.CultureInfo]::InvariantCulture

# ---- Strassenparkplaetze -> data/parking.json
# Format: { "p": [lon, lat, kategorie, maxDauerMin, lon, lat, ...] }   (flaches Array, 4 Werte pro Platz)
# Kategorien: 0 = Blaue Zone, 1 = Weiss gratis, 2 = Weiss gebuehrenpflichtig, 3 = Behinderte, 4 = Elektro
$geo = [IO.File]::ReadAllText($streetRaw, [Text.Encoding]::UTF8) | ConvertFrom-Json
$sb = New-Object Text.StringBuilder
[void]$sb.Append('{"source":"Stadt Zuerich OGD - Oeffentlich zugaengliche Strassenparkplaetze","p":[')
$n = 0; $skipped = 0
foreach ($f in $geo.features) {
  $pr = $f.properties; $art = [string]$pr.art
  $fee = -not ([string]$pr.gebuehrenpflichtig -like 'nicht*')
  if     ($art -like 'Blaue Zone*')      { $cat = 0 }
  elseif ($art -like 'Weiss markiert*')  { if ($fee) { $cat = 2 } else { $cat = 1 } }
  elseif ($art -like '*Behinderten*')    { $cat = 3 }
  elseif ($art -like '*Elektro*')        { $cat = 4 }
  else { $skipped++; continue }          # Taxi, Reisecars, Gueterumschlag
  $c = $f.geometry.coordinates
  $dauer = 0; if ($pr.parkdauer) { $dauer = [int]$pr.parkdauer }
  if ($n -gt 0) { [void]$sb.Append(',') }
  [void]$sb.Append(([double]$c[0]).ToString('0.00000', $inv)).Append(',').Append(([double]$c[1]).ToString('0.00000', $inv)).Append(',').Append($cat).Append(',').Append($dauer)
  $n++
}
[void]$sb.Append(']}')
[IO.File]::WriteAllText((Join-Path $out 'parking.json'), $sb.ToString(), (New-Object Text.UTF8Encoding $false))
Write-Host "parking.json: $n Plaetze ($skipped uebersprungen)"

# ---- Parkhaeuser -> data/garages.json
$gj = [IO.File]::ReadAllText($garageRaw, [Text.Encoding]::UTF8) | ConvertFrom-Json
$garages = foreach ($f in $gj.features) {
  $pr = $f.properties
  $plsId = $null
  if ($pr.link_pls -and ($pr.link_pls -match 'pid=([^&]+)')) { $plsId = $Matches[1] }
  [ordered]@{
    name    = [string]$pr.name
    adresse = [string]$pr.adresse
    lon     = [math]::Round([double]$f.geometry.coordinates[0], 6)
    lat     = [math]::Round([double]$f.geometry.coordinates[1], 6)
    plaetze = [int]$pr.anzahl_oeffentliche_pp
    elektro = [int]$pr.davon_elektro_pp
    behinderte = [int]$pr.davon_behinderten_pp
    staedtisch = [bool]$pr.staedtisch
    pls     = $plsId
    link    = $pr.link_pls
  }
}
$json = ConvertTo-Json -InputObject @($garages) -Depth 4 -Compress
[IO.File]::WriteAllText((Join-Path $out 'garages.json'), $json, (New-Object Text.UTF8Encoding $false))
Write-Host "garages.json: $(@($garages).Count) Parkhaeuser"
