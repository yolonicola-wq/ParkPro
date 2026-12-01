# ParkPro Zürich

Plant die beste **Suchrunde** zu einem Parkplatz in Zürich: Du gibst dein Ziel ein, die App fährt
mit dir möglichst viele passende Parkplätze nahe am Ziel ab – mit Einbahnstrassen, ohne doppelte Wege.
Plan B und C sind die besten Parkhäuser in Gehdistanz, mit Live-Belegung.

## Starten (lokal)

Keine Installation nötig, nur Windows-PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File serve.ps1
```

Dann http://localhost:8080 öffnen.

Online geht es ohne Server, z.B. mit GitHub Pages: einfach alle Dateien ins Repo (ohne `data/raw/`).

## Wie die Suchrunde berechnet wird

`js/planner.js` – das Herzstück.

1. **Strassennetz** (OpenStreetMap) als gerichteter Graph: Kreuzungen = Knoten, Abschnitte = Kanten,
   Einbahnstrassen nur in erlaubter Richtung, **Abbiegeverbote** (~700 in Zürich, `no_*` und `only_*`)
   werden bei jedem Abbiegen geprüft. Wenden nur in Sackgassen.
2. **Parkplätze** (Stadt Zürich, ~46 000 einzeln) werden dem nächsten Strassenabschnitt zugeordnet.
   Gefiltert nach Zone, Parkdauer und max. Fussweg zum Ziel.
3. **Wahrscheinlichkeit:** Jeder Platz ist mit p frei (je nach Parkdruck). Ein Abschnitt mit n Plätzen
   bringt die Chance `1 − (1−p)^(n^0.7)` (Nachbarplätze sind korreliert).
4. **Ziel:** die Route, die die *erwartete Gesamtzeit* minimiert –
   Fahrzeit bis zum Fund + Einparken + Fussweg; wenn nichts frei war, Fahrt ins Parkhaus (Plan B).
   Bereits gesehene Abschnitte bringen nichts Neues, doppelt fahren kostet also nur Zeit (+ Strafe).
5. **Beam Search** über den Graphen (250 Kandidaten, bis 15 min Fahrt). Rechenzeit: < 10 ms.

## Navigation

`js/nav.js` – ParkPro navigiert selbst, ohne App-Wechsel:

- **Anfahrt** vom GPS-Standort zum Start der Runde über OSRM (routing.openstreetmap.de, kein Key)
- **Suchrunde** exakt wie geplant, Abbiegehinweise aus dem eigenen Graphen, Sprachansagen (abschaltbar)
- Vom Weg abgekommen → neue Route bzw. neue Runde (ohne bereits gefahrene Strassen)
- Runde fertig ohne Platz → **Erweiterte Runde** (+150 m Fussweg, nur neue Strassen) oder **Plan B** Parkhaus
- **Parkiert ✓** → Fussweg zum Ziel + Hinweis (Parkscheibe / Parkuhr)
- **Testfahrt**: simuliert die Fahrt am Schreibtisch (`?simspeed=8` für schneller)

## Daten

| Datei | Quelle | Aktualisieren |
|---|---|---|
| `data/parking.json` | Stadt Zürich, Dienstabteilung Verkehr – öffentlich zugängliche Parkplätze (WFS `oeffentlich_zugaengliche_Parkplaetze_DAV`, täglich nachgeführt; Längsparkierung → 1 Platz pro 5 m) | `tools\build-data.ps1 -Download` |
| `data/overrides.json` | Korrekturen mit Quelle, die noch nicht in OSM stehen (z.B. Abbiegeverbote Velovorzugsroute Flössergasse, 2026) | von Hand |
| `data/garages.json` | Stadt Zürich OGD – Parkhäuser | `tools\build-data.ps1 -Download` |
| `data/streets.json` | © OpenStreetMap (ODbL) via Overpass | `tools\build-streets.ps1 -Download` |
| `data/garage-heights.json` | OSM `maxheight` | `tools\build-streets.ps1 -Download` |
| `data/garage-info.json` | Tarife, Öffnungszeiten, Höhe der 34 PLS-Parkhäuser von pls-zh.ch | `tools\build-garage-info.ps1` |
| live | [PLS Zürich RSS](https://www.pls-zh.ch/plsFeed/rss) (CC-0) | automatisch alle 2 min |

Karte: [OpenFreeMap](https://openfreemap.org) (kein API-Key nötig). Adresssuche: Nominatim.

## Ideen / nächste Schritte

- Abbiegeverbote mit Zeitbedingung und über Wegstücke (via = way)
- Preise für die ~100 Parkhäuser ohne PLS-Anschluss
- Anfahrt vom eigenen Standort bis zum Startpunkt der Runde
- Live-Navigation in der App (Position folgen, nächste Abbiegung)
- Parkhaus-Bewertungen direkt in der App (Google Places API; heute: Link auf Google Maps mit Bewertungen & Fotos)
- Belegung der Strassenparkplätze: Sensoren, Crowdsourcing ("hier ist frei geworden"), Satellitenbilder
