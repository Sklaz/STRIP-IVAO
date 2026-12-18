'use strict';
// Synchronisation des strips entre postes (SOL, TWR, APP…) par le relais WebSocket d’un poste hôte.
// Chaque fiche porte une révision (horloge logique) : la plus récente l’emporte sur tous les postes.
const efsSync = (() => {
  const SYNC_KEY = 'atc-efs-workstation.v1.synchro';
  const clientId = (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)).replace(/[^\w-]/g,'').slice(0,36);
  const OBSERVED = ['seen','altitudeAt','gs','onGround','hdg','observedSquawk','phase','observedStatus','absent','inApproachArea'];
  let settings = loadSettings();
  if (efsTools.distant) {
    // Poste distant : le relais qui a servi la page est le poste hôte ; le code peut venir du lien partagé.
    settings.host = location.hostname;
    settings.port = Number(location.port) || 80;
    const code = new URLSearchParams(location.hash.slice(1)).get('code') ?? '';
    if (/^[A-Za-z0-9-]{6,40}$/.test(code)) {
      settings.code = code;
      settings.auto = true;
    }
    if (location.hash) history.replaceState(null,'',location.pathname + location.search);
    saveSettings();
  }
  let socket = null;
  let link = {status:'off',peers:[],error:'',room:''};
  let known = new Map();
  let movementKeys = new Set();
  let logIndex = 0;
  let logState = null;
  let clock = 0;
  let welcomed = false;
  let flushTimer = null;
  let retryTimer = null;
  let retryDelay = 2000;
  let hosting = null;

  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(SYNC_KEY) ?? '{}');
      return {host:typeof raw.host === 'string' ? raw.host : '',code:typeof raw.code === 'string' ? raw.code : '',
        position:typeof raw.position === 'string' ? raw.position : '',port:Number.isInteger(raw.port) ? raw.port : 4311,auto:raw.auto === true};
    } catch { return {host:'',code:'',position:'',port:4311,auto:false}; }
  }
  function saveSettings() {
    try { localStorage.setItem(SYNC_KEY,JSON.stringify(settings)); } catch { /* Réglage conservé pour la session. */ }
  }
  function nextRev() {
    clock = Math.max(Date.now(),clock + 1);
    return [clock,clientId];
  }
  function observe(rev) {
    if (Array.isArray(rev) && Number.isSafeInteger(rev[0])) clock = Math.max(clock,rev[0]);
  }
  const newer = (a,b) => !b || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
  function shared(f) {
    const {ivao,current,...rest} = f;
    const link_ = ivao ? Object.fromEntries(Object.entries(ivao).filter(([key]) => !OBSERVED.includes(key))) : null;
    return {...rest,bay:bayCode(f.bay),ivao:link_};
  }
  const fingerprint = f => JSON.stringify(shared(f));
  function nextInBay(f) {
    const stack = state.flights.filter(item => item.bay === f.bay && isActiveFlight(item));
    return stack[stack.indexOf(f) + 1]?.id ?? null;
  }
  function payload(f) {
    return {...f,bay:bayCode(f.bay)};
  }

  // Envoi des modifications locales.
  function localChanged() {
    if (!welcomed || efsTools.secondaryWindow) return;
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush,120);
  }
  function collect() {
    if (logState !== state) {
      logState = state;
      logIndex = state.log.length;
    }
    const reordered = new Set(state.log.slice(logIndex).filter(entry => entry.field === 'Rang').map(entry => entry.callsign));
    logIndex = state.log.length;
    const entries = [];
    const present = new Set();
    for (const f of state.flights) {
      present.add(f.id);
      const print = fingerprint(f);
      const entry = known.get(f.id);
      if (entry && entry.print === print && !reordered.has(f.callsign)) continue;
      const rev = nextRev();
      known.set(f.id,{print,rev});
      entries.push({id:f.id,rev,data:payload(f),before:nextInBay(f)});
    }
    for (const [id,entry] of known) {
      if (present.has(id)) continue;
      known.delete(id);
      const archived = state.archive.find(item => item.id === id);
      const key = entry.key ?? archived?.ivao?.key;
      const dismissed = key && state.dismissedIvao.some(item => item.key === key);
      entries.push({id,rev:nextRev(),removed:true,reason:archived ? 'archive' : dismissed ? 'delete' : 'gone',key:key ?? null,
        archived:archived ? payload(archived) : null});
    }
    for (const f of state.flights) if (f.ivao) known.get(f.id).key = f.ivao.key;
    const movements = state.movements.filter(item => !movementKeys.has(movementKey(item)));
    for (const item of movements) movementKeys.add(movementKey(item));
    return {entries,movements};
  }
  const movementKey = item => item.at + '|' + item.callsign + '|' + item.status;
  function flush() {
    if (!welcomed) return;
    if (!efsTools.distant && helloKey !== roomName()) {
      // Le profil a changé (prise de service, retour en simulation, autre aérodrome) :
      // rien de l’ancien tableau ne doit partir dans la salle du nouveau.
      switchRoom();
      return;
    }
    const {entries,movements} = collect();
    if (!entries.length && !movements.length) return;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type:'update',entries,movements}));
    else {
      pending.push(...entries);
      pendingMovements.push(...movements);
    }
  }
  let pending = [];
  let pendingMovements = [];

  // Application des modifications reçues.
  function resolveBay(code,fallback,status) {
    return bayForCode(code,sharedBayLayout) ?? (fallback && state.settings.bays[fallback] ? fallback : bayForStatus(status));
  }
  function place(flight,before) {
    state.flights = state.flights.filter(item => item.id !== flight.id);
    const target = before && state.flights.find(item => item.id === before && item.bay === flight.bay);
    if (target) {
      state.flights.splice(state.flights.indexOf(target),0,flight);
      return;
    }
    const last = state.flights.findLastIndex(item => item.bay === flight.bay);
    state.flights.splice(last < 0 ? state.flights.length : last + 1,0,flight);
  }
  function removeLocal(id) {
    state.flights = state.flights.filter(item => item.id !== id);
    known.delete(id);
    if (selectedId === id) selectedId = null;
  }
  const outgoing = [];
  function applyEntry(entry,from,notices) {
    observe(entry.rev);
    const local = state.flights.find(item => item.id === entry.id);
    const mine = known.get(entry.id);
    if (mine && !newer(entry.rev,mine.rev)) return false;
    if (entry.removed) {
      if (!local) {
        known.delete(entry.id);
        return false;
      }
      removeLocal(entry.id);
      if (entry.reason === 'delete' && entry.key) dismissIvao(entry.key);
      if (entry.reason === 'archive' && entry.archived && !state.archive.some(item => item.id === entry.id)) {
        try {
          const bay = resolveBay(entry.archived.bay,local.bay,entry.archived.status);
          const flight = {id:entry.id,...normalizeFlight({...entry.archived,bay},state.settings.bays)};
          const at = typeof entry.archived.archivedAt === 'string' ? entry.archived.archivedAt : now();
          state.archive.push({...flight,archivedAt:at,index:Number.isSafeInteger(entry.archived.index) ? entry.archived.index : 0});
        } catch { /* Archive distante illisible : la fiche est seulement retirée. */ }
      }
      log(local.callsign,'Synchronisation',bayCode(local.bay),(entry.reason === 'archive' ? 'Archivé' : 'Retiré') + ' · ' + from);
      return true;
    }
    let flight;
    try {
      const data = entry.data;
      const bay = resolveBay(data.bay,local?.bay,data.status);
      flight = {id:entry.id,...normalizeFlight({...data,bay},state.settings.bays)};
    } catch { return false; }
    if (local?.ivao && flight.ivao) {
      // Les observations du réseau restent celles reçues par ce poste.
      flight.current = local.current;
      for (const key of OBSERVED) flight.ivao[key] = local.ivao[key];
    }
    for (const other of state.flights) {
      if (other.id === flight.id) continue;
      const duplicate = other.callsign === flight.callsign || (other.ivao && flight.ivao && other.ivao.key === flight.ivao.key);
      if (!duplicate) continue;
      // Deux postes ont créé la même fiche : l’identifiant le plus petit est conservé partout.
      if (other.id < flight.id) {
        outgoing.push({id:flight.id,rev:nextRev(),removed:true,reason:'merged',key:null,archived:null});
        return false;
      }
      removeLocal(other.id);
      outgoing.push({id:other.id,rev:nextRev(),removed:true,reason:'merged',key:null,archived:null});
    }
    state.archive = state.archive.filter(item => item.id !== flight.id);
    place(flight,entry.before);
    known.set(flight.id,{print:fingerprint(flight),rev:entry.rev,key:flight.ivao?.key});
    if (!local) log(flight.callsign,'Synchronisation','—',bayCode(flight.bay) + ' · ' + STATUS[flight.status][1] + ' · ' + from);
    else if (local.bay !== flight.bay || local.status !== flight.status) {
      log(flight.callsign,'Synchronisation',bayCode(local.bay) + ' · ' + STATUS[local.status][1],
        bayCode(flight.bay) + ' · ' + STATUS[flight.status][1] + ' · ' + from);
      if (local.bay !== flight.bay && !state.settings.bays[flight.bay]?.hidden) notices.push(flight.callsign + ' → ' + bayCode(flight.bay));
    }
    return true;
  }
  function applyMovements(list) {
    let changed = false;
    for (const item of Array.isArray(list) ? list : []) {
      const key = movementKey(item ?? {});
      if (movementKeys.has(key)) continue;
      movementKeys.add(key);
      if (typeof item.at !== 'string' || !CALLSIGN.test(item.callsign ?? '') || !RUNWAY.test(item.runway ?? '') || !Object.hasOwn(MOVEMENTS,item.status) ||
        !Number.isFinite(Date.parse(item.at)) || new Date(item.at).toISOString() !== item.at) continue;
      if (state.movements.some(other => movementKey(other) === key)) continue;
      state.movements.push({at:item.at,callsign:item.callsign,runway:item.runway,status:item.status});
      changed = true;
    }
    if (changed) state.movements.sort(sortTime);
    return changed;
  }
  function applyBatch(entries,movements,from,initial = false) {
    if (drag) {
      // Un déplacement en cours garde la main : le lot est rejoué juste après.
      setTimeout(() => applyBatch(entries,movements,from,initial),300);
      return;
    }
    if (!initial) flush();
    const notices = [];
    let changed = false;
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry && typeof entry.id === 'string' && Array.isArray(entry.rev)) changed = applyEntry(entry,from,notices) || changed;
    }
    changed = applyMovements(movements) || changed;
    if (outgoing.length && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type:'update',entries:outgoing.splice(0),movements:[]}));
    if (!changed) return;
    logIndex = state.log.length;
    for (const item of state.movements) movementKeys.add(movementKey(item));
    if (!$('popover').hidden) closePopover();
    commit();
    if (notices.length) toast('Reçu de ' + from + ' · ' + notices.join(' · '));
  }
  function welcome(message) {
    if (!efsTools.distant && helloKey !== roomName()) {
      // Réponse d’une salle quittée entre-temps : on se présente à la bonne.
      switchRoom();
      return;
    }
    const first = !welcomed;
    welcomed = true;
    link.peers = Array.isArray(message.peers) ? message.peers : [];
    const entries = Array.isArray(message.entries) ? message.entries : [];
    const remoteIds = new Set(entries.map(entry => entry.id));
    if (first) {
      // Premier contact : la salle fait foi pour les fiches qu’elle connaît déjà.
      known = new Map();
      logState = state;
      logIndex = state.log.length;
      movementKeys = new Set();
    }
    if (efsTools.distant && typeof message.room === 'string' && /^(?:SIM-)?[A-Z]{4}$/.test(message.room)) adoptAirport(message.room);
    if (efsTools.distant && first) {
      // Le poste distant reflète la salle : ses fiches locales (démonstration, ancienne session) sont retirées.
      const before = state.flights.length;
      state.flights = state.flights.filter(f => remoteIds.has(f.id));
      pending = [];
      pendingMovements = [];
      if (state.flights.length !== before) {
        selectedId = null;
        commit();
      }
    }
    applyBatch(entries.filter(entry => first || newer(entry.rev,known.get(entry.id)?.rev)),message.movements,entries[0]?.from ?? 'salle',true);
    // Les fiches locales absentes de la salle y sont ajoutées, par exemple après le redémarrage du poste hôte.
    for (const f of state.flights) {
      if (remoteIds.has(f.id)) continue;
      const entry = known.get(f.id);
      if (entry) entry.print = '';
    }
    if ((pending.length || pendingMovements.length) && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({type:'update',entries:pending.splice(0),movements:pendingMovements.splice(0)}));
    }
    for (const item of state.movements) if (!message.movements?.some?.(other => movementKey(other) === movementKey(item))) movementKeys.delete(movementKey(item));
    flush();
    renderControl();
  }

  function adoptAirport(room) {
    link.room = room;
    helloKey = room;
    const code = room.slice(-4);
    if (state.settings.airport !== code) {
      state.settings = {...state.settings,airport:code,airportName:code,runways:[]};
      commit();
    }
  }

  // Connexion au relais.
  function url() {
    return 'ws://' + (settings.host.includes(':') && !settings.host.startsWith('[') ? '[' + settings.host + ']' : settings.host) + ':' + settings.port + '/sync';
  }
  // Salle du relais : la simulation et le service IVAO d’un même aérodrome restent séparés.
  function roomName() {
    if (efsTools.distant) return link.room || state.settings.airport;
    return (state.service ? '' : 'SIM-') + state.settings.airport;
  }
  let helloKey = '';
  function hello() {
    link.room = roomName();
    helloKey = link.room;
    socket.send(JSON.stringify({type:'hello',code:settings.code,room:link.room,client:clientId,follow:efsTools.distant,
      position:settings.position || state.service?.station || (efsTools.distant ? 'DISTANT' : 'POSTE')}));
  }
  function connect() {
    disconnect(false);
    if (!settings.host || !settings.code) return;
    link = {status:'connecting',peers:[],error:'',room:''};
    renderControl();
    let ws;
    try { ws = new WebSocket(url()); } catch {
      link = {status:'error',peers:[],error:'Adresse du poste hôte invalide.',room:''};
      renderControl();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      if (socket !== ws) return;
      retryDelay = 2000;
      link.status = 'open';
      hello();
      renderControl();
    };
    ws.onmessage = event => {
      if (socket !== ws) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === 'welcome') welcome(message);
      else if (message.type === 'follow' && efsTools.distant && typeof message.room === 'string' && /^(?:SIM-)?[A-Z]{4}$/.test(message.room)) {
        // Le poste principal a changé d’aérodrome : le poste distant le suit.
        welcomed = false;
        known = new Map();
        adoptAirport(message.room);
        hello();
      }
      else if (message.type === 'update') {
        if (!welcomed) return;
        if (!efsTools.distant && helloKey !== roomName()) return switchRoom();
        applyBatch(message.entries,message.movements,String(message.from ?? 'poste').slice(0,24));
      }
      else if (message.type === 'peers') {
        link.peers = Array.isArray(message.peers) ? message.peers : [];
        renderControl();
      } else if (message.type === 'error') {
        link.error = String(message.message ?? '').slice(0,200);
        settings.auto = false;
        saveSettings();
      }
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      link.status = link.error ? 'error' : 'retry';
      link.peers = [];
      renderControl();
      if (!link.error && settings.auto) {
        retryTimer = setTimeout(connect,retryDelay);
        retryDelay = Math.min(30000,retryDelay * 2);
      }
    };
  }
  function disconnect(manual = true) {
    clearTimeout(retryTimer);
    const current = socket;
    socket = null;
    current?.close();
    if (manual) {
      welcomed = false;
      known = new Map();
      pending = [];
      settings.auto = false;
      saveSettings();
      link = {status:'off',peers:[],error:'',room:''};
      renderControl();
    }
  }
  function switchRoom() {
    clearTimeout(flushTimer);
    welcomed = false;
    known = new Map();
    pending = [];
    pendingMovements = [];
    helloKey = roomName();
    if (socket?.readyState === WebSocket.OPEN) hello();
  }
  function airportChanged() {
    if (!efsTools.distant && welcomed && helloKey !== roomName()) switchRoom();
  }

  // Interface.
  function renderControl() {
    const button = $('sync-open');
    if (!button) return;
    const connected = socket?.readyState === WebSocket.OPEN && welcomed;
    button.setAttribute('aria-pressed',String(connected));
    button.textContent = connected ? 'MULTI-POSTES · ' + link.peers.length : link.status === 'connecting' || link.status === 'retry' && settings.auto ?
      'MULTI-POSTES · CONNEXION' : link.status === 'error' ? 'MULTI-POSTES · ERREUR' : 'MULTI-POSTES';
    button.title = connected ? 'Postes connectés : ' + link.peers.map(peer => peer.position).join(', ') : link.error || 'Partager les strips entre plusieurs postes';
    const status = $('sync-state');
    if (status) status.innerHTML = statusHtml();
  }
  function statusHtml() {
    const connected = socket?.readyState === WebSocket.OPEN && welcomed;
    return '<p class="help">' + (connected ? 'Connecté à ' + esc(settings.host) + ' · salle ' + esc(link.room) :
      link.status === 'connecting' ? 'Connexion en cours…' : link.error ? esc(link.error) : link.status === 'retry' && settings.auto ?
        'Liaison perdue, nouvelle tentative…' : 'Non connecté.') + '</p>' +
      (link.peers.length ? '<div class="sync-peers">' + link.peers.map(peer => '<span class="sync-peer">' + esc(peer.position) +
        (peer.client === clientId ? ' (ce poste)' : '') + '</span>').join('') + '</div>' : '');
  }
  async function api(path,body) {
    const response = await fetch(path,body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Le serveur local ne répond pas.');
    return data;
  }
  function randomCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    return [...bytes].map(byte => alphabet[byte % alphabet.length]).join('').replace(/^(.{4})/,'$1-');
  }
  async function syncDialog(refresh = false) {
    if (!refresh) {
      try { hosting = await api('/api/sync/status'); } catch { hosting = null; }
    }
    const connected = socket?.readyState === WebSocket.OPEN && welcomed;
    const scroll = $('dialog').scrollTop;
    const body = showDialog('MULTI-POSTES · ' + state.settings.airport,'<div id="sync-dialog">' +
      '<p class="help">Les postes connectés au même code et au même aérodrome partagent leurs strips en temps réel : un strip posé en baie TWR sur le poste SOL apparaît dans la baie TWR de la tour. Chaque poste garde son affichage de baies.</p>' +
      '<div class="subsection"><h3>ÉTAT</h3><div id="sync-state">' + statusHtml() + '</div></div>' +
      (efsTools.distant ? '' : '<div class="subsection"><h3>HÉBERGER SUR CE PC</h3>' + (hosting?.hosting ?
        '<p class="help">Relais ouvert sur le port ' + hosting.port + '. Les autres postes saisissent une de ces adresses et le code :</p><p class="sync-address">' +
        (hosting.addresses.length ? hosting.addresses.map(esc).join(' · ') : '127.0.0.1 (aucun réseau local détecté)') + '</p>' +
        (hosting.addresses.length ? '<p class="help">Téléphone ou tablette sur le même réseau Wi-Fi : ouvre cette adresse dans son navigateur, le code est inclus.</p>' +
          hosting.addresses.map(address => '<p class="sync-address sync-link">http://' + esc(address) + ':' + hosting.port + '/#code=' +
            esc(settings.code) + '</p>').join('') : '') +
        '<div class="inline"><button class="btn danger" type="button" id="sync-stop">ARRÊTER LE RELAIS</button></div>' :
        '<p class="help">Ouvre un relais sur ce PC pour les autres postes du réseau local. Windows peut demander d’autoriser Node.js dans le pare-feu (réseau privé uniquement).</p>' +
        '<div class="inline"><button class="btn" type="button" id="sync-host"' + (location.hostname === '127.0.0.1' || location.hostname === 'localhost' ? '' : ' disabled') +
        '>HÉBERGER UNE SESSION</button></div>') + '</div>') +
      '<form class="subsection"><h3>REJOINDRE</h3><div class="settings-grid">' +
      '<label class="field">Adresse du poste hôte<input name="host" maxlength="64" required autocomplete="off" placeholder="192.168.1.20 ou 127.0.0.1" value="' + esc(settings.host) + '"></label>' +
      '<label class="field">Port<input name="port" type="number" min="1024" max="65535" required value="' + settings.port + '"></label>' +
      '<label class="field">Code de session<input name="code" maxlength="40" required autocomplete="off" spellcheck="false" value="' + esc(settings.code) + '"></label>' +
      '<label class="field">Nom de ce poste<input name="position" maxlength="24" placeholder="' + esc(state.service?.station || 'LFPG_GND') + '" value="' + esc(settings.position) + '"></label>' +
      '</div>' + dialogActions(connected ? 'RECONNECTER' : 'CONNECTER') +
      (socket || settings.auto ? '<div class="inline"><button class="btn danger" type="button" id="sync-disconnect">SE DÉCONNECTER</button></div>' : '') + '</form></div>');
    $('dialog').scrollTop = scroll;
    const form = body.querySelector('form');
    onForm(body,(_form,values) => {
      const host = String(values.get('host')).trim();
      const code = String(values.get('code')).trim();
      const port = Number(values.get('port'));
      validate(/^(?:\d{1,3}(?:\.\d{1,3}){3}|localhost|[A-Za-z0-9.-]{1,63})$/.test(host),'Saisis l’adresse IPv4 ou le nom du poste hôte.');
      validate(/^[A-Za-z0-9-]{6,40}$/.test(code),'Code de session : 6 à 40 lettres, chiffres ou tirets.');
      validate(Number.isInteger(port) && port >= 1024 && port <= 65535,'Port invalide.');
      settings = {host,code,port,position:String(values.get('position')).trim().slice(0,24),auto:true};
      saveSettings();
      link.error = '';
      connect();
    });
    const disconnectButton = $('sync-disconnect');
    if (disconnectButton) disconnectButton.onclick = () => disconnect(true);
    const hostButton = $('sync-host');
    if (hostButton) hostButton.onclick = async () => {
      hostButton.disabled = true;
      try {
        const code = settings.code && /^[A-Za-z0-9-]{6,40}$/.test(settings.code) ? settings.code : randomCode();
        hosting = await api('/api/sync/host',{code});
        settings = {...settings,host:'127.0.0.1',port:hosting.port,code,auto:true};
        saveSettings();
        link.error = '';
        connect();
        syncDialog(true);
        toast('Relais ouvert · code ' + code);
      } catch (error) {
        toast(error.message);
        hostButton.disabled = false;
      }
    };
    const stopButton = $('sync-stop');
    if (stopButton) stopButton.onclick = async () => {
      try {
        hosting = await api('/api/sync/stop',{});
        disconnect(true);
        syncDialog(true);
      } catch (error) { toast(error.message); }
    };
  }

  function init() {
    if (efsTools.distant) {
      $('sync-open').onclick = () => syncDialog(true);
      renderControl();
      if (settings.auto && settings.code) connect();
      else syncDialog(true);
      return;
    }
    if (efsTools.secondaryWindow) {
      $('sync-open').hidden = true;
      return;
    }
    $('sync-open').onclick = () => syncDialog();
    renderControl();
    if (settings.auto && settings.host && settings.code) connect();
    setInterval(airportChanged,2000);
  }
  return {init,localChanged,connect,disconnect,get status() { return {...link,welcomed}; },clientId};
})();
