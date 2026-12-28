'use strict';
/** Nachgebautes Home Assistant für Tests (WebSocket-API und REST /api/states) */
const http = require('http');
const { WebSocketServer } = require('ws');

const TOKEN = 'geheimer-token';

/** Mini-Home-Assistant */
function fakeHa() {
    const zust = { 'switch.plug1': 'off', 'sensor.plug1_power': '0', 'sensor.garage': '8.5', 'light.flur': 'off' };
    const attrs = { 'sensor.plug1_power': { unit_of_measurement: 'W', device_class: 'power', friendly_name: 'Plug 1 Leistung' },
        'sensor.garage': { unit_of_measurement: '°C', device_class: 'temperature', friendly_name: 'Garage' }, 'switch.plug1': { friendly_name: 'Plug 1' } };
    const f = { aufrufe: [], ereignisse: [], rest: {}, abos: [] };
    const server = http.createServer((req, res) => {
        let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
            if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); res.end(); return; }
            const m = /^\/api\/states\/(.+)$/.exec(req.url);
            if (m && req.method === 'POST') { f.rest[m[1]] = JSON.parse(b); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
            res.writeHead(404); res.end();
        });
    });
    const wss = new WebSocketServer({ server, path: '/api/websocket' });
    const senden = (ws, m) => ws.send(JSON.stringify(m));
    f.setzen = (eid, s) => {
        zust[eid] = s;
        for (const a of f.abos) if (a.ids.includes(eid)) senden(a.ws, { id: a.id, type: 'event', event: { c: { [eid]: { '+': { s, lu: Date.now() / 1000 } } } } });
    };
    wss.on('connection', ws => {
        let auth = false;
        senden(ws, { type: 'auth_required', ha_version: '2026.12.0' });
        ws.on('message', d => {
            const m = JSON.parse(d);
            if (m.type === 'auth') { auth = m.access_token === TOKEN; senden(ws, { type: auth ? 'auth_ok' : 'auth_invalid', ha_version: '2026.12.0' }); return; }
            if (!auth) return;
            if (m.type === 'ping') return senden(ws, { id: m.id, type: 'pong' });
            if (m.type === 'get_states') return senden(ws, { id: m.id, type: 'result', success: true,
                result: Object.keys(zust).map(e => ({ entity_id: e, state: zust[e], attributes: attrs[e] || {} })) });
            if (m.type === 'subscribe_entities') {
                f.abos.push({ ws, id: m.id, ids: m.entity_ids });
                senden(ws, { id: m.id, type: 'result', success: true, result: null });
                const a = {}; for (const e of m.entity_ids) if (zust[e] !== undefined) a[e] = { s: zust[e], a: attrs[e] || {}, lu: Date.now() / 1000 };
                return senden(ws, { id: m.id, type: 'event', event: { a } });
            }
            if (m.type === 'call_service') {
                f.aufrufe.push(`${m.service} ${m.target.entity_id}`);
                senden(ws, { id: m.id, type: 'result', success: true, result: {} });
                // Shelly-typisch: Zustand kommt kurz danach
                setTimeout(() => f.setzen(m.target.entity_id, m.service === 'turn_on' ? 'on' : 'off'), 30);
                return;
            }
            if (m.type === 'fire_event') { f.ereignisse.push(m); return senden(ws, { id: m.id, type: 'result', success: true, result: { context: {} } }); }
        });
        ws.on('close', () => { f.abos = f.abos.filter(a => a.ws !== ws); });
    });
    f.starten = (p = 0) => new Promise(r => server.listen(p, '127.0.0.1', () => { f.url = `http://127.0.0.1:${server.address().port}`; r(); }));
    f.stoppen = () => new Promise(r => { for (const c of wss.clients) c.terminate(); wss.close(); server.close(() => r()); });
    return f;
}

module.exports = { fakeHa, TOKEN };

if (require.main === module) {
    const f = fakeHa();
    f.starten(Number(process.argv[2]) || 0).then(() => console.log(`Fake-HA unter ${f.url}, Token ${TOKEN}`));
}
