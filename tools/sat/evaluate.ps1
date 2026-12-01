# Wie gut trennen die Bildmerkmale "besetzt" von "frei"? Vergleich mit Handlabels (tools\sat\labels.csv).
# Trainiert eine kleine logistische Regression und misst die Genauigkeit per Kreuzvalidierung.
param([int]$Folds = 5, [string]$Save = '')
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$feat = @{}
foreach ($r in Import-Csv (Join-Path $root 'data\raw\sat\features.csv')) { $feat["$($r.layer)|$($r.id)"] = $r }
$names = 'lumMean', 'lumStd', 'edge', 'sat', 'green', 'dark', 'bright', 'colorStd'
$rows = foreach ($l in Import-Csv (Join-Path $PSScriptRoot 'labels.csv')) {
  $f = $feat["$($l.layer)|$($l.id)"]; if (-not $f) { continue }
  [pscustomobject]@{ layer = $l.layer; id = $l.id; y = [int]$l.label; x = [double[]]($names | % { [double]$f.$_ }) }
}
$rows = @($rows)
Write-Host "$($rows.Count) gelabelte Ausschnitte, davon besetzt: $(@($rows | ? y -eq 1).Count)"

# Einzelmerkmale: beste Schwelle
for ($k = 0; $k -lt $names.Count; $k++) {
  $best = 0
  foreach ($t in ($rows | % { $_.x[$k] } | Sort-Object -Unique)) {
    $acc = @($rows | ? { ($_.x[$k] -gt $t) -eq ($_.y -eq 1) }).Count / $rows.Count
    $best = [math]::Max($best, [math]::Max($acc, 1 - $acc))
  }
  Write-Host ("  {0,-9} beste Schwelle: {1:P0}" -f $names[$k], $best)
}

# Logistische Regression (standardisiert)
$d = $names.Count
$mu = 0..($d - 1) | % { $k = $_; ($rows | % { $_.x[$k] } | Measure-Object -Average).Average }
$sd = 0..($d - 1) | % { $k = $_; $m = $mu[$k]; [math]::Sqrt((($rows | % { ($_.x[$k] - $m) * ($_.x[$k] - $m) }) | Measure-Object -Sum).Sum / $rows.Count) + 1e-9 }
function Std($x) { $z = New-Object double[] $d; for ($k = 0; $k -lt $d; $k++) { $z[$k] = ($x[$k] - $mu[$k]) / $sd[$k] }; return , $z }
function Train($set) {
  $w = New-Object double[] ($d + 1)
  for ($it = 0; $it -lt 600; $it++) {
    $g = New-Object double[] ($d + 1)
    foreach ($r in $set) {
      $z = Std $r.x; $s = $w[$d]; for ($k = 0; $k -lt $d; $k++) { $s += $w[$k] * $z[$k] }
      $p = 1 / (1 + [math]::Exp(-$s)); $e = $p - $r.y
      for ($k = 0; $k -lt $d; $k++) { $g[$k] += $e * $z[$k] }; $g[$d] += $e
    }
    for ($k = 0; $k -le $d; $k++) { $w[$k] -= 0.5 * ($g[$k] / $set.Count + 0.01 * $(if ($k -lt $d) { $w[$k] } else { 0 })) }
  }
  return , $w
}
function Prob($w, $x) { $z = Std $x; $s = $w[$d]; for ($k = 0; $k -lt $d; $k++) { $s += $w[$k] * $z[$k] }; 1 / (1 + [math]::Exp(-$s)) }

$rng = New-Object Random 7
$shuffled = $rows | Sort-Object { $rng.Next() }
$correct = 0; $tp = 0; $fp = 0; $fn = 0; $tn = 0
for ($f = 0; $f -lt $Folds; $f++) {
  $test = @(); $train = @()
  for ($i = 0; $i -lt $shuffled.Count; $i++) { if ($i % $Folds -eq $f) { $test += $shuffled[$i] } else { $train += $shuffled[$i] } }
  $w = Train $train
  foreach ($r in $test) {
    $pred = [int]((Prob $w $r.x) -gt 0.5)
    if ($pred -eq $r.y) { $correct++ }
    if ($pred -eq 1 -and $r.y -eq 1) { $tp++ } elseif ($pred -eq 1) { $fp++ } elseif ($r.y -eq 1) { $fn++ } else { $tn++ }
  }
}
Write-Host ("Logistische Regression, {0}-fach kreuzvalidiert: Genauigkeit {1:P0}  (besetzt richtig {2}/{3}, frei richtig {4}/{5})" -f $Folds, ($correct / $rows.Count), $tp, ($tp + $fn), $tn, ($tn + $fp))
foreach ($ly in ($rows | % layer | Sort-Object -Unique)) { Write-Host "  $ly : $(@($rows | ? layer -eq $ly).Count) Labels" }

if ($Save) {
  $w = Train $rows
  @{ names = $names; mu = $mu; sd = $sd; w = $w } | ConvertTo-Json -Depth 3 | Set-Content $Save -Encoding utf8
  Write-Host "Modell gespeichert: $Save"
}
