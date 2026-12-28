'use strict';
/**
 * Verbindung zu Home Assistant über die WebSocket-API (ws://<ha>:8123/api/websocket).
 *
 *  - Anmeldung mit einem langlebigen Zugangstoken (Profil → Sicherheit → Langlebige Zugangstokens)
 *  - Zustände der gewünschten Entitäten über "subscribe_entities" (nur diese Entitäten, kein Datenstrom des ganzen Hauses)
 *  - Schalten über "call_service" (homeassistant.turn_on / turn_off – geht für switch, light, input_boolean)
 *  - Ereignisse über "fire_event"
 *  - eigene Sensoren über die REST-API (POST /api/states/<entity_id>) – mit demselben Token
 * Bei Verbindungsabbruch wird automatisch neu verbunden (5 s, dann bis 60 s Abstand).
 */

const HA_TIMEOUT_MS = 15000;

function wsUrl(basis) {
    const u = new URL(basis);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = `${u.pathname.replace(/\/+$/, '')}/api/websocket`;
    u.search = ''; u.hash = '';
    return u.toString();
}
function basisPruefen(url) {
    const s = String(url || '').trim().replace(/\/+$/, '');
    if (!s) throw new Error('Keine Adresse von Home Assistant eingetragen');
    const u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
    if (!/^https?:$/.test(u.protocol)) throw new Error('Adresse muss mit http:// oder https:// beginnen');
    return u.toString().replace(/\/+$/, '');
}

/**
 * @param {object} p
 *  url, token, entitaeten: string[]   zu beobachtende Entitäten
 *  onZustand(entityId, state, attrs, zeitMs)   bei jeder Änderung (und einmal nach jedem Verbinden)
 *  onVerbunden(), onGetrennt(grund)
 *  log: { info, warn }
 */
