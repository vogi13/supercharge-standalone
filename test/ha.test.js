'use strict';
/**
 * Test gegen ein nachgebautes Home Assistant (WebSocket-API + REST /api/states).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeHa, TOKEN } = require('./fake-ha');
const { Supercharge } = require('../src/supercharge');

const warte = ms => new Promise(r => setTimeout(r, ms));
async function bis(f, ms = 5000, txt = 'Bedingung') {
    const ende = Date.now() + ms;
    while (Date.now() < ende) { if (await f()) return; await warte(50); }
    throw new Error(`${txt} nicht erfüllt`);
}

describe('Supercharge Standalone mit Home Assistant', function () {
    this.timeout(20000);
    let ha, ordner, inst, port, neustarts = 0;
    const log = { info: () => {}, warn: () => {}, error: t => console.error(t) };
    const starten = async () => {
        inst = new Supercharge({ ordner, port, log, neustart: async () => { neustarts++; await inst.stop(); await starten(); } });
        await inst.start();
    };
    const get = async p => (await fetch(`http://127.0.0.1:${port}${p}`)).json();
    const post = async (p, body) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() }; };

    before(async () => {
        ha = fakeHa(); await ha.starten();
        ordner = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
        port = 18000 + Math.floor(Math.random() * 2000);
        fs.writeFileSync(path.join(ordner, 'config.json'), JSON.stringify({
            ha: { url: ha.url, token: TOKEN },
            raeder: [{ slot: 1, name: 'Jutta', farbe: 'orange', schalter: 'switch.plug1', leistung: 'sensor.plug1_power' }],
            laden: { tempEntity: 'sensor.garage' },
        }));
        await starten();
    });
    after(async () => { if (inst) await inst.stop(); await ha.stoppen(); });

    it('verbindet sich, liest Zustände und Temperatur', async () => {
        await bis(() => inst.bereit, 5000, 'bereit');
        const z = await get('/api/zustand');
        assert.strictEqual(z.ha.verbunden, true);
        assert.deepStrictEqual(JSON.parse(z.konfig).raeder.map(r => r.name), ['Jutta']);
        assert.strictEqual(z.states.Temperatur, 8.5);
        assert.strictEqual(z.states['rad1.Status'], 'bereit');
    });

    it('meldet Sensoren an Home Assistant', async () => {
        await bis(() => ha.rest['sensor.supercharge_rad1_ladestand'], 4000, 'Sensor gemeldet');
        assert.strictEqual(ha.rest['sensor.supercharge_rad1_ladestand'].attributes.friendly_name, 'Jutta Ladestand');
        assert.strictEqual(ha.rest['binary_sensor.supercharge_rad1_laedt'].state, 'off');
    });

    it('startet über die App, schaltet die Steckdose und übernimmt die Leistung', async () => {
        assert.strictEqual((await post('/api/set', { key: 'rad1.Modus', value: 'aufzeichnen' })).status, 200);
        assert.strictEqual((await post('/api/set', { key: 'rad1.Start', value: true })).status, 200);
        await bis(() => ha.aufrufe.includes('turn_on switch.plug1'), 3000, 'turn_on');
        ha.setzen('sensor.plug1_power', '84.2');
        await bis(async () => (await get('/api/zustand')).states['rad1.Leistung'] === 84.2, 3000, 'Leistung');
        const z = await get('/api/zustand');
        assert.strictEqual(z.states['rad1.Laeuft'], true);
        assert.match(z.states['rad1.Status'], /aufzeichnen als Sommerkurve, 8,5 °C/);
        // Ziel ist während der Aufzeichnung gesperrt
        assert.strictEqual((await post('/api/set', { key: 'rad1.ZielSOC', value: 60 })).status, 403);
    });

    it('setzt eine laufende Aufzeichnung nach einem Neustart fort', async () => {
        await inst.stop();
        await bis(() => ha.aufrufe.filter(a => a === 'turn_off switch.plug1').length === 1, 3000, 'beim Stoppen aus');
        await starten();
        await bis(() => inst.bereit, 5000, 'bereit');
        await bis(() => ha.aufrufe.filter(a => a === 'turn_on switch.plug1').length === 2, 3000, 'wieder ein');
        assert.match((await get('/api/zustand')).states['rad1.Status'], /fortgesetzt/);
    });

    it('Abbruch schaltet aus und sendet das Ereignis supercharge_ladung_beendet', async () => {
        await warte(300);
        assert.strictEqual((await post('/api/set', { key: 'rad1.Abbruch', value: true })).status, 200);
        await bis(() => ha.ereignisse.length === 1, 3000, 'Ereignis');
        const e = ha.ereignisse[0];
        assert.strictEqual(e.event_type, 'supercharge_ladung_beendet');
        assert.strictEqual(e.event_data.name, 'Jutta');
        assert.match(e.event_data.status, /manuell abgebrochen/);
        assert.strictEqual(ha.aufrufe.at(-1), 'turn_off switch.plug1');
        await bis(() => ha.rest['binary_sensor.supercharge_rad1_laedt'].state === 'off', 3000, 'laedt off');
    });

    it('Einrichtung: Token wird nie ausgeliefert, Speichern startet neu und behält den Token', async () => {
        const k = await get('/api/konfig');
        assert.strictEqual(k.konfig.ha.tokenGesetzt, true);
        assert.ok(!JSON.stringify(k).includes(TOKEN));
        const t = await post('/api/ha/test', { url: ha.url, token: '' });
        assert.deepStrictEqual(t.j.schalter.map(s => s.id).sort(), ['light.flur', 'switch.plug1']);
        assert.deepStrictEqual(t.j.leistung.map(s => s.id), ['sensor.plug1_power']);
        assert.deepStrictEqual(t.j.temperatur.map(s => s.id), ['sensor.garage']);
        const neu = { ...k.konfig, raeder: [...k.konfig.raeder, { slot: 2, name: 'Werner', farbe: 'blau', schalter: 'light.flur', leistung: 'sensor.plug1_power', startAbfrage: false }] };
        neu.ha = { url: ha.url, token: '', sensoren: true };
        const alt = inst;
        assert.strictEqual((await post('/api/konfig', neu)).status, 200);
        await bis(() => neustarts === 1 && inst !== alt && inst.bereit, 6000, 'Neustart');
        const z = await get('/api/zustand');
        assert.deepStrictEqual(JSON.parse(z.konfig).raeder.map(r => [r.name, r.startAbfrage]), [['Jutta', true], ['Werner', false]]);
        assert.strictEqual(z.ha.verbunden, true);
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(ordner, 'config.json'), 'utf8')).ha.token, TOKEN);
    });

    it('verbindet sich nach einem Neustart von Home Assistant wieder und meldet die Sensoren neu', async () => {
        const p = Number(new URL(ha.url).port);
        await ha.stoppen();
        await bis(async () => (await get('/api/zustand')).ha.verbunden === false, 3000, 'getrennt');
        ha = fakeHa(); await ha.starten(p);
        await bis(async () => (await get('/api/zustand')).ha.verbunden === true, 9000, 'wieder verbunden');
        await bis(() => ha.rest['sensor.supercharge_rad2_ladestand'], 4000, 'Sensoren neu gemeldet');
    });

    it('falscher Token: kein Absturz, Fehler sichtbar', async () => {
        const t = await post('/api/ha/test', { url: ha.url, token: 'falsch' });
        assert.strictEqual(t.status, 502);
        assert.match(t.j.fehler, /ungültig/);
        // gespeicherter Token geht nie an eine andere Adresse
        const k = await get('/api/konfig');
        const r = await post('/api/konfig', { ...k.konfig, ha: { url: 'http://192.0.2.99:8123', token: '' } });
        assert.strictEqual(r.status, 400);
        const t2 = await post('/api/ha/test', { url: 'http://192.0.2.99:8123', token: '' });
        assert.match(t2.j.fehler, /Kein Zugangstoken/);
    });
});
