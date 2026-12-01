# Wendet das Modell auf alle Ausschnitte an und berechnet die Belegung pro Parkplatz und Flug.
# Ausgabe: data\raw\sat\occupancy.csv (pro Platz) und Zusammenfassung in der Konsole.
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$raw = Get-Content (Join-Path $PSScriptRoot 'model.json') -Raw | ConvertFrom-Json
# PowerShell 5 speichert Arrays manchmal als {value:[...], Count:n}
function Arr($x) { if ($null -ne $x.value) { return , @($x.value) } return , @($x) }
$m = @{ names = (Arr $raw.names); mu = (Arr $raw.mu); sd = (Arr $raw.sd); w = (Arr $raw.w) }
$names = @($m.names); $d = $names.Count
function Prob($f) {
  $s = [double]$m.w[$d]
  for ($k = 0; $k -lt $d; $k++) { $s += [double]$m.w[$k] * (([double]$f.($names[$k]) - [double]$m.mu[$k]) / [double]$m.sd[$k]) }
  1 / (1 + [math]::Exp(-$s))
}
$spots = @{}; foreach ($s in Import-Csv (Join-Path $root 'data\raw\sat\spots.csv')) { $spots[$s.id] = $s }
$per = @{}   # id -> @{ usable, occ }
$layerStats = @{}
$pred = New-Object System.Collections.Generic.List[string]; $pred.Add('layer,id,status,p')
foreach ($f in Import-Csv (Join-Path $root 'data\raw\sat\features.csv')) {
  $sp = $spots[$f.id]; if (-not $sp -or $sp.cat -eq 'andere') { continue }
  if (-not $layerStats[$f.layer]) { $layerStats[$f.layer] = @{ total = 0; usable = 0; occ = 0 } }
  $L = $layerStats[$f.layer]; $L.total++
  # nicht beurteilbar: Baum oder tiefer Schatten
  # Schatten: dunkel und ohne Glanzlichter (ein dunkles Auto in der Sonne hat helle Reflexe) -> nicht beurteilbar
  $shadow = [double]$f.lumMean -lt 80 -and [double]$f.bright -lt 0.02
  if ([double]$f.green -gt 0.2 -or [double]$f.dark -gt 0.45 -or $shadow) { $pred.Add("$($f.layer),$($f.id),unklar,"); continue }
  $L.usable++
  $p = Prob $f
  $occ = $p -gt 0.5
  $pred.Add("$($f.layer),$($f.id),$(if ($occ) { 'besetzt' } else { 'frei' }),$([math]::Round($p, 2))")
  if ($occ) { $L.occ++ }
  if (-not $per[$f.id]) { $per[$f.id] = @{ usable = 0; occ = 0 } }
  $per[$f.id].usable++; if ($occ) { $per[$f.id].occ++ }
}
[IO.File]::WriteAllLines((Join-Path $root 'data\raw\sat\predictions.csv'), $pred)
Write-Host 'Pro Flug:'
foreach ($ly in $layerStats.Keys | Sort-Object) {
  $L = $layerStats[$ly]
  Write-Host ("  {0,-14} beurteilbar {1,3}/{2,3} ({3:P0})   besetzt {4:P0}" -f $ly, $L.usable, $L.total, ($L.usable / $L.total), ($(if ($L.usable) { $L.occ / $L.usable } else { 0 })))
}
$out = foreach ($id in $per.Keys) {
  $p = $per[$id]; $s = $spots[$id]
  [pscustomobject]@{ id = $id; lon = $s.lon; lat = $s.lat; cat = $s.cat; usable = $p.usable; occ = $p.occ; rate = [math]::Round($p.occ / $p.usable, 2) }
}
$out | Export-Csv (Join-Path $root 'data\raw\sat\occupancy.csv') -NoTypeInformation -Encoding UTF8
Write-Host 'Pro Kategorie (Plaetze mit mind. 3 beurteilbaren Fluegen):'
foreach ($g in $out | ? usable -ge 3 | Group-Object cat) {
  $r = ($g.Group | Measure-Object rate -Average).Average
  $free = @($g.Group | ? rate -le 0.34).Count
  Write-Host ("  {0,-8} {1,3} Plaetze   mittlere Belegung {2:P0}   oft frei (<= 1/3 der Fluege besetzt): {3}" -f $g.Name, $g.Count, $r, $free)
}
