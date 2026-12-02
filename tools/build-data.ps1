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
$davP = Join-Path $raw 'dav_parkierung_p.geojson'   # einzeln markierte Parkfelder (Punkte)
$davL = Join-Path $raw 'dav_parkierung_l.geojson'   # Laengsparkierung Blaue Zone u.a. (Linien mit Laenge)
$garageRaw = Join-Path $raw 'parkhaeuser.geojson'
$dav = 'https://www.ogd.stadt-zuerich.ch/wfs/geoportal/oeffentlich_zugaengliche_Parkplaetze_DAV'

# Quelle: Dienstabteilung Verkehr (DAV), taeglich nachgefuehrt ("stand" = heute).
# Der fruehere Datensatz "Strassenparkplaetze OGD" hat Stand 2021 und kennt z.B. die Velovorzugsrouten nicht.
if ($Download -or -not (Test-Path $davP)) {
  Write-Host 'Lade Parkfelder (DAV) ...'
  Invoke-WebRequest -UseBasicParsing "$dav`?$q&typename=oeff_strassenparkierung_dav_p" -OutFile $davP -TimeoutSec 300
  Invoke-WebRequest -UseBasicParsing "$dav`?$q&typename=oeff_strassenparkierung_dav_l" -OutFile $davL -TimeoutSec 300
}
# Tarifzonen der gebührenpflichtigen Strassenparkplätze (Hochtarif: Innenstadt, Oerlikon)
$zonesOut = Join-Path $out 'tarifzonen.geojson'
if ($Download -or -not (Test-Path $zonesOut)) {
  Write-Host 'Lade Tarifzonen ...'
  Invoke-WebRequest -UseBasicParsing "$wfs/Gebietseinteilung_Parkierungsgebuehren?$q&typename=tarifzonen" -OutFile $zonesOut -TimeoutSec 120
}
if ($Download -or -not (Test-Path $garageRaw)) {
  Write-Host 'Lade Parkhaeuser ...'
  Invoke-WebRequest -UseBasicParsing "$wfs/Oeffentlich_zugaengliche_Parkhaeuser?$q&typename=poi_parkhaus_view" -OutFile $garageRaw -TimeoutSec 120
}

$inv = [Globalization.CultureInfo]::InvariantCulture

# ---- Strassenparkplaetze -> data/parking.json
# Format: { "p": [lon, lat, kategorie, maxDauerMin, lon, lat, ...] }   (flaches Array, 4 Werte pro Platz)
# Kategorien: 0 = Blaue Zone, 1 = Weiss gratis (Parkscheibe), 2 = Weiss gebuehrenpflichtig, 3 = Behinderte, 4 = Elektro
$sb = New-Object Text.StringBuilder
$n = 0; $skipped = 0; $stand = ''
function Add-Spot([double]$lon, [double]$lat, [int]$cat, [int]$dauer) {
  if ($script:n -gt 0) { [void]$sb.Append(',') }
  [void]$sb.Append($lon.ToString('0.000000', $inv)).Append(',').Append($lat.ToString('0.000000', $inv)).Append(',').Append($cat).Append(',').Append($dauer)
  $script:n++
}

$pts = [IO.File]::ReadAllText($davP, [Text.Encoding]::UTF8) | ConvertFrom-Json
foreach ($f in $pts.features) {
  $pr = $f.properties; $art = [string]$pr.art
  if (-not $stand) { $stand = [string]$pr.stand }
  if ([string]$pr.inprojekt -eq 'True') { $skipped++; continue }   # erst geplant
  $dauer = 0; if ($pr.parkdauer) { $dauer = [int]$pr.parkdauer }
  if     ($art -eq 'Blaue Zone')  { $cat = 0; if (-not $dauer) { $dauer = 60 } }
  elseif ($art -eq 'Parkscheibe') { $cat = 1 }
  elseif ($art -eq 'Standard')    { if ([string]$pr.gebpflicht -eq '1') { $cat = 2 } else { $cat = 1 } }
  elseif ($art -eq 'Invalid')     { $cat = 3 }
  elseif ($art -eq 'Elektro')     { $cat = 4 }
  else { $skipped++; continue }   # Taxi, Gueterumschlag, Polizei, Car, Diverse
  foreach ($c in $f.geometry.coordinates) { Add-Spot ([double]$c[0]) ([double]$c[1]) $cat $dauer }
}
$fromPoints = $n

# Linien: Laengsparkierung ohne einzelne Felder -> alle ~5 m ein Platz
# (kalibriert: so ergibt sich fuer die Blaue Zone in etwa die offizielle Zahl von ~29 900 Plaetzen, Ende 2025)
$lines = [IO.File]::ReadAllText($davL, [Text.Encoding]::UTF8) | ConvertFrom-Json
$kx = 111320 * [math]::Cos(47.37 * [math]::PI / 180); $ky = 111200
foreach ($f in $lines.features) {
  $typ = [string]$f.properties.typ
  if ($typ -eq 'Blaue Zone') { $cat = 0; $dauer = 60 } elseif ($typ -eq 'Parkscheibe') { $cat = 1; $dauer = 0 } else { $skipped++; continue }
  foreach ($part in $f.geometry.coordinates) {
    $pts2 = @($part)
    $segLen = @(); $total = 0.0
    for ($i = 1; $i -lt $pts2.Count; $i++) {
      $d = [math]::Sqrt([math]::Pow(([double]$pts2[$i][0] - [double]$pts2[$i - 1][0]) * $kx, 2) + [math]::Pow(([double]$pts2[$i][1] - [double]$pts2[$i - 1][1]) * $ky, 2))
      $segLen += $d; $total += $d
    }
    if ($total -lt 3) { continue }
    $count = [math]::Max(1, [math]::Round($total / 5.0))
    for ($k = 0; $k -lt $count; $k++) {
      $target = ($k + 0.5) * $total / $count; $acc = 0.0
      for ($i = 1; $i -lt $pts2.Count; $i++) {
        if ($acc + $segLen[$i - 1] -ge $target) {
          $t = ($target - $acc) / [math]::Max(0.001, $segLen[$i - 1])
          $lon = [double]$pts2[$i - 1][0] + $t * ([double]$pts2[$i][0] - [double]$pts2[$i - 1][0])
          $lat = [double]$pts2[$i - 1][1] + $t * ([double]$pts2[$i][1] - [double]$pts2[$i - 1][1])
          Add-Spot $lon $lat $cat $dauer
          break
        }
        $acc += $segLen[$i - 1]
      }
    }
  }
}
$json = '{"source":"Stadt Zuerich, Dienstabteilung Verkehr - oeffentlich zugaengliche Parkplaetze (DAV)","stand":"' + $stand + '","p":[' + $sb.ToString() + ']}'
[IO.File]::WriteAllText((Join-Path $out 'parking.json'), $json, (New-Object Text.UTF8Encoding $false))
Write-Host "parking.json: $n Plaetze ($fromPoints Einzelfelder, $($n - $fromPoints) aus Laengsparkierung), $skipped uebersprungen, Stand $stand"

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
