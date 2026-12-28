'use strict';
/**
 * Supercharge Standalone – Kern. Entspricht main.js des ioBroker-Adapters:
 *  - statt ioBroker-Datenpunkten ein Speicher (zustand.json),
 *  - statt fremder Datenpunkte Entitäten von Home Assistant (WebSocket-API),
 *  - Einstellungen aus config.json (Einrichtungsseite der App).
 * Die Ladelogik (rad.js, planung.js) ist unverändert die des Adapters.
 */
const { Rad, DP_RAD, BUTTONS } = require('./rad');
const { planung } = require('./planung');
const { webserver } = require('./webserver');
const { homeAssistant, haTesten } = require('./ha');
const { speicher } = require('./speicher');
const VERSION = require('../package.json').version;

const MAX_RAEDER = 4;
const SCHALT_SPERRE_MS = 20000;   // so lange nach eigenem Schalten abweichende Rückmeldungen ignorieren
const WARTEN_AUF_HA_MS = 20000;   // beim Start so lange auf die ersten Zustände warten
const GESPERRT_BEIM_LADEN = ['ZielSOC', 'FertigBis', 'Modus', 'StartSOCManuell'];
const GESPERRT_BEI_AUFZ = ['ZielSOC', 'FertigBis', 'AufzArt', 'StartSOCAufz', 'Kurve', 'KurveWinter', 'Modus'];
const FARBEN = ['blau', 'orange', 'gruen', 'lila'];
const DP_GEMEINSAM = {
    Statistik: { def: '[]', type: 'string' },
    Temperatur: { def: null, type: 'number' },
};
const EREIGNIS_ENDE = 'supercharge_ladung_beendet';

