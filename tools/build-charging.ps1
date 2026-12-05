# Oeffentliche Ladestationen fuer E-Autos im Raum Zuerich aus den Daten des Bundesamts fuer Energie (BFE).
# Quelle: data.geo.admin.ch, ch.bfe.ladestellen-elektromobilitaet (OICP). Live-Status laedt die App direkt.
# Aufruf: powershell -ExecutionPolicy Bypass -File tools\build-charging.ps1   ->  data\charging.json
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$raw = Join-Path $root 'data\raw'
New-Item -ItemType Directory -Force $raw | Out-Null
$src = Join-Path $raw 'bfe-ladestellen.json'

Write-Host 'Lade Ladestationen (BFE) ...'
# Die Datei kommt gzip-komprimiert; Invoke-WebRequest entpackt sie nicht immer -> selbst entpacken
$gz = Join-Path $raw 'bfe-ladestellen.json.gz'
Invoke-WebRequest -UseBasicParsing 'https://data.geo.admin.ch/ch.bfe.ladestellen-elektromobilitaet/data/oicp/ch.bfe.ladestellen-elektromobilitaet.json' -OutFile $gz -TimeoutSec 300
$bytes = [IO.File]::ReadAllBytes($gz)
if ($bytes[0] -eq 0x1f -and $bytes[1] -eq 0x8b) {
  $in = New-Object IO.MemoryStream(, $bytes)
  $gzs = New-Object IO.Compression.GZipStream($in, [IO.Compression.CompressionMode]::Decompress)
  $out = [IO.File]::Create($src); $gzs.CopyTo($out); $out.Close(); $gzs.Close()
} else { Copy-Item $gz $src -Force }

Add-Type -AssemblyName System.Web.Extensions
$ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$ser.MaxJsonLength = [int]::MaxValue
$j = $ser.DeserializeObject([IO.File]::ReadAllText($src, [Text.Encoding]::UTF8))

$inv = [Globalization.CultureInfo]::InvariantCulture
$s = 47.315; $n = 47.44; $w = 8.44; $e = 8.63
$stations = @{}
foreach ($op in $j['EVSEData']) {
  $opName = [string]$op['OperatorName']
  foreach ($r in $op['EVSEDataRecord']) {
    $g = ([string]$r['GeoCoordinates']['Google']).Split(' ')
    if ($g.Count -lt 2) { continue }
    $lat = 0.0; $lon = 0.0
    if (-not [double]::TryParse($g[0], [Globalization.NumberStyles]::Float, $inv, [ref]$lat)) { continue }
    if (-not [double]::TryParse($g[1], [Globalization.NumberStyles]::Float, $inv, [ref]$lon)) { continue }
    if ($lat -lt $s -or $lat -gt $n -or $lon -lt $w -or $lon -gt $e) { continue }
    $acc = [string]$r['Accessibility']
    if ($acc -match 'Restricted|Private') { continue }   # nur oeffentlich zugaenglich
    $key = '{0:F4},{1:F4}' -f $lat, $lon   # ~10 m: gleicher Standort, auch bei mehreren Datensätzen
    if (-not $stations.ContainsKey($key)) {
      $name = ''
      $names = @($r['ChargingStationNames'] | Where-Object { $_ })
      foreach ($nm in $names) { if ($nm['lang'] -eq 'de') { $name = [string]$nm['value'] } }
      if (-not $name -and $names.Count) { $name = [string]$names[0]['value'] }
      $a = $r['Address']; if (-not $a) { $a = @{} }
      $stations[$key] = [ordered]@{
        n = $name; a = ('{0}, {1} {2}' -f $a['Street'], $a['PostalCode'], $a['City']).Trim(', ')
        lon = [math]::Round($lon, 6); lat = [math]::Round($lat, 6); op = $opName
        loc = [string]$r['AccessibilityLocation']; pay = $acc -match 'Paying'
        h24 = [bool]$r['IsOpen24Hours']; e = New-Object System.Collections.ArrayList
      }
    }
    $kw = 0.0
    foreach ($f in @($r['ChargingFacilities'] | Where-Object { $_ })) { $p = 0.0; if ([double]::TryParse([string]$f['power'], [Globalization.NumberStyles]::Float, $inv, [ref]$p) -and $p -gt $kw) { $kw = $p } }
    $plugs = (@($r['Plugs'] | Where-Object { $_ }) | ForEach-Object {
      switch -Wildcard ([string]$_) { '*CCS*' { 'CCS' } '*CHAdeMO*' { 'CHAdeMO' } '*Type 2*' { 'Typ 2' } '*Type 1*' { 'Typ 1' } '*Tesla*' { 'Tesla' } '*Schuko*' { 'Haushalt' } '*Domestic*' { 'Haushalt' } default { [string]$_ } }
    } | Select-Object -Unique) -join '/'
    [void]$stations[$key].e.Add(@([string]$r['EvseID'], $kw, $plugs))
  }
}
$list = @($stations.Values)
# JSON von Hand schreiben (der Serializer stolpert ueber PowerShell-interne Objekte)
$q = { param($v) $ser.Serialize([string]$v) }
$sb = New-Object Text.StringBuilder
[void]$sb.Append('{"source":"BFE, ch.bfe.ladestellen-elektromobilitaet","stand":"').Append((Get-Date -Format 'yyyy-MM-dd')).Append('","s":[')
$first = $true
foreach ($st in $list) {
  if (-not $first) { [void]$sb.Append(',') }; $first = $false
  [void]$sb.Append('{"n":').Append((& $q $st.n)).Append(',"a":').Append((& $q $st.a))
  [void]$sb.Append(',"lon":').Append(([double]$st.lon).ToString('R', $inv)).Append(',"lat":').Append(([double]$st.lat).ToString('R', $inv))
  [void]$sb.Append(',"op":').Append((& $q $st.op)).Append(',"loc":').Append((& $q $st.loc))
  [void]$sb.Append(',"pay":').Append(([string]$st.pay).ToLower()).Append(',"h24":').Append(([string]$st.h24).ToLower()).Append(',"e":[')
  $ef = $true
  foreach ($ev in $st.e) {
    if (-not $ef) { [void]$sb.Append(',') }; $ef = $false
    [void]$sb.Append('[').Append((& $q $ev[0])).Append(',').Append(([double]$ev[1]).ToString('R', $inv)).Append(',').Append((& $q $ev[2])).Append(']')
  }
  [void]$sb.Append(']}')
}
[void]$sb.Append(']}')
[IO.File]::WriteAllText((Join-Path $root 'data\charging.json'), $sb.ToString(), (New-Object Text.UTF8Encoding $false))
$evses = ($list | ForEach-Object { $_.e.Count } | Measure-Object -Sum).Sum
Write-Host "charging.json: $($list.Count) Standorte, $evses Ladepunkte"
