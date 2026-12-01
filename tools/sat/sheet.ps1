# Kontaktbogen: viele Parkplatz-Ausschnitte in einem Bild (mit Nummer und Fadenkreuz auf dem Platzmittelpunkt).
# Aufruf: powershell -File tools\sat\sheet.ps1 -Layer ortho_w_2021 -Start 0 -Count 48 -Out bogen.png
param([string]$Layer = 'ortho_w_2021', [int]$Start = 0, [int]$Count = 48, [int]$Cols = 8, [int]$Cell = 120, [string]$Out = 'sheet.png', [string]$Ids = '')
Add-Type -AssemblyName System.Drawing
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dir = Join-Path $root "data\raw\sat\crops\$Layer"
$spots = Import-Csv (Join-Path $root 'data\raw\sat\spots.csv')
$predFile = Join-Path $root 'data\raw\sat\predictions.csv'
$pred = @{}
if (Test-Path $predFile) { foreach ($p in Import-Csv $predFile) { if ($p.layer -eq $Layer) { $pred[$p.id] = $p.status } } }
if ($Ids) { $sel = $Ids.Split(',') | % { $i = $_; $spots | ? { $_.id -eq $i } } } else { $sel = $spots | Select-Object -Skip $Start -First $Count }
$sel = @($sel)
$rows = [math]::Ceiling($sel.Count / $Cols)
$img = New-Object Drawing.Bitmap ($Cols * $Cell), ($rows * ($Cell + 16))
$g = [Drawing.Graphics]::FromImage($img)
$g.Clear([Drawing.Color]::Black)
$font = New-Object Drawing.Font 'Arial', 9
$pen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(160, 255, 0, 255)), 1
for ($i = 0; $i -lt $sel.Count; $i++) {
  $f = Join-Path $dir "$($sel[$i].id).png"
  $x = ($i % $Cols) * $Cell; $y = [math]::Floor($i / $Cols) * ($Cell + 16)
  if (Test-Path $f) {
    $c = [Drawing.Image]::FromFile($f)
    $g.DrawImage($c, $x, $y + 16, $Cell, $Cell)
    $c.Dispose()
    $m = $Cell / 2
    $g.DrawLine($pen, $x + $m - 8, $y + 16 + $m, $x + $m - 3, $y + 16 + $m); $g.DrawLine($pen, $x + $m + 3, $y + 16 + $m, $x + $m + 8, $y + 16 + $m)
    $g.DrawLine($pen, $x + $m, $y + 16 + $m - 8, $x + $m, $y + 16 + $m - 3); $g.DrawLine($pen, $x + $m, $y + 16 + $m + 3, $x + $m, $y + 16 + $m + 8)
  }
  $st = $pred[$sel[$i].id]
  $brush = switch ($st) { 'besetzt' { [Drawing.Brushes]::OrangeRed } 'frei' { [Drawing.Brushes]::LimeGreen } 'unklar' { [Drawing.Brushes]::Gray } default { [Drawing.Brushes]::White } }
  $g.DrawString("$($Start + $i) $(if ($st) { $st.ToUpper() } else { "#$($sel[$i].id)" })", $font, $brush, $x + 2, $y + 1)
}
$img.Save($Out, [Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $img.Dispose()
