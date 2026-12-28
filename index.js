#!/usr/bin/env node
'use strict';
/**
 * Supercharge Standalone – Startpunkt.
 *   node index.js                 Datenordner aus SUPERCHARGE_DATEN, sonst ./data
 *   SUPERCHARGE_PORT=8095         Port fest vorgeben (überschreibt die Einrichtung)
 */
const path = require('path');
const { Supercharge } = require('./src/supercharge');

const ordner = process.env.SUPERCHARGE_DATEN || path.join(__dirname, 'data');
const port = Number(process.env.SUPERCHARGE_PORT) || 0;

// Log: Konsole (systemd-Journal) + die letzten 300 Zeilen für die Einrichtungsseite
const puffer = [];
const zeile = (lvl, t) => {
    const ts = new Date();
    puffer.push({ t: ts.getTime(), lvl, msg: String(t) });
    if (puffer.length > 300) puffer.shift();
    (lvl === 'warn' || lvl === 'error' ? console.error : console.log)(`${lvl.toUpperCase().padEnd(5)} ${t}`);
};
const log = { info: t => zeile('info', t), warn: t => zeile('warn', t), error: t => zeile('error', t), puffer: () => puffer.slice() };

let inst = null, wechsel = Promise.resolve();
function starten() {
    inst = new Supercharge({ ordner, port, log, neustart });
    return inst.start().catch(e => log.error(`Start fehlgeschlagen: ${e.stack || e.message}`));
}
function neustart() {
    wechsel = wechsel.then(async () => { if (inst) await inst.stop(); await starten(); });
    return wechsel;
}
async function beenden(sig) {
    log.info(`${sig} – Supercharge wird beendet`);
    try { await wechsel; if (inst) await inst.stop(); } finally { process.exit(0); }
}
process.on('SIGTERM', () => beenden('SIGTERM'));
process.on('SIGINT', () => beenden('SIGINT'));
process.on('unhandledRejection', e => log.error(`Unbehandelter Fehler: ${e && (e.stack || e.message)}`));

log.info(`Supercharge Standalone ${require('./package.json').version} · Daten in ${ordner}`);
wechsel = starten();