function homeAssistant(p) {
    const basis = basisPruefen(p.url);
    let ws = null, naechsteId = 1, offen = new Map(), stopp = false, verbunden = false;
    let wiederTimer = null, pingTimer = null, warten = 5000, letzterFehler = '';
    const zustaende = new Map();   // entityId -> { s, a, t }

    function senden(msg) {
        return new Promise((resolve, reject) => {
            if (!ws || ws.readyState !== 1 || !verbunden) return reject(new Error('Keine Verbindung zu Home Assistant'));
            const id = naechsteId++;
            const t = setTimeout(() => { offen.delete(id); reject(new Error(`Home Assistant antwortet nicht (${msg.type})`)); }, HA_TIMEOUT_MS);
            offen.set(id, { resolve, reject, t, typ: msg.type });
            ws.send(JSON.stringify({ ...msg, id }));
        });
    }
    function allesAbbrechen(grund) {
        for (const [, o] of offen) { clearTimeout(o.t); o.reject(new Error(grund)); }
        offen = new Map();
    }
    function zustandUebernehmen(eid, d) {
        const alt = zustaende.get(eid) || {};
        const neu = {
            s: d.s !== undefined ? d.s : alt.s,
            a: d.a !== undefined ? { ...(alt.a || {}), ...d.a } : alt.a,
            t: ((d.lu ?? d.lc) ? Math.round((d.lu ?? d.lc) * 1000) : Date.now()),
        };
        zustaende.set(eid, neu);
        p.onZustand(eid, neu.s, neu.a || {}, neu.t);
    }

    function verbinden() {
        if (stopp) return;
        let url;
        try { url = wsUrl(basis); } catch (e) { p.log.warn(`Home Assistant: ${e.message}`); return; }
        const sock = new WebSocket(url);
        ws = sock;
        sock.onmessage = async ev => {
            let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); } catch (e) { return; }
            if (m.type === 'auth_required') { sock.send(JSON.stringify({ type: 'auth', access_token: p.token })); return; }
            if (m.type === 'auth_invalid') {
                letzterFehler = 'Zugangstoken ungültig';
                p.log.warn('Home Assistant: Zugangstoken ungültig – bitte in der Einrichtung einen neuen Token eintragen');
                warten = 60000; sock.close(); return;
            }
            if (m.type === 'auth_ok') {
                verbunden = true; warten = 5000; letzterFehler = '';
                p.log.info(`Home Assistant verbunden (${basis}, Version ${m.ha_version || '?'})`);
                try {
                    if (p.entitaeten.length) await senden({ type: 'subscribe_entities', entity_ids: p.entitaeten });
                } catch (e) { p.log.warn(`Home Assistant: Abo fehlgeschlagen: ${e.message}`); }
                clearInterval(pingTimer);
                pingTimer = setInterval(() => { senden({ type: 'ping' }).catch(() => { try { sock.close(); } catch (e) { /* egal */ } }); }, 30000);
                if (p.onVerbunden) p.onVerbunden();
                return;
            }
            if (m.type === 'event' && m.event && (m.event.a || m.event.c || m.event.r)) {
                for (const [eid, d] of Object.entries(m.event.a || {})) zustandUebernehmen(eid, d);
                for (const [eid, d] of Object.entries(m.event.c || {})) if (d['+']) zustandUebernehmen(eid, d['+']);
                for (const eid of m.event.r || []) zustandUebernehmen(eid, { s: 'unavailable' });
                return;
            }
            if ((m.type === 'result' || m.type === 'pong') && offen.has(m.id)) {
                const o = offen.get(m.id); offen.delete(m.id); clearTimeout(o.t);
                if (m.type === 'pong' || m.success) o.resolve(m.result);
                else o.reject(new Error((m.error && m.error.message) || 'Fehler von Home Assistant'));
            }
        };
        sock.onerror = () => { letzterFehler = letzterFehler || `${basis} nicht erreichbar`; };
        sock.onclose = () => {
            const war = verbunden;
            verbunden = false; clearInterval(pingTimer);
            allesAbbrechen('Verbindung zu Home Assistant getrennt');
            if (ws === sock) ws = null;
            if (stopp) return;
            if (war) { p.log.warn('Home Assistant: Verbindung getrennt – verbinde neu'); if (p.onGetrennt) p.onGetrennt(); }
            else if (letzterFehler) p.log.warn(`Home Assistant: ${letzterFehler} – neuer Versuch in ${Math.round(warten / 1000)} s`);
            clearTimeout(wiederTimer);
            wiederTimer = setTimeout(verbinden, warten);
            warten = Math.min(60000, warten * 2);
        };
    }

    async function rest(pfad, body) {
        const r = await fetch(`${basis}/api/${pfad}`, {
            method: 'POST', headers: { Authorization: `Bearer ${p.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(HA_TIMEOUT_MS),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
    }

    return {
        starten() { stopp = false; verbinden(); },
        stoppen() {
            stopp = true; clearTimeout(wiederTimer); clearInterval(pingTimer);
            allesAbbrechen('beendet');
            if (ws) try { ws.close(); } catch (e) { /* egal */ }
        },
        verbunden: () => verbunden,
        fehler: () => letzterFehler,
        zustand: eid => zustaende.get(eid),
        schalten(eid, an) {
            return senden({ type: 'call_service', domain: 'homeassistant', service: an ? 'turn_on' : 'turn_off', target: { entity_id: eid } });
        },
        ereignis(typ, daten) { return senden({ type: 'fire_event', event_type: typ, event_data: daten }); },
        sensorSetzen(eid, state, attributes) { return rest(`states/${eid}`, { state: String(state), attributes }); },
    };
}

/**
 * Einmalige Abfrage für die Einrichtungsseite: Verbindung prüfen und passende Entitäten auflisten.
 * @returns {Promise<{version, schalter: [], leistung: [], temperatur: []}>}
 */
function haTesten(url, token) {
    return new Promise((resolve, reject) => {
        let basis;
        try { basis = basisPruefen(url); } catch (e) { reject(e); return; }
        if (!token) { reject(new Error('Kein Zugangstoken eingetragen')); return; }
        let sock, version = '';
        const fertig = (fn, v) => { clearTimeout(t); try { sock.close(); } catch (e) { /* egal */ } fn(v); };
        const t = setTimeout(() => fertig(reject, new Error(`${basis} antwortet nicht`)), HA_TIMEOUT_MS);
        try { sock = new WebSocket(wsUrl(basis)); } catch (e) { clearTimeout(t); reject(e); return; }
        sock.onerror = () => fertig(reject, new Error(`${basis} nicht erreichbar`));
        sock.onmessage = ev => {
            let m; try { m = JSON.parse(String(ev.data)); } catch (e) { return; }
            if (m.type === 'auth_required') sock.send(JSON.stringify({ type: 'auth', access_token: token }));
            else if (m.type === 'auth_invalid') fertig(reject, new Error('Zugangstoken ungültig'));
            else if (m.type === 'auth_ok') { version = m.ha_version || ''; sock.send(JSON.stringify({ id: 1, type: 'get_states' })); }
            else if (m.type === 'result' && m.id === 1) {
                if (!m.success) { fertig(reject, new Error('get_states fehlgeschlagen')); return; }
                const liste = (m.result || []).map(s => ({ id: s.entity_id, name: (s.attributes && s.attributes.friendly_name) || s.entity_id,
                    state: s.state, unit: (s.attributes && s.attributes.unit_of_measurement) || '', klasse: (s.attributes && s.attributes.device_class) || '' }));
                const sort = a => a.sort((x, y) => x.name.localeCompare(y.name, 'de'));
                fertig(resolve, {
                    version,
                    schalter: sort(liste.filter(s => /^(switch|light|input_boolean)\./.test(s.id))),
                    leistung: sort(liste.filter(s => s.id.startsWith('sensor.') && (s.klasse === 'power' || /^(W|kW)$/.test(s.unit)))),
                    temperatur: sort(liste.filter(s => s.id.startsWith('sensor.') && (s.klasse === 'temperature' || /°C|°F/.test(s.unit)))),
                });
            }
        };
    });
}

module.exports = { homeAssistant, haTesten, basisPruefen };