const zahl = (v, def, min, max) => { const n = Number(v); return v !== '' && v !== null && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const text = v => String(v ?? '').trim();

/** Einstellungen bereinigen – gleiche Grenzen wie im Adapter */
function konfigNormalisieren(k = {}) {
    const ha = k.ha || {}, l = k.laden || {}, b = k.backup || {}, a = k.app || {};
    const raeder = [], belegt = new Set();
    for (const z of Array.isArray(k.raeder) ? k.raeder : []) {
        const slot = parseInt(z.slot, 10);
        if (!(slot >= 1 && slot <= MAX_RAEDER) || belegt.has(slot)) continue;
        belegt.add(slot);
        raeder.push({ slot, name: text(z.name).slice(0, 30), farbe: FARBEN.includes(z.farbe) ? z.farbe : FARBEN[slot - 1],
            schalter: text(z.schalter), leistung: text(z.leistung), startAbfrage: z.startAbfrage !== false });
    }
    raeder.sort((x, y) => x.slot - y.slot);
    const tage = Array.isArray(b.tage) && b.tage.length === 7 ? b.tage.map(x => x !== false) : [true, true, true, true, true, true, true];
    return {
        ha: { url: text(ha.url), token: text(ha.token), sensoren: ha.sensoren !== false },
        raeder,
        laden: {
            tempEntity: text(l.tempEntity), tempSchwelle: zahl(l.tempSchwelle, 12, -20, 40), tempMaxAlterH: zahl(l.tempMaxAlterH, 0, 0, 48),
            minLeistung: zahl(l.minLeistung, 3, 0, 50), maxLadezeitH: zahl(l.maxLadezeitH, 12, 1, 24), sitzungMaxMin: zahl(l.sitzungMaxMin, 60, 5, 1440),
            parkSoc: zahl(l.parkSoc, 80, 50, 95), pufferMin: zahl(l.pufferMin, 20, 0, 180), minPauseMin: zahl(l.minPauseMin, 15, 0, 180),
            zielLagerung: zahl(l.zielLagerung, 60, 20, 95), zielAlltag: zahl(l.zielAlltag, 80, 20, 99),
        },
        backup: {
            aktiv: !!b.aktiv, start: /^\d{1,2}:\d{2}$/.test(text(b.start)) ? text(b.start) : '04:30',
            dauer: zahl(b.dauer, 10, 0, 240), vorher: zahl(b.vorher, 5, 0, 120), nachher: zahl(b.nachher, 10, 0, 120), tage,
        },
        app: { port: Math.round(zahl(a.port, 8095, 1, 65535)), bind: text(a.bind) || '0.0.0.0', passwort: String(a.passwort ?? '') },
    };
}

class Supercharge {
    /**
     * @param {object} p  { ordner, log, port? (überschreibt die Einstellung), neustart() }
     */
    constructor(p) {
        this.p = p;
        this.log = p.log;
        this.daten = speicher(p.ordner, p.log);
        this.fremd = new Map();      // Entität -> Wert (Schalter: true/false, Leistung: W)
        this.zuordnung = new Map();  // Entität -> [{ rad, art }]
        this.befehle = new Map();    // zuletzt selbst geschaltet: Entität -> { val, ts }
        this.nachholen = new Map();  // Schaltbefehle, die nicht ankamen: Entität -> val
        this.raeder = [];
        this.timer = new Set();
        this.bereit = false;
        this.ha = null;
        this.server = null;
        this.temp = { id: '', val: null, ts: 0, maxAlterMs: 0 };
        this.sensorTimer = new Map();
    }

    // ---------------- Start ----------------
    async start() {
        this.konfig = konfigNormalisieren(this.daten.konfigLesen() || {});
        const k = this.konfig;
        const raeder = k.raeder.filter(r => r.name && r.schalter && r.leistung).map(r => ({ ...r, id: `rad${r.slot}` }));
        for (const r of k.raeder) if (!(r.name && r.schalter && r.leistung)) this.log.warn(`Rad ${r.slot}: Name, Schalter und Leistung müssen ausgefüllt sein – übersprungen`);
        this.temp.id = k.laden.tempEntity;
        this.temp.maxAlterMs = k.laden.tempMaxAlterH * 3600e3;
        const opt = this.optionen();

        // Vorgabewerte wie bei den Datenpunkten des Adapters
        const vorgaben = Object.fromEntries(Object.entries(DP_GEMEINSAM).map(([x, d]) => [x, d.def]));
        for (const r of raeder) for (const [x, d] of Object.entries(DP_RAD)) vorgaben[`${r.id}.${x}`] = d.def;
        for (const [rel, def] of Object.entries(vorgaben)) if (this.daten.get(rel) === undefined || this.daten.get(rel) === null) this.daten.set(rel, def);
        for (const b of BUTTONS) for (const r of raeder) this.daten.set(`${r.id}.${b}`, false);

        this.konfigTxt = JSON.stringify({
            version: VERSION,
            standalone: true,
            einrichtung: !raeder.length || !k.ha.url || !k.ha.token,
            raeder: raeder.map(r => ({ id: r.id, name: r.name, farbe: r.farbe, startAbfrage: r.startAbfrage })),
            ziele: opt.ziele, park: opt.parkSoc, puffer: opt.pufferMin, minPause: opt.minPauseMin,
            backup: opt.backup,
            temp: { aktiv: !!this.temp.id, schwelle: opt.tempSchwelle },
        });

        await this.webserverStarten();

        const env = this.env();
        for (const cfg of raeder) {
            const rad = Rad(env, cfg, opt);
            this.raeder.push(rad);
            for (const [eid, art] of [[cfg.schalter, 'schalter'], [cfg.leistung, 'leistung']]) {
                if (!this.zuordnung.has(eid)) this.zuordnung.set(eid, []);
                this.zuordnung.get(eid).push({ rad, art });
            }
        }

        if (!k.ha.url || !k.ha.token) {
            this.log.warn('Home Assistant ist noch nicht eingerichtet – bitte in der App unter Zahnrad → Einrichtung Adresse und Zugangstoken eintragen');
            return;
        }
        if (!raeder.length) this.log.warn('Noch kein Rad eingerichtet – bitte in der App unter Zahnrad → Einrichtung Räder eintragen');

        const entitaeten = [...this.zuordnung.keys(), ...(this.temp.id ? [this.temp.id] : [])];
        let ersteVerbindung = true;
        this.ha = homeAssistant({
            url: k.ha.url, token: k.ha.token, entitaeten, log: this.log,
            onZustand: (eid, s, attrs, t) => this.haZustand(eid, s, attrs, t),
            onVerbunden: () => {
                // subscribe_entities liefert die aktuellen Zustände sofort – kurz warten, dann weiter
                this.spaeter(() => {
                    if (ersteVerbindung) { ersteVerbindung = false; this.raederStarten(); }
                    this.nachholenSenden();
                    this.alleSensorenMelden();
                }, 1500);
            },
        });
        this.ha.starten();
        // Home Assistant nicht erreichbar: trotzdem starten (laufende Ladungen fortsetzen, Schaltbefehle werden nachgeholt)
        this.spaeter(() => {
            if (ersteVerbindung) {
                ersteVerbindung = false;
                this.log.warn('Home Assistant beim Start nicht erreichbar – Supercharge startet trotzdem und verbindet sich, sobald es geht');
                this.raederStarten();
            }
        }, WARTEN_AUF_HA_MS);
        if (this.temp.id) this.intervall(() => this.temperaturVeroeffentlichen(), 10 * 60000);
    }

    raederStarten() {
        if (this.bereit || this.gestoppt) return;
        for (const rad of this.raeder) {
            if (!this.fremd.has(rad.cfg.leistung)) this.log.warn(`${rad.name}: ${rad.cfg.leistung} liefert noch keinen Wert – Entität richtig, Steckdose erreichbar?`);
            if (!this.fremd.has(rad.cfg.schalter)) this.log.warn(`${rad.name}: ${rad.cfg.schalter} liefert noch keinen Wert – Entität richtig, Steckdose erreichbar?`);
            rad.leistungGeaendert(this.fremd.get(rad.cfg.leistung));
            rad.init();
        }
        this.temperaturVeroeffentlichen();
        this.bereit = true;
        if (this.raeder.length) this.log.info(`Supercharge ${VERSION} bereit: ${this.raeder.map(r => r.name).join(', ')}${this.konfig.backup.aktiv ? ` · Backup ${this.konfig.backup.start} (${this.konfig.backup.dauer} min) wird ausgespart` : ''}`);
    }

    optionen() {
        const l = this.konfig.laden, b = this.konfig.backup;
        const backup = { ...b };
        return {
            minLeistung: l.minLeistung,
            maxLadezeitMin: Math.round(l.maxLadezeitH * 60),
            sitzungMaxMin: l.sitzungMaxMin,
            parkSoc: l.parkSoc, pufferMin: l.pufferMin, minPauseMin: l.minPauseMin,
            ziele: { lagerung: l.zielLagerung, alltag: l.zielAlltag },
            backup, plan: planung(backup),
            tempSchwelle: l.tempSchwelle,
            temperatur: () => this.temperatur(),
        };
    }

    // ---------------- Zeitgeber (werden beim Stoppen alle beendet) ----------------
    spaeter(f, ms) { const h = setTimeout(() => { this.timer.delete(h); f(); }, ms); this.timer.add(h); return h; }
    intervall(f, ms) { const h = setInterval(f, ms); this.timer.add(h); return h; }

    // ---------------- Schnittstelle für die Ladelogik ----------------
    set(rel, val) {
        const vorher = this.daten.get(rel);
        this.daten.set(rel, val);
        const [radId, key] = rel.split('.');
        if (key && this.ha && this.konfig.ha.sensoren && SENSOREN[key]) this.sensorMelden(radId);
        if (key === 'Laeuft' && vorher === true && val === false) {
            // Status wird in der Ladelogik erst nach Laeuft gesetzt – deshalb einen Takt warten
            setImmediate(() => this.endeMelden(radId));
        }
    }
    env() {
        return {
            get: rel => this.daten.get(rel),
            set: (rel, v) => this.set(rel, v),
            getF: eid => this.fremd.get(eid),
            setF: (eid, v) => this.schalten(eid, !!v),
            log: { info: t => this.log.info(t), warn: t => this.log.warn(t) },
            setInterval: (f, ms) => this.intervall(f, ms),
            clearInterval: h => { clearInterval(h); this.timer.delete(h); },
            setTimeout: (f, ms) => this.spaeter(f, ms),
            clearTimeout: h => { clearTimeout(h); this.timer.delete(h); },
        };
    }
    schalten(eid, an) {
        this.fremd.set(eid, an);
        this.befehle.set(eid, { val: an, ts: Date.now() });
        this.nachholen.delete(eid);
        if (!this.ha) return;
        this.ha.schalten(eid, an).catch(e => {
            this.log.warn(`${eid} ${an ? 'einschalten' : 'ausschalten'} fehlgeschlagen: ${e.message} – wird nach dem Verbinden nachgeholt`);
            this.nachholen.set(eid, an);
        });
    }
    nachholenSenden() {
        for (const [eid, an] of this.nachholen) {
            const ist = this.ha && this.ha.zustand(eid);
            if (ist && (ist.s === 'on') === an) { this.nachholen.delete(eid); continue; }
            this.log.info(`${eid}: Schaltbefehl ${an ? 'EIN' : 'AUS'} wird nachgeholt`);
            this.schalten(eid, an);
        }
    }

    // ---------------- Zustände aus Home Assistant ----------------
    haZustand(eid, s, attrs, t) {
        if (this.temp.id && eid === this.temp.id) {
            const v = parseFloat(String(s).replace(',', '.'));
            if (Number.isFinite(v)) {
                this.temp.val = String(attrs.unit_of_measurement || '').includes('F') ? (v - 32) / 1.8 : v;
                this.temp.ts = Date.now();
            } else this.temp.val = null;   // unavailable / unknown
            if (this.bereit) this.temperaturVeroeffentlichen();
        }
        const ziele = this.zuordnung.get(eid);
        if (!ziele) return;
        for (const art of new Set(ziele.map(z => z.art))) {
            if (art === 'leistung') {
                let w = parseFloat(s);
                if (!Number.isFinite(w)) continue;   // unavailable: letzten Wert behalten (wie ioBroker)
                if (String(attrs.unit_of_measurement || '') === 'kW') w *= 1000;
                this.fremd.set(eid, w);
                if (this.bereit) for (const z of ziele) if (z.art === 'leistung') z.rad.leistungGeaendert(w);
            } else {
                if (s !== 'on' && s !== 'off') continue;
                const istAn = s === 'on';
                const vorher = this.fremd.get(eid);
                // Kurz nach eigenem Schalten melden Shellys manchmal noch den alten Zustand – ignorieren
                const cmd = this.befehle.get(eid);
                if (cmd && Date.now() - cmd.ts < SCHALT_SPERRE_MS && istAn !== cmd.val) continue;
                this.fremd.set(eid, istAn);
                if (this.bereit && vorher !== undefined && vorher !== istAn) {
                    for (const z of ziele) if (z.art === 'schalter') z.rad.schalterGeaendert(istAn);
                }
            }
        }
    }

    // ---------------- Temperatur ----------------
    temperatur() {
        if (!this.temp.id || this.temp.val === null || !Number.isFinite(this.temp.val)) return null;
        if (this.temp.maxAlterMs && Date.now() - this.temp.ts > this.temp.maxAlterMs) return null;
        return Math.round(this.temp.val * 10) / 10;
    }
    temperaturVeroeffentlichen() {
        const t = this.temperatur();
        if (this.daten.get('Temperatur') !== t) this.set('Temperatur', t);
    }

    // ---------------- Meldungen an Home Assistant ----------------
    sensorMelden(radId) {
        clearTimeout(this.sensorTimer.get(radId));
        this.sensorTimer.set(radId, setTimeout(() => {
            this.sensorTimer.delete(radId);
            const rad = this.raeder.find(r => r.id === radId);
            if (!rad || !this.ha || !this.ha.verbunden()) return;
            for (const [key, d] of Object.entries(SENSOREN)) {
                const v = this.daten.get(`${radId}.${key}`);
                const eid = `${d.domain}.supercharge_${radId}_${d.name}`;
                this.ha.sensorSetzen(eid, d.wert(v), { friendly_name: `${rad.name} ${d.titel}`, icon: d.icon, ...d.attr })
                    .catch(e => this.log.warn(`${eid} konnte nicht gemeldet werden: ${e.message}`));
            }
        }, 1000));
    }
    alleSensorenMelden() { if (this.konfig.ha.sensoren) for (const r of this.raeder) this.sensorMelden(r.id); }
    endeMelden(radId) {
        const rad = this.raeder.find(r => r.id === radId);
        if (!rad || !this.ha) return;
        const daten = {
            rad: radId, name: rad.name,
            status: this.daten.get(`${radId}.Status`) || '',
            soc: this.daten.get(`${radId}.SOC`), ziel: this.daten.get(`${radId}.ZielSOC`),
        };
        this.ha.ereignis(EREIGNIS_ENDE, daten).catch(e => this.log.warn(`Ereignis ${EREIGNIS_ENDE} nicht gesendet: ${e.message}`));
    }

    // ---------------- App ----------------
    async webserverStarten() {
        const a = this.konfig.app;
        const port = this.p.port || a.port;
        this.server = webserver({
            bind: a.bind, port, passwort: a.passwort,
            zustand: () => this.appZustand(),
            setzen: (key, value) => this.appSetzen(key, value),
            verbindung: () => ({ quelle: 'eigen', standalone: true, passwort: !!a.passwort }),
            api: (pfad, methode, koerper) => this.appApi(pfad, methode, koerper),
            log: this.log,
        });
        await this.server.starten();
    }
    appZustand() {
        const states = { Statistik: this.daten.get('Statistik') ?? '[]', Temperatur: this.daten.get('Temperatur') ?? null };
        for (const rad of this.raeder) for (const x of Object.keys(DP_RAD)) if (x !== 'Sitzung') states[`${rad.id}.${x}`] = this.daten.get(`${rad.id}.${x}`) ?? null;
        return { konfig: this.konfigTxt, states, ha: this.haInfo() };
    }
    haInfo() {
        if (!this.ha) return { verbunden: false, fehler: 'nicht eingerichtet' };
        return { verbunden: this.ha.verbunden(), fehler: this.ha.verbunden() ? '' : this.ha.fehler() };
    }
    appSetzen(key, value) {
        const [radId, x] = key.split('.');
        if (!this.raeder.some(r => r.id === radId) || !DP_RAD[x]) return 'Unbekannter Datenpunkt';
        if (DP_RAD[x].write === false) return 'Nur lesbar';
        if (!this.bereit) return 'Supercharge startet noch – bitte gleich noch einmal';
        if (this.befehl(key, value) === false) return 'Während des Ladevorgangs gesperrt';
        return true;
    }
    /** wie im Adapter: Schreibzugriff von außen */
    befehl(rel, v) {
        const [radId, key] = rel.split('.');
        const rad = this.raeder.find(r => r.id === radId);
        if (!rad) return;
        if (BUTTONS.includes(key)) {
            this.set(rel, false);
            if (v === true || v === 'true' || v === 1 || v === '1') rad.befehl(key);
            return;
        }
        const d = DP_RAD[key];
        if (!d || d.write === false) return;
        if ((GESPERRT_BEI_AUFZ.includes(key) && rad.zeichnetAuf()) || (GESPERRT_BEIM_LADEN.includes(key) && rad.laeuft())) {
            this.log.info(`${rad.name}: ${key} kann während ${rad.zeichnetAuf() ? 'der Aufzeichnung' : 'des Ladevorgangs'} nicht geändert werden`);
            return false;
        }
        let wert = v;
        if (d.type === 'number') { wert = Number(v); if (!Number.isFinite(wert)) return; if (d.min !== undefined) wert = Math.max(d.min, wert); if (d.max !== undefined) wert = Math.min(d.max, wert); }
        else if (d.type === 'boolean') wert = v === true || v === 'true' || v === 1 || v === '1';
        else wert = v === null || v === undefined ? '' : String(v);
        this.set(rel, wert);
    }

    /** zusätzliche Schnittstellen für die Einrichtungsseite */
    async appApi(pfad, methode, koerper) {
        if (pfad === '/api/konfig' && methode === 'GET') {
            const k = JSON.parse(JSON.stringify(this.konfig));
            k.ha.tokenGesetzt = !!k.ha.token; delete k.ha.token;
            k.app.passwortGesetzt = !!k.app.passwort; delete k.app.passwort;
            return { body: { konfig: k, version: VERSION, ordner: this.daten.ordner, ha: this.haInfo(),
                laeuft: this.raeder.filter(r => r.laeuft()).map(r => r.name) } };
        }
        if (pfad === '/api/konfig' && methode === 'POST') {
            let neu; try { neu = JSON.parse(await koerper()); } catch (e) { return { code: 400, body: { fehler: 'Ungültige Anfrage' } }; }
            if (!neu || typeof neu !== 'object') return { code: 400, body: { fehler: 'Ungültige Anfrage' } };
            const alt = this.konfig;
            neu.ha = neu.ha || {}; neu.app = neu.app || {};
            // leer = bisherigen Token behalten – aber nur für dieselbe Adresse, sonst könnte jemand im Netz
            // eine fremde Adresse eintragen und sich den gespeicherten Token schicken lassen
            if (!text(neu.ha.token)) {
                if (alt.ha.token && text(neu.ha.url).replace(/\/+$/, '') !== alt.ha.url.replace(/\/+$/, '')) {
                    return { code: 400, body: { fehler: 'Neue Adresse von Home Assistant: bitte den Zugangstoken erneut eintragen' } };
                }
                neu.ha.token = alt.ha.token;
            }
            if (neu.app.passwortLoeschen) neu.app.passwort = '';
            else if (!neu.app.passwort) neu.app.passwort = alt.app.passwort;      // leer = bisheriges Passwort behalten
            const k = konfigNormalisieren(neu);
            this.daten.konfigSchreiben(k);
            this.log.info('Einstellungen gespeichert – Supercharge startet neu');
            setTimeout(() => this.p.neustart(), 300);
            return { body: { ok: true, port: this.p.port || k.app.port } };
        }
        if (pfad === '/api/ha/test' && methode === 'POST') {
            let j; try { j = JSON.parse(await koerper()); } catch (e) { return { code: 400, body: { fehler: 'Ungültige Anfrage' } }; }
            try {
                const gleicheUrl = text(j.url).replace(/\/+$/, '') === this.konfig.ha.url.replace(/\/+$/, '');
                const r = await haTesten(j.url, text(j.token) || (gleicheUrl ? this.konfig.ha.token : ''));
                return { body: r };
            } catch (e) { return { code: 502, body: { fehler: e.message } }; }
        }
        if (pfad === '/api/log' && methode === 'GET') return { body: { zeilen: this.log.puffer ? this.log.puffer() : [] } };
        return null;
    }

    // ---------------- Stopp ----------------
    async stop() {
        this.gestoppt = true;
        for (const rad of this.raeder) rad.stopp();          // laufende Ladung: Steckdose aus, Sitzung bleibt gespeichert
        await new Promise(r => setTimeout(r, 300));           // Schaltbefehle noch rausschicken
        for (const h of this.timer) { clearTimeout(h); clearInterval(h); }
        for (const h of this.sensorTimer.values()) clearTimeout(h);
        if (this.ha) this.ha.stoppen();
        if (this.server) await this.server.stoppen();
        this.daten.sofortSichern();
    }
}

/** Entitäten, die Supercharge in Home Assistant anlegt (je Rad) */
const SENSOREN = {
    SOC: { domain: 'sensor', name: 'ladestand', titel: 'Ladestand', icon: 'mdi:battery-charging', wert: v => (Number(v) >= 0 ? v : 'unknown'),
        attr: { unit_of_measurement: '%', device_class: 'battery', state_class: 'measurement' } },
    ZielSOC: { domain: 'sensor', name: 'ziel', titel: 'Ladeziel', icon: 'mdi:target', wert: v => v, attr: { unit_of_measurement: '%' } },
    Laeuft: { domain: 'binary_sensor', name: 'laedt', titel: 'lädt', icon: 'mdi:bicycle-electric', wert: v => (v ? 'on' : 'off'), attr: { device_class: 'battery_charging' } },
    Phase: { domain: 'sensor', name: 'phase', titel: 'Phase', icon: 'mdi:timer-sand', wert: v => v || 'bereit', attr: {} },
    RestMinuten: { domain: 'sensor', name: 'restzeit', titel: 'Restzeit', icon: 'mdi:timer-outline', wert: v => (Number(v) >= 0 ? v : 'unknown'),
        attr: { unit_of_measurement: 'min', device_class: 'duration' } },
    Status: { domain: 'sensor', name: 'status', titel: 'Status', icon: 'mdi:information-outline', wert: v => String(v || '').slice(0, 250), attr: {} },
};

module.exports = { Supercharge, konfigNormalisieren, EREIGNIS_ENDE, SENSOREN };
