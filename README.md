# Supercharge Standalone

Akkuschonendes Laden von **1 bis 4 E-Bikes** über schaltbare Steckdosen mit Leistungsmessung – als eigenständiger
kleiner Dienst, der über **Home Assistant** schaltet und misst. Gedacht für einen eigenen LXC-Container auf **Proxmox**
(läuft aber auf jedem Debian/Ubuntu mit Node.js 22).

*English summary: standalone version of [ioBroker.supercharge](https://github.com/vogi13/ioBroker.supercharge). Charges up to
four e-bikes to a target state of charge, estimated from the charging power and each bike's recorded CC/CV charge curve.
Plugs are read and switched through the Home Assistant WebSocket API.*

## Was Supercharge kann

- **Ladestand schätzen ohne Verbindung zum Akku:** aus Ladeleistung und ihrer Tendenz (steigende CC- bzw. fallende CV-Flanke)
  mit der einmal aufgezeichneten Ladekurve des Rads. Optional fragt die App beim Start nach dem Akkustand laut Display –
  dann wird über die geladene Energie gerechnet und das Ziel noch genauer getroffen.
- **Ladeziel:** Lagerung (60 %), Alltag (80 %) oder Tour (100 %); die ersten beiden Werte sind einstellbar.
- **100 % mit Fertig-Uhrzeit:** lädt sofort bis 80 %, pausiert und lädt so weiter, dass der Akku kurz vor der Uhrzeit voll ist.
- **Sommer- und Winterkurve** je Rad, Umschaltung über einen Temperatursensor aus Home Assistant.
- **Fortsetzen nach Neustart** des Containers oder von Home Assistant.
- **Sicherheit:** Abbruch, wenn kein Akku angesteckt ist; Sicherheitsabschaltung nach einstellbarer Ladezeit.
- **Web-App** für Handy, Tablet und PC (einfache und erweiterte Ansicht) mit Einrichtungsseite – keine Konfigurationsdateien.
- **In Home Assistant:** Sensoren für Ladestand, Status, Restzeit … und das Ereignis `supercharge_ladung_beendet` für Automationen.

Die Ladelogik ist identisch mit der des ioBroker-Adapters (`src/rad.js`, `src/planung.js`).

## So hängt alles zusammen

```
 Handy / PC ──http:8095──▶  Supercharge (LXC)  ──WebSocket──▶  Home Assistant  ──▶  Shelly-Steckdosen
                            /var/lib/supercharge                (Shelly-Integration)
```

Supercharge braucht **keinen MQTT-Broker** und keine Add-ons; Home Assistant kann als VM, Container oder auf eigener Hardware laufen.

## Voraussetzungen

- Proxmox VE (oder ein anderer Debian-/Ubuntu-Rechner)
- Home Assistant mit den Steckdosen – bei Shelly Gen3 über die mitgelieferte **Shelly-Integration**. Je Rad werden zwei Entitäten
  gebraucht: der Schalter (`switch.…`) und die Leistung in Watt (`sensor.…_power`).
- Ein langlebiger Zugangstoken aus Home Assistant (siehe Schritt 3)

## Installation

### 1. Container in Proxmox anlegen

Im Proxmox-Web-UI: **Create CT**

| Einstellung | Wert |
|---|---|
| Template | Debian 12 (oder 13) Standard |
| Unprivileged container | ja (Standard) |
| Kerne / RAM / Swap | 1 / 512 MB / 512 MB |
| Disk | 4 GB |
| Netzwerk | vmbr0, DHCP oder feste IP – am besten feste IP bzw. DHCP-Reservierung |
| Optionen → „Start at boot“ | ja |

Oder auf der Proxmox-Shell (ID, Speicher und Netz anpassen):

```bash
pveam update && pveam available | grep debian-12          # Namen des aktuellen Templates ermitteln
pveam download local debian-12-standard_<VERSION>_amd64.tar.zst
pct create 120 local:vztmpl/debian-12-standard_<VERSION>_amd64.tar.zst \
  --hostname supercharge --cores 1 --memory 512 --swap 512 --rootfs local-lvm:4 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp --unprivileged 1 --features nesting=1 --onboot 1
pct start 120
```

### 2. Supercharge installieren

In der Konsole des Containers (als root):

```bash
apt update && apt install -y curl
curl -fsSL https://raw.githubusercontent.com/vogi13/supercharge-standalone/main/install.sh | bash
```

Das Skript installiert Node.js 22, legt den Benutzer `supercharge` an, lädt Supercharge nach `/opt/supercharge` und richtet den
Dienst `supercharge` ein. Am Ende zeigt es die Adresse der App.

**Update:** denselben Befehl erneut ausführen. Einstellungen, Ladekurven und Statistik bleiben erhalten.

### 3. Zugangstoken in Home Assistant erstellen

Home Assistant → unten links auf den eigenen Namen → Reiter **Sicherheit** → ganz unten **Langlebige Zugangstokens** →
**Token erstellen**, Name z. B. „Supercharge“. Den Token gleich kopieren – er wird nur einmal angezeigt.

### 4. Einrichten

Im Browser **`http://<IP-des-Containers>:8095/einrichtung`** öffnen (oder in der App: Zahnrad → *Einrichtung öffnen*):

| Reiter | Inhalt |
|---|---|
| Home Assistant | Adresse (z. B. `http://192.168.178.20:8123`), Token, „Verbindung testen“, Sensoren an Home Assistant melden ein/aus |
| Räder | 1–4 Räder: Name, Farbe, Nummer, Schalter- und Leistungs-Entität (werden nach dem Test vorgeschlagen), Akkustand beim Start abfragen |
| Laden | Temperatursensor und Umschalttemperatur, Abschalt-Schwelle, Sicherheitsabschaltung, Pause/Puffer bei 100 %, Ladeziele |
| Backup | Zeitfenster aussparen (nur nötig, wenn Home Assistant oder der Container regelmäßig angehalten wird) |
| App | Port (Standard 8095), IP, optionales App-Passwort |
| Protokoll | die letzten Meldungen von Supercharge |

„Speichern“ startet Supercharge neu; laufende Ladungen werden fortgesetzt.

### 5. Ladekurve aufzeichnen

Vor dem ersten Laden für **jedes Rad einmal die Ladekurve aufzeichnen** (App → Zahnrad → Ladekurven): Akku möglichst leer fahren,
Stand vom Fahrrad-Display eintragen, „Sommerkurve“ oder „Winterkurve“ wählen, Aufzeichnung starten und bis zum Ende laden lassen.
Immer mit dem eigenen Ladegerät des Rads.

## Die App

**`http://<IP-des-Containers>:8095/`** – auf dem Handy über „Zum Home-Bildschirm“ als Symbol ablegen. Ist ein App-Passwort gesetzt,
wird es einmal unter Zahnrad → „App-Passwort“ eingegeben.

In Home Assistant lässt sich die App als eigenes Dashboard einbinden: *Einstellungen → Dashboards → Dashboard hinzufügen →
Webseite* und die Adresse der App eintragen.

## Home Assistant

### Entitäten

Mit „Ladestand und Status an Home Assistant melden“ (Standard: ein) legt Supercharge je Rad an (`N` = Nummer des Rads):

| Entität | Inhalt |
|---|---|
| `sensor.supercharge_radN_ladestand` | geschätzter Ladestand in % |
| `sensor.supercharge_radN_ziel` | Ladeziel in % |
| `sensor.supercharge_radN_restzeit` | geschätzte Ladezeit bis zum Ziel in min |
| `sensor.supercharge_radN_phase` | `laden`, `pause`, `leer` (Ladegerät fertig) oder `bereit` |
| `sensor.supercharge_radN_status` | Statustext wie in der App |
| `binary_sensor.supercharge_radN_laedt` | `on`, solange ein Vorgang läuft (auch in der Pause) |

Diese Entitäten werden über die REST-API gesetzt; sie haben keine eindeutige ID (in der Oberfläche nicht umbenennbar) und sind
nach einem Neustart von Home Assistant kurz leer, bis Supercharge sich neu verbunden hat (wenige Sekunden).

### Ereignis „Ladung beendet“

Am Ende jedes Vorgangs (Ziel erreicht, voll, abgebrochen, Sicherheitsabschaltung, Aufzeichnung fertig) sendet Supercharge das
Ereignis **`supercharge_ladung_beendet`** mit `rad`, `name`, `status`, `soc` und `ziel`. Beispiel für eine Push-Nachricht:

```yaml
alias: E-Bike fertig geladen
triggers:
  - trigger: event
    event_type: supercharge_ladung_beendet
actions:
  - action: notify.mobile_app_mein_handy
    data:
      title: "🔋 {{ trigger.event.data.name }}"
      message: "{{ trigger.event.data.status }}"
```

### Starten aus Home Assistant

Über die Schnittstelle der App, z. B. als `rest_command` in der `configuration.yaml`:

```yaml
rest_command:
  supercharge_rad1_starten:
    url: "http://192.168.178.30:8095/api/set"
    method: POST
    content_type: "application/json"
    payload: '{"key":"rad1.Start","value":true}'
    # mit App-Passwort zusätzlich:
    # headers:
    #   Authorization: "Bearer MEIN-APP-PASSWORT"
```

Ebenso `rad1.Abbruch`, `rad1.JetztVoll` (Pause beenden), `rad1.ZielSOC` (Zahl) und `rad1.FertigBis` (`"HH:MM"`).

## Schnittstelle

| Aufruf | Bedeutung |
|---|---|
| `GET /api/zustand` | Konfiguration, alle Werte, Verbindung zu Home Assistant |
| `POST /api/set` `{"key":"rad1.ZielSOC","value":80}` | Ziel, Fertig-Uhrzeit, Modus, Startwert, Hinweis und die Knöpfe `Start`, `Abbruch`, `JetztVoll` |
| `GET/POST /api/konfig` | Einstellungen lesen/speichern (der Token wird nie ausgeliefert) |
| `GET /api/log` | letzte Meldungen |

Mit App-Passwort: Kopfzeile `Authorization: Bearer <Passwort>`.

## Daten, Backup

Alles liegt in **`/var/lib/supercharge`**: `config.json` (Einstellungen inkl. Token, nur für den Dienst lesbar) und
`zustand.json` (Ladekurven, Statistik, laufende Sitzung). Ein Proxmox-Backup des Containers im Modus **Snapshot** sichert alles im
laufenden Betrieb – das Backup-Zeitfenster in Supercharge bleibt dann ausgeschaltet.

## Hilfe bei Problemen

| Problem | Lösung |
|---|---|
| Protokoll ansehen | Einrichtung → Protokoll, oder im Container `journalctl -u supercharge -f` |
| „Zugangstoken ungültig“ | neuen Token in Home Assistant erstellen und in der Einrichtung eintragen |
| „… liefert noch keinen Wert“ | Entitäts-ID prüfen (Home Assistant → Einstellungen → Entitäten), Steckdose erreichbar? |
| App nicht erreichbar | `systemctl status supercharge`; Port in `/var/lib/supercharge/config.json` (`app.port`) |
| Dienst neu starten | `systemctl restart supercharge` |

Ist Home Assistant kurz weg, läuft eine Ladung weiter (die Steckdose bleibt, wie sie ist); Supercharge verbindet sich automatisch
neu und holt Schaltbefehle nach, die in der Zwischenzeit nicht ankamen.

## Entwicklung

```bash
npm install
npm test                                   # Ladelogik-Simulation + Test gegen ein nachgebautes Home Assistant
node test/fake-ha.js 18123 &               # Fake-Home-Assistant (Token: geheimer-token)
SUPERCHARGE_DATEN=./data node index.js     # App unter http://localhost:8095/
```

## Changelog

### 1.0.0 (2026-12-28)
- Erste Version: eigenständiger Dienst mit der Ladelogik von ioBroker.supercharge 1.1.0, Anbindung über die WebSocket-API von
  Home Assistant, Einrichtungsseite in der App, Sensoren und Ereignis in Home Assistant, Installationsskript für Debian-LXC

## License

MIT License – Copyright (c) 2026 Andreas Voigtländer
