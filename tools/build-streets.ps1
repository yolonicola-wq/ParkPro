# Laedt das befahrbare Strassennetz der Stadt Zuerich aus OpenStreetMap (Overpass) und speichert es kompakt.
# Aufruf: powershell -ExecutionPolicy Bypass -File tools\build-streets.ps1
# Ausgabe: data/streets.json  und  data/garage-heights.json   (-Download laedt die Rohdaten neu)
param([switch]$Download)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$raw  = Join-Path $root 'data\raw'
New-Item -ItemType Directory -Force $raw | Out-Null

$mirrors = @(
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
)
$bbox = '47.315,8.44,47.44,8.63'   # s,w,n,e  Stadt Zuerich + Rand
$hw = 'primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street'
# Fahrverbote: diese Werte schliessen eine Strasse fuer Autos ganz aus (bei access, vehicle, motor_vehicle, motorcar).
# "destination" (Fahrverbot, Zubringerdienst gestattet) bleibt drin, wird aber als noThrough markiert: keine Durchfahrt fuer die Suchrunde.
$ban = 'no|private|agricultural|forestry|delivery|agricultural;forestry|forestry;agricultural'

function Invoke-Overpass([string]$query, [string]$outFile) {
  $body = 'data=' + [uri]::EscapeDataString($query)
  foreach ($u in $mirrors) {
    try {
      Write-Host "Overpass: $u"
      Invoke-WebRequest -UseBasicParsing $u -UserAgent 'ParkPro-build/0.1' -Method Post -Body $body -ContentType 'application/x-www-form-urlencoded' -TimeoutSec 300 -OutFile $outFile
      if ((Get-Item $outFile).Length -gt 1000) { return }
    } catch { Write-Host "  fehlgeschlagen: $($_.Exception.Message)" }
  }
  throw 'Kein Overpass-Server erreichbar'
}

