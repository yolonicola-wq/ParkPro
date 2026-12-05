# Holt die Termine der Grossanlaesse (Letzigrund, Swiss Life Arena, Hallenstadion) und schreibt sie nach data/events.json.
# Von Hand eingetragene Anlaesse (ohne "src") bleiben erhalten, automatische (src = Quelle) werden ersetzt.
# Beide Websites erlauben den Abruf (robots.txt); wir laden wenige Seiten pro Woche mit Pause dazwischen.
# Faellt eine Quelle aus (Website umgebaut), bleiben deren bisherige Termine stehen.
# Nur ASCII in dieser Datei (Windows PowerShell 5 liest UTF-8 ohne BOM als Windows-1252).
param([int]$MaxPages = 4)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = Split-Path -Parent $PSScriptRoot
$path = Join-Path $root 'data\events.json'
Add-Type -AssemblyName System.Web.Extensions
$ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$ser.MaxJsonLength = 10MB

function Get-Page([string]$url) {
  $wc = New-Object Net.WebClient
  $wc.Encoding = [Text.Encoding]::UTF8
  $wc.Headers['User-Agent'] = 'ParkPro/1.0 (Zuerich parking app; weekly event calendar)'
  Start-Sleep -Milliseconds 800
  return $wc.DownloadString($url)
}
function Get-Text([string]$html) {
  $t = [regex]::Replace($html, '<script[\s\S]*?</script>|<style[\s\S]*?</style>', ' ')
  $t = [regex]::Replace($t, '<[^>]+>', ' ')
  $t = [Net.WebUtility]::HtmlDecode($t)
  return ([regex]::Replace($t, '\s+', ' ')).Trim()
}
function New-Event([string]$venue, [string]$name, [datetime]$start, $end, [string]$src) {
  $e = New-Object 'System.Collections.Generic.Dictionary[string,object]'
  $e['venue'] = $venue; $e['name'] = $name; $e['start'] = $start.ToString('yyyy-MM-ddTHH:mm')
  if ($end) { $e['end'] = ([datetime]$end).ToString('yyyy-MM-ddTHH:mm') }
  $e['src'] = $src
  return $e
}
function Clean-Title([string]$t) {
  $t = ($t -replace '\s+(Tickets|Website|Mehr erfahren|Vom|Am)\b.*$', '').Trim()
  if ($t.Length -gt 60) { $t = $t.Substring(0, 60).Trim() + '...' }
  return $t
}

# --- Swiss Life Arena: eine Liste mit "TT.MM.JJJJ | HH:MM Titel" oder "TT.MM.JJJJ - TT.MM.JJJJ Titel"
function Get-SwissLifeArena {
  $html = Get-Page 'https://www.swisslifearena.ch/besucher/eventkalender/'
  $out = New-Object System.Collections.ArrayList
  $cards = $html -split 'c-card--event-list'
  for ($i = 1; $i -lt $cards.Count; $i++) {
    $t = Get-Text ('<x ' + $cards[$i])
    $t = $t -replace '^[^>]*>\s*', ''
    $m = [regex]::Match($t, '(\d{2})\.(\d{2})\.(\d{4})\s*(?:\|\s*(\d{1,2}):(\d{2})|-\s*(\d{2})\.(\d{2})\.(\d{4}))?\s*(.*)$')
    if (-not $m.Success) { continue }
    $d = Get-Date -Year $m.Groups[3].Value -Month $m.Groups[2].Value -Day $m.Groups[1].Value -Hour 0 -Minute 0 -Second 0
    $rest = $m.Groups[9].Value
    $hm = [regex]::Match($rest, '^[A-Z]{2,4} VS [A-Z]{2,4} (.+)$')
    $title = (Clean-Title $(if ($hm.Success) { $hm.Groups[1].Value } else { $rest })) -replace " VS ", " vs. "
    if (-not $title) { $title = 'Anlass Swiss Life Arena' }
    if ($m.Groups[4].Success) {
      [void]$out.Add((New-Event 'swisslifearena' $title $d.AddHours([int]$m.Groups[4].Value).AddMinutes([int]$m.Groups[5].Value) $null 'swisslifearena'))
    } elseif ($m.Groups[6].Success) {
      # Mehrtaegig ohne Uhrzeit: jeden Tag 14-22 Uhr
      $last = Get-Date -Year $m.Groups[8].Value -Month $m.Groups[7].Value -Day $m.Groups[6].Value -Hour 0 -Minute 0 -Second 0
      for ($x = $d; $x -le $last -and ($x - $d).TotalDays -lt 14; $x = $x.AddDays(1)) {
        [void]$out.Add((New-Event 'swisslifearena' $title $x.AddHours(14) $x.AddHours(22) 'swisslifearena'))
      }
    } else {
      [void]$out.Add((New-Event 'swisslifearena' $title $d.AddHours(14) $d.AddHours(22) 'swisslifearena'))
    }
  }
  return ,$out
}

