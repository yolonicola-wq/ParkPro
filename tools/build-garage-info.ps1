# Liest Tarife, Einfahrtshoehe, Oeffnungszeiten und Betreiber der Parkhaeuser vom Parkleitsystem Zuerich (pls-zh.ch).
# Aufruf: powershell -ExecutionPolicy Bypass -File tools\build-garage-info.ps1
# Ausgabe: data/garage-info.json  { "<pls-id>": { tarife:[[std,chf],...], stundenpreis, tagespauschale, normalText, nacht, sonntag, besonderes, oeffnung, betreiber, hoehe } }
# Hinweis: Skript bewusst ohne Umlaute (PowerShell 5 liest .ps1 ohne BOM als ANSI) - Umlaute im Regex als "." bzw. \S.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$inv = [Globalization.CultureInfo]::InvariantCulture
$garages = [IO.File]::ReadAllText((Join-Path $root 'data\garages.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json

$END = 'Nacht-Tarif|Sonn(?:tage|-/Feiertage)|Besonderes:|.ffnungszeiten:|Betreiberin:|Karte:'
function Get-Section([string]$text, [string]$startRegex) {
  $m = [regex]::Match($text, "$startRegex\s*(.*?)\s*(?=$END|$)")
  if ($m.Success -and $m.Groups[1].Value.Trim()) { return $m.Groups[1].Value.Trim() } else { return $null }
}
function To-Num([string]$s) { return [double]::Parse($s.Replace(',', '.'), $inv) }

$info = [ordered]@{}
foreach ($g in $garages) {
  if (-not $g.link) { continue }
  try { $html = (Invoke-WebRequest -UseBasicParsing $g.link -TimeoutSec 30).Content }
  catch { Write-Host "  $($g.name): nicht erreichbar"; continue }
  $t = $html -replace '<script[\s\S]*?</script>', ' ' -replace '<style[\s\S]*?</style>', ' ' -replace '<[^>]+>', ' '
  $t = [Net.WebUtility]::HtmlDecode($t) -replace '\s+', ' '

  $normal = Get-Section $t 'Normal-Tarife?(?:\s*\([^)]*\))?:'
  $tarife = New-Object System.Collections.Generic.List[object]
  $stunde = $null; $tag = $null
  if ($normal) {
    # "1 Std. / CHF 5.00", "1 Std. | CHF 4.00", "1Std 12min | CHF 5", "bis 30min | CHF 2"
    foreach ($m in [regex]::Matches($normal, '(?:(\d+(?:[.,]\d+)?)\s*Std\.?)?\s*(?:(\d+)\s*min\.?)?\s*[/|]\s*CHF\s*(\d+(?:[.,]\d+)?)')) {
      if (-not $m.Groups[1].Success -and -not $m.Groups[2].Success) { continue }
      $h = 0.0
      if ($m.Groups[1].Success) { $h += To-Num $m.Groups[1].Value }
      if ($m.Groups[2].Success) { $h += [double]$m.Groups[2].Value / 60 }
      $tarife.Add(@([math]::Round($h, 3), (To-Num $m.Groups[3].Value)))
    }
    $m = [regex]::Match($normal, '(?:pro|weitere)\s+(?:weitere\s+)?(?:Std\.?|Stunde)\s*/?\s*CHF\s*(\d+(?:[.,]\d+)?)')
    if ($m.Success) { $stunde = To-Num $m.Groups[1].Value }
    $m = [regex]::Match($normal, '(?:Tages\w*|Maximal-Tarif f\S*r 24 Std\.?)\s*/?\s*CHF\s*(\d+(?:[.,]\d+)?)')
    if ($m.Success) { $tag = To-Num $m.Groups[1].Value }
  }
  $hoehe = $null
  $m = [regex]::Match($t, 'Einfahrt\w*\s*:?\s*(?:max\.?\s*)?(\d[.,]\d+)')
  if ($m.Success) { $hoehe = To-Num $m.Groups[1].Value }
  $betreiber = $null
  $m = [regex]::Match($t, 'Betreiberin:\s*(.*?)\s*(?=\s0\d\d|\s\S+@|Karte:|$)')
  if ($m.Success) { $betreiber = $m.Groups[1].Value.Trim() }

  $info[$g.pls] = [ordered]@{
    tarife         = $tarife.ToArray()
    stundenpreis   = $stunde
    tagespauschale = $tag
    normalText     = $normal
    nacht          = Get-Section $t 'Nacht-Tarife?'
    sonntag        = Get-Section $t 'Sonn(?:tage|-/Feiertage):'
    besonderes     = Get-Section $t 'Besonderes:'
    oeffnung       = Get-Section $t '.ffnungszeiten:'
    betreiber      = $betreiber
    hoehe          = $hoehe
  }
  $p1 = ($tarife | Where-Object { $_[0] -eq 1 } | Select-Object -First 1)
  Write-Host ("  {0,-24} Tarife:{1,3}  1h: {2,-5} Std: {3,-5} Tag: {4,-5} Hoehe: {5,-5} Offen: {6}" -f $g.name, $tarife.Count, $(if ($p1) { $p1[1] }), $stunde, $tag, $hoehe, $info[$g.pls].oeffnung)
  Start-Sleep -Milliseconds 300
}
$json = ConvertTo-Json -InputObject $info -Depth 5 -Compress
[IO.File]::WriteAllText((Join-Path $root 'data\garage-info.json'), $json, (New-Object Text.UTF8Encoding $false))
Write-Host "garage-info.json: $($info.Count) Parkhaeuser"