$streetsRaw = Join-Path $raw 'osm-streets.json'
if ($Download -or -not (Test-Path $streetsRaw)) { Invoke-Overpass @"
[out:json][timeout:240];
(
  way["highway"~"^($hw)$"]["access"!~"^($ban)$"]["vehicle"!~"^($ban)$"]["motor_vehicle"!~"^($ban)$"]["motorcar"!~"^($ban)$"]($bbox);
  way["highway"~"^($hw)$"][~"^(access|vehicle|motor_vehicle|motorcar)(:forward|:backward)?:conditional$"~"."]($bbox);
)->.w;
.w out body;
.w >;
out skel qt;
rel(bw.w)["type"="restriction"];
out body;
"@ $streetsRaw }

$heightsRaw = Join-Path $raw 'osm-parking-heights.json'
if ($Download -or -not (Test-Path $heightsRaw)) {
  try {
    Invoke-Overpass @"
[out:json][timeout:60];
nwr["amenity"="parking"]["maxheight"]($bbox);
out center tags;
"@ $heightsRaw
  } catch { Write-Host 'Einfahrtshoehen nicht verfuegbar - spaeter erneut versuchen'; '{"elements":[]}' | Set-Content $heightsRaw -Encoding ascii }
}

Add-Type -AssemblyName System.Web.Extensions
$ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$ser.MaxJsonLength = [int]::MaxValue

$osm = $ser.DeserializeObject([IO.File]::ReadAllText($streetsRaw, [Text.Encoding]::UTF8))
$inv = [Globalization.CultureInfo]::InvariantCulture

# Knoten durchnummerieren, nur die von Wegen benutzten
$coord = @{}
foreach ($el in $osm['elements']) { if ($el['type'] -eq 'node') { $coord[[long]$el['id']] = $el } }
$index = @{}; $nodeList = New-Object System.Collections.Generic.List[object]
$names = New-Object System.Collections.Generic.List[string]; $nameIdx = @{ '' = 0 }; $names.Add('')
$hwList = $hw.Split('|'); $hwIdx = @{}; for ($i = 0; $i -lt $hwList.Length; $i++) { $hwIdx[$hwList[$i]] = $i }

$ways = New-Object Text.StringBuilder
$first = $true; $wayCount = 0
$wayIdx = @{}   # OSM-Weg-ID -> Index in "ways"
$noThrough = New-Object Text.StringBuilder   # Indizes der Wege mit "Zubringerdienst gestattet"
$cond = New-Object Text.StringBuilder        # [Wegindex, {Zufahrts-Tags}] fuer zeit-/richtungsabhaengige Regeln
$condCount = 0
foreach ($el in $osm['elements']) {
  if ($el['type'] -ne 'way') { continue }
  $t = $el['tags']
  $o = [string]$t['oneway']; $j = [string]$t['junction']
  $dir = 0
  if ($o -in 'yes','true','1') { $dir = 1 } elseif ($o -in '-1','reverse') { $dir = -1 } elseif ($o -ne 'no' -and $j -in 'roundabout','circular') { $dir = 1 }
  $name = [string]$t['name']
  if (-not $nameIdx.ContainsKey($name)) { $nameIdx[$name] = $names.Count; $names.Add($name) }
  $refs = foreach ($nid in $el['nodes']) {
    $nid = [long]$nid
    if (-not $coord.ContainsKey($nid)) { continue }
    if (-not $index.ContainsKey($nid)) { $index[$nid] = $nodeList.Count; $nodeList.Add($coord[$nid]) }
    $index[$nid]
  }
  if (@($refs).Count -lt 2) { continue }
  if (-not $first) { [void]$ways.Append(',') }; $first = $false
  [void]$ways.Append('[').Append($dir).Append(',').Append($hwIdx[[string]$t['highway']]).Append(',').Append($nameIdx[$name]).Append(',').Append((@($refs) -join ',')).Append(']')
  # Spezifischster Schluessel gewinnt (motorcar vor motor_vehicle vor vehicle vor access)
  $acc = ''
  foreach ($k in 'motorcar', 'motor_vehicle', 'vehicle', 'access') { if ($t.ContainsKey($k)) { $acc = [string]$t[$k]; break } }
  if ($acc -in 'destination', 'customers') { if ($noThrough.Length) { [void]$noThrough.Append(',') }; [void]$noThrough.Append($wayCount) }
  # Zeitabhaengige oder richtungsabhaengige Zufahrtsregeln: alle Zufahrts-Tags dieses Wegs mitgeben, die App wertet sie zur Suchzeit aus
  $accKeys = @($t.Keys | Where-Object { $_ -match '^(access|vehicle|motor_vehicle|motorcar)(:forward|:backward)?(:conditional)?$' -or $_ -eq 'oneway:conditional' })
  if ($accKeys | Where-Object { $_ -match ':(conditional|forward|backward)' }) {
    $sub = @{}; foreach ($k in $accKeys) { $sub[$k] = [string]$t[$k] }
    if ($cond.Length) { [void]$cond.Append(',') }
    [void]$cond.Append('[').Append($wayCount).Append(',').Append($ser.Serialize($sub)).Append(']')
    $condCount++
  }
  $wayIdx[[long]$el['id']] = $wayCount
  $wayCount++
}

# Abbiegeverbote: [typ, vonWeg, viaKnoten, nachWeg]  typ 0 = verboten (no_*), 1 = nur erlaubt (only_*)
# Nur Verbote ueber einen Knoten (via = node); via = way ist selten und wird ignoriert.
$restr = New-Object Text.StringBuilder
$restrCount = 0; $restrSkipped = 0
foreach ($el in $osm['elements']) {
  if ($el['type'] -ne 'relation') { continue }
  $t = $el['tags']
  $r = [string]$t['restriction:motorcar']; if (-not $r) { $r = [string]$t['restriction'] }
  # Zeitabhaengig ("no_left_turn @ (Mo-Fr 07:00-09:00)"): Bedingung mitgeben, die App prueft sie zur Suchzeit
  $rcond = ''
  if (-not $r) {
    $c = [string]$t['restriction:motorcar:conditional']; if (-not $c) { $c = [string]$t['restriction:conditional'] }
    if ($c -match '^\s*(\w+)\s*@\s*(.+)$') { $r = $Matches[1]; $rcond = $Matches[2].Trim() }
  }
  if (-not $r) { $restrSkipped++; continue }
  if ([string]$t['except'] -match 'motorcar') { $restrSkipped++; continue }
  if ($t['day_on'] -or $t['hour_on'] -or (-not $rcond -and [string]$t.Keys -match 'conditional')) { $restrSkipped++; continue }
  $from = $null; $to = $null; $via = $null; $viaIsNode = $false
  foreach ($m in $el['members']) {
    switch ([string]$m['role']) {
      'from' { if ($m['type'] -eq 'way') { $from = [long]$m['ref'] } }
      'to'   { if ($m['type'] -eq 'way') { $to = [long]$m['ref'] } }
      'via'  { $via = [long]$m['ref']; $viaIsNode = ($m['type'] -eq 'node') }
    }
  }
  if ($null -eq $from -or $null -eq $to -or $null -eq $via) { $restrSkipped++; continue }
  if (-not $viaIsNode -or -not $wayIdx.ContainsKey($from) -or -not $wayIdx.ContainsKey($to) -or -not $index.ContainsKey($via)) { $restrSkipped++; continue }
  if ($r -like 'no_*') { $typ = 0 } elseif ($r -like 'only_*') { $typ = 1 } else { $restrSkipped++; continue }
  if ($restrCount) { [void]$restr.Append(',') }
  [void]$restr.Append('[').Append($typ).Append(',').Append($wayIdx[$from]).Append(',').Append($index[$via]).Append(',').Append($wayIdx[$to])
  if ($rcond) { [void]$restr.Append(',').Append($ser.Serialize($rcond)) }
  [void]$restr.Append(']')
  $restrCount++
}
Write-Host "Abbiegeverbote: $restrCount uebernommen, $restrSkipped uebersprungen (zeitabhaengig, via Weg, ausserhalb)"

$nodes = New-Object Text.StringBuilder
for ($i = 0; $i -lt $nodeList.Count; $i++) {
  if ($i) { [void]$nodes.Append(',') }
  $n = $nodeList[$i]
  [void]$nodes.Append(([double]$n['lon']).ToString('0.000000', $inv)).Append(',').Append(([double]$n['lat']).ToString('0.000000', $inv))
}
$namesJson = $ser.Serialize($names.ToArray())
$hwJson = $ser.Serialize($hwList)
$json = '{"source":"OpenStreetMap contributors, ODbL","highways":' + $hwJson + ',"names":' + $namesJson + ',"nodes":[' + $nodes.ToString() + '],"ways":[' + $ways.ToString() + '],"restrictions":[' + $restr.ToString() + '],"noThrough":[' + $noThrough.ToString() + '],"access":[' + $cond.ToString() + ']}'
[IO.File]::WriteAllText((Join-Path $root 'data\streets.json'), $json, (New-Object Text.UTF8Encoding $false))
Write-Host "Zeit-/richtungsabhaengige Zufahrtsregeln: $condCount Wege"
Write-Host "streets.json: $wayCount Wege, $($nodeList.Count) Knoten, $([math]::Round($json.Length/1MB,1)) MB"

# Einfahrtshoehen
$hj = $ser.DeserializeObject([IO.File]::ReadAllText($heightsRaw, [Text.Encoding]::UTF8))
$heights = foreach ($el in $hj['elements']) {
  $lon = $el['lon']; $lat = $el['lat']
  if (-not $lon -and $el['center']) { $lon = $el['center']['lon']; $lat = $el['center']['lat'] }
  $h = 0.0
  if ($lon -and [double]::TryParse(([string]$el['tags']['maxheight']).Replace(',', '.').Replace(' m','').Replace('m',''), [Globalization.NumberStyles]::Float, $inv, [ref]$h)) {
    @{ lon = [math]::Round([double]$lon, 6); lat = [math]::Round([double]$lat, 6); h = $h }
  }
}
[IO.File]::WriteAllText((Join-Path $root 'data\garage-heights.json'), $ser.Serialize(@($heights)), (New-Object Text.UTF8Encoding $false))
Write-Host "garage-heights.json: $(@($heights).Count) Eintraege"
