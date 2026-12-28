'use strict';
/**
 * Dateien im Datenordner (Standard /var/lib/supercharge bzw. ./data):
 *   config.json   Einstellungen (aus der Einrichtungsseite)
 *   zustand.json  Werte, die im Adapter Datenpunkte waren (Kurven, Statistik, Sitzung, …)
 * Geschrieben wird atomar (temporäre Datei + umbenennen), der Zustand gesammelt alle 2 s.
 */
const fs = require('fs');
const path = require('path');

function atomarSchreiben(datei, text) {
    const tmp = `${datei}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, datei);
}
function jsonLesen(datei, def) {
    try { return JSON.parse(fs.readFileSync(datei, 'utf8')); } catch (e) {
        if (e.code !== 'ENOENT') {
            // kaputte Datei aufheben statt still zu überschreiben
            try { fs.copyFileSync(datei, `${datei}.defekt-${Date.now()}`); } catch (e2) { /* egal */ }
        }
        return def;
    }
}

function speicher(ordner, log) {
    fs.mkdirSync(ordner, { recursive: true });
    const KONFIG = path.join(ordner, 'config.json');
    const ZUSTAND = path.join(ordner, 'zustand.json');
    const werte = new Map(Object.entries(jsonLesen(ZUSTAND, {}) || {}));
    let timer = null;

    function sichern() {
        clearTimeout(timer); timer = null;
        try { atomarSchreiben(ZUSTAND, JSON.stringify(Object.fromEntries(werte))); }
        catch (e) { log.warn(`Zustand konnte nicht gespeichert werden: ${e.message}`); }
    }
    return {
        ordner,
        get: k => werte.get(k),
        set(k, v) {
            if (werte.get(k) === v) return;
            werte.set(k, v);
            if (!timer) timer = setTimeout(sichern, 2000);
        },
        alle: () => werte,
        sofortSichern: sichern,
        konfigLesen: () => jsonLesen(KONFIG, null),
        konfigSchreiben: k => atomarSchreiben(KONFIG, JSON.stringify(k, null, 2)),
    };
}

module.exports = { speicher };
