# Bildmerkmale pro Parkplatz-Ausschnitt (Mitte des Platzes, ca. 2 x 2 m) fuer die Besetzt/Frei-Erkennung.
# Aufruf: powershell -File tools\sat\features.ps1   ->  data\raw\sat\features.csv
param([double]$Mpp = 0.08, [double]$CoreM = 2.0)
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
public static class Feat {
  // Liefert: lumMean, lumStd, edgeMean, satMean, greenFrac, darkFrac, brightFrac, colorStd
  public static double[] Compute(string path, int core) {
    using (var bmp = new Bitmap(path)) {
      int w = bmp.Width, h = bmp.Height;
      var data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
      byte[] px = new byte[data.Stride * h];
      Marshal.Copy(data.Scan0, px, 0, px.Length);
      int stride = data.Stride;
      bmp.UnlockBits(data);
      Func<int,int,double> lum = (x, y) => { int i = y * stride + x * 3; return 0.114 * px[i] + 0.587 * px[i + 1] + 0.299 * px[i + 2]; };
      int x0 = w / 2 - core / 2, y0 = h / 2 - core / 2;
      double s = 0, s2 = 0, e = 0, sat = 0, green = 0, dark = 0, bright = 0, n = 0;
      double rs = 0, gs = 0, bs = 0, rs2 = 0, gs2 = 0, bs2 = 0;
      for (int y = y0; y < y0 + core; y++) for (int x = x0; x < x0 + core; x++) {
        int i = y * stride + x * 3; double b = px[i], g = px[i + 1], r = px[i + 2];
        double l = lum(x, y); s += l; s2 += l * l; n++;
        double mx = Math.Max(r, Math.Max(g, b)), mn = Math.Min(r, Math.Min(g, b));
        sat += mx > 0 ? (mx - mn) / mx : 0;
        if (g > r + 8 && g > b + 8) green++;
        if (l < 45) dark++;
        if (l > 200) bright++;
        rs += r; gs += g; bs += b; rs2 += r * r; gs2 += g * g; bs2 += b * b;
        if (x > 0 && y > 0 && x < w - 1 && y < h - 1) {
          double gx = lum(x + 1, y - 1) + 2 * lum(x + 1, y) + lum(x + 1, y + 1) - lum(x - 1, y - 1) - 2 * lum(x - 1, y) - lum(x - 1, y + 1);
          double gy = lum(x - 1, y + 1) + 2 * lum(x, y + 1) + lum(x + 1, y + 1) - lum(x - 1, y - 1) - 2 * lum(x, y - 1) - lum(x + 1, y - 1);
          e += Math.Sqrt(gx * gx + gy * gy);
        }
      }
      double mean = s / n;
      double cstd = Math.Sqrt(Math.Max(0, (rs2 / n - Math.Pow(rs / n, 2)) + (gs2 / n - Math.Pow(gs / n, 2)) + (bs2 / n - Math.Pow(bs / n, 2))));
      return new double[] { mean, Math.Sqrt(Math.Max(0, s2 / n - mean * mean)), e / n, sat / n, green / n, dark / n, bright / n, cstd };
    }
  }
}
'@ -ReferencedAssemblies System.Drawing
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$crops = Join-Path $root 'data\raw\sat\crops'
$core = [int]($CoreM / $Mpp)
$inv = [Globalization.CultureInfo]::InvariantCulture
$lines = New-Object System.Collections.Generic.List[string]
$lines.Add('layer,id,lumMean,lumStd,edge,sat,green,dark,bright,colorStd')
foreach ($ldir in Get-ChildItem $crops -Directory) {
  foreach ($f in Get-ChildItem $ldir.FullName -Filter *.png) {
    $v = [Feat]::Compute($f.FullName, $core)
    $lines.Add("$($ldir.Name),$($f.BaseName)," + (($v | % { $_.ToString('0.####', $inv) }) -join ','))
  }
}
[IO.File]::WriteAllLines((Join-Path $root 'data\raw\sat\features.csv'), $lines)
Write-Host "features.csv: $($lines.Count - 1) Ausschnitte"
