# Statistische Quartiere der Stadt Zuerich mit Einwohnern und Beschaeftigten -> data\quartiere.json
# Daraus schaetzt die App den Parkdruck pro Quartier (Nachfrage / Anzahl Parkplaetze).
# Quellen: Stadt Zuerich OGD – Statistische Quartiere (WFS), Bevoelkerung nach Quartier (BEV324OD3240),
#          Beschaeftigte nach Quartier, Statent (WIR255OD2551).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$raw = Join-Path $root 'data\raw'
New-Item -ItemType Directory -Force $raw | Out-Null
$inv = [Globalization.CultureInfo]::InvariantCulture

$geo = Join-Path $raw 'quartiere.geojson'
$bev = Join-Path $raw 'bev_quartier.csv'
$job = Join-Path $raw 'statent.csv'
Write-Host 'Lade Quartiere, Bevoelkerung, Beschaeftigte ...'
Invoke-WebRequest -UseBasicParsing 'https://www.ogd.stadt-zuerich.ch/wfs/geoportal/Statistische_Quartiere?service=WFS&version=1.1.0&request=GetFeature&typename=adm_statistische_quartiere_map&outputFormat=application/vnd.geo%2Bjson&srsName=EPSG:4326' -OutFile $geo -TimeoutSec 120
Invoke-WebRequest -UseBasicParsing 'https://data.stadt-zuerich.ch/dataset/bev_bestand_jahr_quartier_od3240/download/BEV324OD3240.csv' -OutFile $bev -TimeoutSec 120
Invoke-WebRequest -UseBasicParsing 'https://data.stadt-zuerich.ch/dataset/bfs_wir_statent_ast_beschaeftigte_vza_sektor_jahr_od2551/download/WIR255OD2551.csv' -OutFile $job -TimeoutSec 120

# Einwohner: neuestes Jahr
$b = Import-Csv $bev -Encoding UTF8
$by = ($b | Measure-Object StichtagDatJahr -Maximum).Maximum
$pop = @{}; foreach ($r in $b | Where-Object { $_.StichtagDatJahr -eq "$by" }) { $pop[[int]$r.QuarSort] += [int]$r.AnzBestWir }

# Beschaeftigte: neuestes Jahr, alle Sektoren
$j = Import-Csv $job -Encoding UTF8
$jy = ($j | Measure-Object Jahr -Maximum).Maximum
$jobs = @{}; foreach ($r in $j | Where-Object { $_.Jahr -eq "$jy" -and $_.BrancheCd -eq '0' }) { $jobs[[int]$r.RaumSort] = [int]$r.AnzBesch }

$g = [IO.File]::ReadAllText($geo, [Text.Encoding]::UTF8) | ConvertFrom-Json
$sb = New-Object Text.StringBuilder
[void]$sb.Append('{"bevJahr":').Append($by).Append(',"jobJahr":').Append($jy).Append(',"q":[')
$first = $true
foreach ($f in $g.features) {
  $q = [int]$f.properties.qnr
  $rings = New-Object Text.StringBuilder
  # Aussenringe sammeln (PowerShell entpackt verschachtelte Arrays gern – darum explizit per Index)
  $outer = New-Object System.Collections.ArrayList
  $coords = $f.geometry.coordinates
  if ($f.geometry.type -eq 'Polygon') { [void]$outer.Add($coords[0]) }
  else { for ($k = 0; $k -lt $coords.Count; $k++) { [void]$outer.Add($coords[$k][0]) } }
  $pf = $true
  foreach ($ring in $outer) {
    if (-not $pf) { [void]$rings.Append(',') }; $pf = $false
    [void]$rings.Append('[')
    $last = ''; $cf = $true
    foreach ($c in $ring) {
      $pt = '[' + ([double]$c[0]).ToString('0.0000', $inv) + ',' + ([double]$c[1]).ToString('0.0000', $inv) + ']'
      if ($pt -eq $last) { continue }; $last = $pt
      if (-not $cf) { [void]$rings.Append(',') }; $cf = $false
      [void]$rings.Append($pt)
    }
    [void]$rings.Append(']')
  }
  if (-not $first) { [void]$sb.Append(',') }; $first = $false
  $name = ([string]$f.properties.qname).Replace('"', '')
  [void]$sb.Append('{"q":').Append($q).Append(',"n":"').Append($name).Append('","pop":').Append([int]$pop[$q]).Append(',"jobs":').Append([int]$jobs[$q]).Append(',"rings":[').Append($rings.ToString()).Append(']}')
}
[void]$sb.Append(']}')
[IO.File]::WriteAllText((Join-Path $root 'data\quartiere.json'), $sb.ToString(), (New-Object Text.UTF8Encoding $false))
Write-Host "quartiere.json: $(@($g.features).Count) Quartiere (Einwohner $by, Beschaeftigte $jy)"
