# Uebernimmt in der App gemeldete Fahrverbote (GitHub-Issues mit Label "fahrverbot") nach data/overrides.json "blocked".
# Nur Meldungen des Repo-Besitzers zaehlen (sonst koennte jeder Strassen fuer alle sperren).
# Die uebernommenen Issue-Nummern stehen danach in reports-done.txt (der Workflow schliesst sie nach dem Push).
# Aufruf (braucht gh + GH_TOKEN): powershell -ExecutionPolicy Bypass -File tools\apply-reports.ps1 -Owner <login>
# Nur ASCII in dieser Datei (Windows PowerShell 5 liest UTF-8 ohne BOM als Windows-1252).
param([Parameter(Mandatory = $true)][string]$Owner)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$ovPath = Join-Path $root 'data\overrides.json'
$donePath = Join-Path $root 'reports-done.txt'

# Label anlegen, falls es noch fehlt (sonst ignoriert GitHub es beim Melden)
try { gh label create fahrverbot --color d97706 --description "In der App gemeldetes Fahrverbot" --force 2>&1 | Out-Null } catch { Write-Host "Label: $($_.Exception.Message)" }
$json = gh issue list --label fahrverbot --state open --json 'number,body,author' --limit 100
if ($LASTEXITCODE -ne 0) { throw 'gh issue list fehlgeschlagen' }
Add-Type -AssemblyName System.Web.Extensions
$ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
# Nicht ConvertFrom-Json: PowerShell 5 zaehlt eine JSON-Liste sonst als ein Element
$issues = @($ser.DeserializeObject((@($json) -join "`n")))
$ov = $ser.DeserializeObject([IO.File]::ReadAllText($ovPath, [Text.Encoding]::UTF8))
$blocked = New-Object System.Collections.ArrayList
if ($ov.ContainsKey('blocked')) { foreach ($b in $ov['blocked']) { [void]$blocked.Add($b) } }

$done = New-Object System.Collections.ArrayList
foreach ($i in $issues) {
  if ($i['author']['login'] -ne $Owner) { Write-Host "Issue $($i['number']): nicht vom Besitzer, ignoriert"; continue }
  if ($i['body'] -notmatch 'parkpro-block:\s*(\{[^\r\n]*\})') { Write-Host "Issue $($i['number']): keine Daten"; continue }
  $b = $ser.DeserializeObject($Matches[1])
  $lon = [double]$b['lon']; $lat = [double]$b['lat']
  if ($lon -lt 8.4 -or $lon -gt 8.7 -or $lat -lt 47.3 -or $lat -gt 47.46) { Write-Host "Issue $($i['number']): ausserhalb Zuerich"; continue }
  $dup = $blocked | Where-Object { $_['name'] -eq $b['name'] -and [math]::Abs([double]$_['lon'] - $lon) -lt 0.0001 -and [math]::Abs([double]$_['lat'] - $lat) -lt 0.0001 }
  if (-not $dup) {
    $entry = New-Object 'System.Collections.Generic.Dictionary[string,object]'
    $entry['name'] = [string]$b['name']; $entry['lon'] = $lon; $entry['lat'] = $lat
    $entry['since'] = (Get-Date).ToString('yyyy-MM-dd'); $entry['issue'] = $i['number']
    [void]$blocked.Add($entry)
  }
  [void]$done.Add($i['number'])
  Write-Host "Issue $($i['number']): $($b['name']) gesperrt"
}
# Nur schreiben, wenn es Neues gibt: die Datei wird auch von Hand gepflegt und soll lesbar formatiert bleiben
if ($done.Count -eq 0) { [IO.File]::WriteAllText($donePath, ''); Write-Host "Keine neuen Meldungen, overrides.json unveraendert"; exit 0 }
# Nur den Abschnitt "blocked" ersetzen (eine Zeile pro Sperre), der Rest der Datei bleibt wie von Hand formatiert
$lines = @($blocked | ForEach-Object { '    ' + $ser.Serialize($_) }) -join ",`n"
$section = if ($lines) { "`"blocked`": [`n$lines`n  ]" } else { '"blocked": []' }
$text = [IO.File]::ReadAllText($ovPath, [Text.Encoding]::UTF8)
$rx = '"blocked"\s*:\s*\[[^\]]*\]'
if ($text -match $rx) { $text = $text -replace $rx, $section.Replace('$', '$$') }
else { $text = $text -replace '\s*\}\s*$', (",`n  " + $section.Replace('$', '$$') + "`n}`n") }
[IO.File]::WriteAllText($ovPath, $text, (New-Object Text.UTF8Encoding $false))
[IO.File]::WriteAllText($donePath, ($done -join ' '))
Write-Host "Gemeldete Fahrverbote: $($blocked.Count) total, $($done.Count) neu uebernommen"