# --- Hallenstadion: Liste mit Links, Datum und Beginn stehen auf der Seite des Anlasses
function Get-Hallenstadion {
  $links = New-Object System.Collections.Generic.List[string]
  for ($p = 1; $p -le $MaxPages; $p++) {
    $url = if ($p -eq 1) { 'https://hallenstadion.ch/events/' } else { "https://hallenstadion.ch/events/page/$p/" }
    try { $html = Get-Page $url } catch { break }
    $new = 0
    foreach ($m in [regex]::Matches($html, 'https://hallenstadion\.ch/events/(?!page/)[a-z0-9\-]+/?\?availability_id=\d+')) {
      if (-not $links.Contains($m.Value)) { $links.Add($m.Value); $new++ }
    }
    if ($new -eq 0) { break }
  }
  $out = New-Object System.Collections.ArrayList
  foreach ($l in $links) {
    try { $t = Get-Text (Get-Page $l) } catch { Write-Host "Hallenstadion: $l nicht lesbar"; continue }
    $dm = [regex]::Match($t, '(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2}) Uhr')
    if (-not $dm.Success) { Write-Host "Hallenstadion: kein Datum in $l"; continue }
    $d = Get-Date -Year $dm.Groups[3].Value -Month $dm.Groups[2].Value -Day $dm.Groups[1].Value -Hour $dm.Groups[4].Value -Minute $dm.Groups[5].Value -Second 0
    $nm = [regex]::Match($t, 'Save to calendar\s+(.+?)\s+\w+,\s*\d{2}\.\d{2}\.\d{4}')
    $title = if ($nm.Success) { Clean-Title $nm.Groups[1].Value } else { 'Anlass Hallenstadion' }
    [void]$out.Add((New-Event 'hallenstadion' $title $d $null 'hallenstadion'))
  }
  return ,$out
}

# --- Stadion Letzigrund (FCZ, GC, Konzerte): Liste mit Links, Datum und Beginn auf der Detailseite
#     "Datum Samstag, 05. Dezember 2026 Beginn 20:30 Uhr"
function Get-Letzigrund {
  $html = Get-Page 'https://stadionletzigrund.com/events/'
  $links = New-Object System.Collections.Generic.List[string]
  foreach ($m in [regex]::Matches($html, 'https://stadionletzigrund\.com/news/thema/[a-z\-]+/[a-z0-9\-]+/')) {
    if (-not $links.Contains($m.Value)) { $links.Add($m.Value) }
  }
  $months = @{ 'Januar' = 1; 'Februar' = 2; 'Maerz' = 3; 'April' = 4; 'Mai' = 5; 'Juni' = 6; 'Juli' = 7; 'August' = 8; 'September' = 9; 'Oktober' = 10; 'November' = 11; 'Dezember' = 12 }
  $out = New-Object System.Collections.ArrayList
  foreach ($l in $links) {
    try { $page = Get-Page $l } catch { Write-Host "Letzigrund: $l nicht lesbar"; continue }
    $t = Get-Text $page
    $dm = [regex]::Match($t, 'Datum\s+\w+,\s*(\d{1,2})\.\s*(\S+)\s+(\d{4})(?:\s+Beginn\s+(\d{1,2})[:.](\d{2}))?')
    if (-not $dm.Success) { Write-Host "Letzigrund: kein Datum in $l"; continue }
    $mn = $dm.Groups[2].Value; if ($mn -match '^M.{1,2}rz') { $mn = 'Maerz' }; $mon = $months[$mn]
    if (-not $mon) { continue }
    $d = Get-Date -Year $dm.Groups[3].Value -Month $mon -Day $dm.Groups[1].Value -Hour 0 -Minute 0 -Second 0
    $h1 = [regex]::Match($page, '<h1[^>]*>([\s\S]*?)</h1>')
    $title = if ($h1.Success) { Clean-Title (Get-Text $h1.Groups[1].Value) } else { 'Anlass Letzigrund' }
    if ($dm.Groups[4].Success -and -not ($dm.Groups[4].Value -eq '00' -and $dm.Groups[5].Value -eq '00')) { $start = $d.AddHours([int]$dm.Groups[4].Value).AddMinutes([int]$dm.Groups[5].Value) }
    else { $start = $d.AddHours(18) }   # ohne Uhrzeit: Abend annehmen
    [void]$out.Add((New-Event 'letzigrund' $title $start $null 'letzigrund'))
  }
  return ,$out
}

$data = $ser.DeserializeObject([IO.File]::ReadAllText($path, [Text.Encoding]::UTF8))
$old = @($data['events'])
$sources = @{ 'swisslifearena' = ${function:Get-SwissLifeArena}; 'hallenstadion' = ${function:Get-Hallenstadion}; 'letzigrund' = ${function:Get-Letzigrund} }
$fresh = @{}
foreach ($k in $sources.Keys) {
  try {
    $list = & $sources[$k]
    if ($list.Count -gt 0) { $fresh[$k] = $list; Write-Host "${k}: $($list.Count) Termine" }
    else { Write-Host "${k}: keine Termine gefunden, alte bleiben" }
  } catch { Write-Host "${k}: Fehler ($($_.Exception.Message)), alte bleiben" }
}

$cut = (Get-Date).AddDays(-1)
$events = New-Object System.Collections.ArrayList
foreach ($e in $old) {
  if (-not $e) { continue }
  $src = if ($e.ContainsKey('src')) { [string]$e['src'] } else { '' }
  if ($src -and $fresh.ContainsKey($src)) { continue }       # wird durch neue Liste ersetzt
  if ([datetime]$e['start'] -lt $cut) { continue }             # vorbei
  [void]$events.Add($e)
}
foreach ($k in $fresh.Keys) { foreach ($e in $fresh[$k]) { if ([datetime]$e['start'] -ge $cut) { [void]$events.Add($e) } } }
$sorted = $events.ToArray()
$keys = [string[]]($sorted | ForEach-Object { [string]$_['start'] })
[Array]::Sort($keys, $sorted)   # kein Sort-Object: das verpackt die Eintraege und stoert den Serializer
$data['events'] = $sorted
$data['updated'] = (Get-Date).ToString('yyyy-MM-ddTHH:mm')
# Eine Zeile pro Anlass, damit Aenderungen im Git-Diff lesbar bleiben
$json = $ser.Serialize($data)
$json = $json -replace '\},\{"venue"', "},`n{`"venue`""
[IO.File]::WriteAllText($path, $json, (New-Object Text.UTF8Encoding $false))
Write-Host "Anlaesse total: $($sorted.Count)"
