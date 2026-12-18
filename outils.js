'use strict';
// Outils d’aide au contrôle : suggestions de mouvement, contrôles de cohérence, sillage, vent,
// vieillissement des strips, clairances, postes de stationnement, raccourcis et fenêtre tactile.
// Ce fichier est chargé avant le script principal : les fonctions du tableau sont lues à l’appel.
const efsTools = (() => {
  const TOOLS_KEY = 'atc-efs-workstation.v1.outils';
  const STAND_KEY = 'atc-efs-workstation.v1.postes.';
  const params = new URLSearchParams(location.search);
  const secondaryWindow = params.has('tactile');
  // Poste distant : page servie par le relais multi-postes à un téléphone ou une tablette du réseau local.
  const distant = params.has('distant');
  // Une fenêtre passive n’interroge ni IVAO ni Aurora et ne lance pas d’exercice.
  const passive = secondaryWindow || distant;
  const windowId = Math.random().toString(36).slice(2);
  const DEFAULT_CONFIG = {movementMode:'suggest',checks:true,wakeTimers:true,wakeScheme:'recat',tailwindLimit:0,
    crosswindLimit:20,agingMinutes:10,standSuggestions:true,airports:{}};
  let config = loadConfig();
  const dismissedSuggestions = new Map();
  let dismissedWind = '';
  let cache = {key:'',data:null};
  let lastSignature = '';
  let redrawPending = false;
  let pendingReload = false;
  let channel = null;

  function loadConfig() {
    try {
      const raw = JSON.parse(localStorage.getItem(TOOLS_KEY) ?? '{}');
      return sanitizeConfig(raw);
    } catch { return structuredClone(DEFAULT_CONFIG); }
  }
  function sanitizeConfig(raw) {
    const value = {...structuredClone(DEFAULT_CONFIG)};
    if (raw && typeof raw === 'object') {
      value.movementMode = raw.movementMode === 'auto' ? 'auto' : 'suggest';
      value.checks = raw.checks !== false;
      value.wakeTimers = raw.wakeTimers !== false;
      value.wakeScheme = raw.wakeScheme === 'icao' ? 'icao' : 'recat';
      value.standSuggestions = raw.standSuggestions !== false;
      const bounded = (input,min,max,fallback) => Number.isFinite(Number(input)) && Number(input) >= min && Number(input) <= max ? Math.round(Number(input)) : fallback;
      value.tailwindLimit = bounded(raw.tailwindLimit,0,20,DEFAULT_CONFIG.tailwindLimit);
      value.crosswindLimit = bounded(raw.crosswindLimit,5,60,DEFAULT_CONFIG.crosswindLimit);
      value.agingMinutes = bounded(raw.agingMinutes,0,120,DEFAULT_CONFIG.agingMinutes);
      if (raw.airports && typeof raw.airports === 'object') {
        for (const [code,entry] of Object.entries(raw.airports)) {
          if (!/^[A-Z]{4}$/.test(code) || !entry || typeof entry !== 'object') continue;
          const text = key => typeof entry[key] === 'string' ? entry[key].slice(0,4000) : '';
          value.airports[code] = {squawkRanges:text('squawkRanges'),sids:text('sids'),stands:text('stands')};
        }
      }
    }
    return value;
  }
  function saveConfig() {
    try { localStorage.setItem(TOOLS_KEY,JSON.stringify(config)); }
    catch { toast('Impossible d’enregistrer les réglages des outils dans ce navigateur.'); }
  }
  function airportConfig(airport = state.settings.airport) {
    return config.airports[airport] ?? {squawkRanges:'',sids:'',stands:''};
  }

  // Outils généraux.
  const pad = value => String(value).padStart(2,'0');
  const duration = ms => {
    const seconds = Math.max(0,Math.ceil(ms / 1000));
    return Math.floor(seconds / 60) + ':' + pad(seconds % 60);
  };
  const angleDiff = (a,b) => Math.abs((((a - b) % 360) + 540) % 360 - 180);
  function feet(value) {
    const flight = /^FL(\d{3})$/.exec(value ?? '');
    if (flight) return Number(flight[1]) * 100;
    const altitude = /^(-?\d+) FT$/.exec(value ?? '');
    return altitude ? Number(altitude[1]) : null;
  }
  function safeToRedraw() {
    return !drag && $('popover').hidden && !$('dialog').open;
  }
  function requestRedraw() {
    redrawPending = true;
    flushRedraw();
  }
  function flushRedraw() {
    if (!redrawPending || !safeToRedraw()) return;
    redrawPending = false;
    renderBoard();
    render_();
  }

  // 1. Suggestions de mouvement à partir des données IVAO.
  const PROGRESSION = {
    ARR:['announced','approach','landClear','goAround','landed','vacated','groundHold','arrivalGround','groundTaxi','onStand'],
    DEP:['parked','filed','localGround','ifrClear','startClear','taxiClear','taxiOut','holding','lineUp','linedUp','takeoffClear',
      'takeoffRoll','airborne','climbing','enRoute','transfer','transferred']
  };
  const SUGGESTION_LABELS = {taxiOut:'ROULAGE',takeoffRoll:'DÉCOLLAGE',airborne:'EN VOL',landed:'ATTERRI',vacated:'PISTE DÉGAGÉE',
    groundTaxi:'ROULAGE ARR.',onStand:'AU PARKING',approach:'APPROCHE',climbing:'MONTÉE',enRoute:'EN ROUTE'};
  function runwayHeading(id) {
    const heading = runwayData(id).heading;
    return heading ?? Number(id.slice(0,2)) * 10;
  }
  let runwayMemo = {key:'',state:null,value:null};
  function runwayContext() {
    const key = Math.floor(Date.now() / 1000) + ':' + state.settings.runways.join(',');
    if (runwayMemo.key !== key || runwayMemo.state !== state) {
      const active = activeRunways();
      const headings = new Map([...new Set([...active,...serviceRunways(),...Object.keys(state.settings.runwayDetails)])]
        .map(id => [id,runwayHeading(id)]));
      runwayMemo = {key,state,value:{active,headings}};
    }
    return runwayMemo.value;
  }
  function alignedRunway(f,tolerance = 20) {
    const hdg = f.ivao?.hdg;
    if (hdg == null) return '';
    if (f.runway && angleDiff(hdg,runwayHeading(f.runway)) <= tolerance) return f.runway;
    const {active,headings} = runwayContext();
    const ordered = [...active,...headings.keys()];
    return ordered.find(id => angleDiff(hdg,headings.get(id)) <= tolerance) ?? '';
  }
  function proposeMovements() { return config.movementMode !== 'auto'; }
  function movementSuggestion(f) {
    if (!f.ivao || f.ivao.absent) return null;
    const {gs,onGround,phase,observedStatus} = f.ivao;
    const order = PROGRESSION[f.flow];
    const index = order.indexOf(f.status);
    if (index < 0) return null;
    const before = status => index < order.indexOf(status);
    const upTo = status => index <= order.indexOf(status);
    let status = '';
    let runway = f.runway;
    let reason = '';
    if (f.flow === 'DEP') {
      const aligned = alignedRunway(f);
      if (onGround === false && upTo('takeoffRoll')) {
        status = 'airborne';
        runway = f.runway || aligned;
        reason = 'Décollé' + (gs != null ? ' · ' + gs + ' kt' : '');
      } else if (onGround !== false && gs >= 40 && aligned && before('takeoffRoll')) {
        status = 'takeoffRoll';
        runway = aligned;
        reason = gs + ' kt · aligné ' + aligned;
      } else if (onGround !== false && gs >= 5 && upTo('startClear')) {
        status = 'taxiOut';
        reason = gs + ' kt au sol';
      }
    } else {
      const aligned = alignedRunway(f);
      if (onGround === true && ['announced','approach','landClear','goAround'].includes(f.status)) {
        status = 'landed';
        runway = f.runway || aligned;
        reason = 'Au sol' + (gs != null ? ' · ' + gs + ' kt' : '');
      } else if (f.status === 'landed' && onGround === true && gs != null && gs <= 40 && f.runway &&
        f.ivao.hdg != null && angleDiff(f.ivao.hdg,runwayHeading(f.runway)) > 35) {
        status = 'vacated';
        reason = 'Cap ' + String(f.ivao.hdg).padStart(3,'0') + '° · hors axe ' + f.runway;
      } else if (['vacated','arrivalGround','groundHold'].includes(f.status) && onGround !== false && gs >= 5) {
        status = 'groundTaxi';
        reason = gs + ' kt au sol';
      } else if (['vacated','arrivalGround','groundTaxi','groundHold'].includes(f.status) && phase === 'On Blocks') {
        status = 'onStand';
        reason = 'Calé au parking';
      }
    }
    if (!status && observedStatus && order.indexOf(observedStatus) > index) {
      status = observedStatus;
      reason = 'Phase IVAO' + (phase ? ' · ' + (NETWORK_PHASES[phase] ?? phase) : '');
    }
    if (!status || status === f.status || !validStates(f.flow,f.rules).includes(status)) return null;
    if (RWY_REQUIRED.includes(status) && !runway) return null;
    const key = status + '|' + runway;
    if (dismissedSuggestions.get(f.id) === key) return null;
    return {status,runway,reason,key,label:SUGGESTION_LABELS[status] ?? STATUS[status][2]};
  }
  function acceptSuggestion(f) {
    const flight = activeFlight(f.id);
    const suggestion = flight && movementSuggestion(flight);
    if (!suggestion) return;
    const changes = {status:suggestion.status};
    if (suggestion.runway && suggestion.runway !== flight.runway) changes.runway = suggestion.runway;
    updateFlight(flight,changes,true);
    toast(flight.callsign + ' · ' + STATUS[suggestion.status][1] + ' validé.');
  }

  // 2. Contrôles de cohérence.
  const CONSPICUITY = new Set(['0000','1000','1200','2000','2200','7000','7500','7600','7700']);
  let airportIndex = null;
  let airportIndexRequested = 0;
  function loadAirportIndex() {
    if (airportIndex || Date.now() - airportIndexRequested < 5 * MINUTE) return;
    airportIndexRequested = Date.now();
    request(CATALOGUE_BASE + 'airports.csv','csv',12 * 60 * MINUTE).then(text => {
      const index = new Map();
      let header;
      let columns;
      parseCsv(text,cells => {
        if (!header) {
          header = cells;
          columns = Object.fromEntries(['icao_code','gps_code','type','latitude_deg','longitude_deg','municipality','name']
            .map(key => [key,header.indexOf(key)]));
          return;
        }
        if (cells[columns.type] === 'closed') return;
        const code = [cells[columns.icao_code],cells[columns.gps_code]].find(value => /^[A-Z]{4}$/.test(value ?? ''));
        if (!code || index.has(code)) return;
        const lat = numeric(cells[columns.latitude_deg]);
        const lon = numeric(cells[columns.longitude_deg]);
        if (lat == null || lon == null) return;
        index.set(code,{lat,lon,city:cells[columns.municipality] ?? '',name:cells[columns.name] ?? ''});
      });
      airportIndex = index;
      requestRedraw();
    }).catch(() => { /* Les contrôles de route restent inactifs sans catalogue. */ });
  }
  function routeBearing(f) {
    if (!airportIndex) {
      loadAirportIndex();
      return null;
    }
    const from = airportIndex.get(f.origin);
    const to = airportIndex.get(f.destination);
    if (!from || !to || f.origin === f.destination) return null;
    return trueBearing(from.lat,from.lon,to.lat,to.lon);
  }
  function semicircularIssue(f) {
    const match = /^FL(\d{3})$/.exec(f.rfl);
    if (!match) return '';
    const fl = Number(match[1]);
    if (f.rules === 'VFR') {
      if (fl > 195) return 'Plan VFR au-dessus du FL195 (' + f.rfl + ').';
      if (fl >= 30 && fl % 10 === 0) return 'Plan VFR avec un niveau IFR (' + f.rfl + ') : niveau en …5 attendu, par exemple FL' + String(fl + 5).padStart(3,'0') + '.';
    }
    if (f.rules !== 'IFR' || fl < 30) return '';
    const bearing = routeBearing(f);
    if (bearing == null || angleDiff(bearing,0) < 8 || angleDiff(bearing,180) < 8) return '';
    const east = bearing < 180;
    const valid = east ? (fl <= 410 ? fl % 20 === 10 : (fl - 450) % 40 === 0) :
      (fl <= 410 ? fl % 20 === 0 : (fl - 430) % 40 === 0);
    if (valid) return '';
    return 'RFL ' + f.rfl + ' contraire à la règle semi-circulaire : route directe ' + String(Math.round(bearing)).padStart(3,'0') +
      '° vrai, niveau ' + (east ? 'impair' : 'pair') + ' attendu.';
  }
  function patternRegex(pattern) {
    return new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g,'\\$&').replace(/\*/g,'.*') + '$');
  }
  function sidRules(airport) {
    return airportConfig(airport).sids.split(/\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')).map(line => {
      const [pattern,...runways] = upper(line).split(/[\s:=,;/]+/).filter(Boolean);
      return {pattern,regex:patternRegex(pattern),runways:runways.filter(r => RUNWAY.test(r))};
    }).filter(rule => rule.pattern && rule.runways.length);
  }
  function procedureName(f) {
    const tokens = upper(f.route).split(/\s+/).filter(Boolean);
    const list = f.flow === 'DEP' ? tokens : tokens.reverse();
    return list.find(token => /^[A-Z]{2,5}\d[A-Z]$/.test(token)) ?? '';
  }
  function sidIssue(f) {
    const procedure = procedureName(f);
    if (!procedure) return '';
    const rule = sidRules(state.settings.airport).find(item => item.regex.test(procedure));
    if (!rule) return '';
    const runways = f.runway ? [f.runway] : runwayContext().active;
    if (!runways.length || runways.some(r => rule.runways.includes(r))) return '';
    return (f.flow === 'DEP' ? 'SID ' : 'STAR ') + procedure + ' prévue pour ' + rule.runways.join('/') +
      (f.runway ? ' et non pour la piste ' + f.runway : ' : aucune de ces pistes n’est en service') + '.';
  }
  function squawkRanges(airport = state.settings.airport) {
    return [...airportConfig(airport).squawkRanges.matchAll(/([0-7]{4})\s*(?:[-–]\s*([0-7]{4}))?/g)].map(([,from,to]) => {
      const start = parseInt(from,8);
      const end = parseInt(to ?? from,8);
      return [Math.min(start,end),Math.max(start,end)];
    });
  }
  const SQUAWK_CHECK_STATES = new Set(['ifrClear','startClear','taxiClear','taxiOut','holding','lineUp','linedUp','takeoffClear','takeoffRoll']);
  function consistencyIssues(f,squawks,ranges) {
    const issues = [];
    const {active} = runwayContext();
    const rfl = semicircularIssue(f);
    if (rfl) issues.push(rfl);
    if (f.rules === 'VFR' && /^FL/.test(f.assigned) && Number(f.assigned.slice(2)) > 195) issues.push('Vol VFR avec un niveau assigné au-dessus du FL195.');
    const sid = sidIssue(f);
    if (sid) issues.push(sid);
    if (f.runway && active.length && !active.includes(f.runway) &&
      (f.flow === 'DEP' ? PROGRESSION.DEP.indexOf(f.status) <= PROGRESSION.DEP.indexOf('takeoffClear') : ['announced','approach','landClear'].includes(f.status))) {
      issues.push('Piste ' + f.runway + ' hors des pistes en service (' + active.join('/') + ').');
    }
    const code = f.squawk;
    if (code && !CONSPICUITY.has(code)) {
      const others = (squawks.get(code) ?? []).filter(other => other.id !== f.id);
      if (others.length) issues.push('Transpondeur ' + code + ' aussi attribué à ' + others.map(other => other.callsign).join(', ') + '.');
      if (ranges.length && f.flow === 'DEP' && SQUAWK_CHECK_STATES.has(f.status)) {
        const value = parseInt(code,8);
        if (!ranges.some(([start,end]) => value >= start && value <= end)) {
          issues.push('Code ' + code + ' hors de la plage du terrain (' + airportConfig().squawkRanges.trim().replace(/\s+/g,' ') + ').');
        }
      }
    }
    const expected = TYPES[f.aircraft];
    if (expected && f.wake && expected !== f.wake) issues.push('Type ' + f.aircraft + ' : sillage ' + expected + ' attendu, ' + f.wake + ' saisi.');
    if (f.aircraft && !f.wake && expected) issues.push('Catégorie de sillage absente : ' + expected + ' pour ' + f.aircraft + '.');
    return issues;
  }

  // 3. Séparation de turbulence de sillage au départ.
  const RECAT_TYPES = Object.fromEntries([
    ['A','A388 A225'],
    ['B','A332 A333 A337 A338 A339 A342 A343 A345 A346 A359 A35K A124 B744 B748 B74S BLCF B772 B773 B778 B779 B77L B77W B788 B789 B78X IL96'],
    ['C','A306 A30B A310 A3ST A400 B752 B753 B762 B763 B764 C17 C5M DC10 E3CF E3TF IL76 K35R MD11'],
    ['D','A318 A319 A320 A321 A19N A20N A21N B736 B737 B738 B739 B37M B38M B39M B3XM BCS1 BCS3 C130 C30J C160 E290 E295 MD81 MD82 MD83 MD87 MD88 MD90'],
    ['E','AT43 AT45 AT72 AT73 AT75 AT76 B461 B462 B463 B712 B732 B733 B734 B735 CL60 CRJ1 CRJ2 CRJ7 CRJ9 CRJX DH8A DH8B DH8C DH8D E135 E145 ' +
      'E170 E175 E190 E195 E75L E75S F70 F100 RJ85 RJ1H SB20 J328 GLEX GL5T GL7T GLF4 GLF5 GLF6 G280 F900 FA7X FA8X F2TH E545 E550 C750 ' +
      'H47 EUFI RFAL MIR2 F16 F18 F35 TOR']
  ].flatMap(([category,types]) => types.split(' ').map(type => [type,category])));
  const RECAT_DEPARTURE = {A:{B:100,C:120,D:140,E:160,F:180},B:{D:100,E:120,F:140},C:{D:80,E:100,F:120},D:{F:120},E:{F:100}};
  const ICAO_DEPARTURE = {J:{H:120,M:180,L:180},H:{M:120,L:120},M:{L:120}};
  function recatCategory(f) {
    if (RECAT_TYPES[f.aircraft]) return RECAT_TYPES[f.aircraft];
    const wake = f.wake || TYPES[f.aircraft];
    return wake === 'L' ? 'F' : wake === 'J' ? 'A' : '';
  }
  function wakeCategory(f) {
    return config.wakeScheme === 'recat' ? recatCategory(f) : f.wake || TYPES[f.aircraft] || '';
  }
  function requiredSpacing(leader,follower) {
    const table = config.wakeScheme === 'recat' ? RECAT_DEPARTURE : ICAO_DEPARTURE;
    const a = wakeCategory(leader);
    const b = wakeCategory(follower);
    if (!a || !b) {
      // Sans type connu, la catégorie OACI sert de repli.
      const fallback = ICAO_DEPARTURE[leader.wake || TYPES[leader.aircraft]]?.[follower.wake || TYPES[follower.aircraft]];
      return fallback ? {seconds:fallback,scheme:'OACI'} : null;
    }
    const seconds = table[a]?.[b];
    return seconds ? {seconds,scheme:config.wakeScheme === 'recat' ? 'RECAT-EU' : 'OACI'} : null;
  }
  function maxSpacing(leader) {
    const table = config.wakeScheme === 'recat' ? RECAT_DEPARTURE : ICAO_DEPARTURE;
    const values = Object.values(table[wakeCategory(leader)] ?? {});
    return values.length ? Math.max(...values) : 0;
  }
  function findFlightByCallsign(callsign) {
    return state.flights.find(f => f.callsign === callsign) ??
      [...state.archive].reverse().find(f => f.callsign === callsign) ?? null;
  }
  function lastDepartures() {
    const runways = new Map();
    for (const movement of state.movements) {
      if (movement.status !== 'takeoffRoll' && movement.status !== 'airborne') continue;
      const at = Date.parse(movement.at);
      const previous = runways.get(movement.runway);
      if (previous && previous.callsign === movement.callsign && at - previous.at < 5 * MINUTE) continue;
      runways.set(movement.runway,{callsign:movement.callsign,at,runway:movement.runway});
    }
    const timers = [];
    for (const departure of runways.values()) {
      const leader = findFlightByCallsign(departure.callsign);
      if (!leader) continue;
      const longest = maxSpacing(leader);
      if (!longest || Date.now() - departure.at > longest * 1000) continue;
      timers.push({...departure,leader,longest});
    }
    return timers;
  }

  // 5 bis. Vieillissement des strips.
  const AGING_STATES = new Set(['startClear','taxiClear','taxiOut','holding','lineUp','linedUp','takeoffClear','takeoffRoll','airborne',
    'climbing','transfer','landClear','goAround','landed','vacated','groundHold','arrivalGround','groundTaxi']);
  function isMovementLog(field) {
    return field.startsWith(FIELDS.status) || field.startsWith('Baie') || field === 'Rang' || field.startsWith('Création') ||
      ['Ajout manuel IVAO','Duplication','Trafic généré','Restauration','Liaison IVAO','Reprise du signal IVAO','Exercice','Synchronisation'].includes(field);
  }
  function lastMoves() {
    const moves = new Map();
    for (const entry of state.log) if (isMovementLog(entry.field)) moves.set(entry.callsign,Date.parse(entry.at));
    return moves;
  }

  // Postes de stationnement.
  const stands = new Map();
  function standCatalogue(airport = state.settings.airport) {
    if (stands.has(airport)) return stands.get(airport);
    let entry = null;
    try {
      const saved = JSON.parse(localStorage.getItem(STAND_KEY + airport) ?? 'null');
      if (saved && Array.isArray(saved.stands) && Date.now() - saved.at < 30 * 24 * 60 * MINUTE) entry = saved;
    } catch { /* Le catalogue sera rechargé. */ }
    stands.set(airport,entry);
    return entry;
  }
  async function loadStands(force = false) {
    const airport = state.settings.airport;
    const reference = state.service?.reference;
    if (!reference) throw new Error('Coordonnées de l’aérodrome indisponibles. Prends le service pour charger les postes.');
    if (!force && standCatalogue(airport)) return standCatalogue(airport);
    const query = '[out:json][timeout:25];(nwr["aeroway"="parking_position"](around:5000,' + reference.join(',') + ');' +
      'nwr["aeroway"="gate"](around:5000,' + reference.join(',') + '););out center tags 800;';
    const response = await fetch('https://overpass-api.de/api/interpreter?data=' + encodeURIComponent(query),
      {signal:AbortSignal.timeout(30000),credentials:'omit'});
    if (!response.ok) throw new Error('Catalogue des postes OpenStreetMap indisponible (HTTP ' + response.status + ').');
    const data = await response.json();
    const seen = new Set();
    const list = [];
    for (const element of data.elements ?? []) {
      const ref = upper(element.tags?.ref ?? element.tags?.name ?? '').replace(/\s+/g,'').slice(0,8);
      const lat = element.lat ?? element.center?.lat;
      const lon = element.lon ?? element.center?.lon;
      if (!/^[A-Z0-9-]{1,8}$/.test(ref) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const kind = element.tags?.aeroway === 'gate' ? 'gate' : 'stand';
      const id = kind + ':' + ref;
      if (seen.has(id)) continue;
      seen.add(id);
      list.push({ref,lat:Math.round(lat * 1e6) / 1e6,lon:Math.round(lon * 1e6) / 1e6,kind});
    }
    const parking = list.filter(item => item.kind === 'stand');
    const entry = {at:Date.now(),stands:(parking.length ? parking : list).map(({ref,lat,lon}) => ({ref,lat,lon}))
      .sort((a,b) => a.ref.localeCompare(b.ref,'fr',{numeric:true}))};
    stands.set(airport,entry);
    try { localStorage.setItem(STAND_KEY + airport,JSON.stringify(entry)); } catch { /* Le catalogue reste en mémoire. */ }
    return entry;
  }
  function standRules(airport = state.settings.airport) {
    return airportConfig(airport).stands.split(/\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')).map(line => {
      const [left,right = ''] = upper(line).split(/\s*(?:->|=>|:|=)\s*/);
      const criteria = left.split(/[\s,;]+/).filter(Boolean);
      const patterns = right.split(/[\s,;]+/).filter(Boolean);
      return {criteria,patterns};
    }).filter(rule => rule.criteria.length && rule.patterns.length);
  }
  function ruleMatches(rule,f) {
    return rule.criteria.some(token => token === '*' ||
      (/^[A-Z]{3}$/.test(token) && f.callsign.startsWith(token)) ||
      (/^[LMHJ]$/.test(token) && (f.wake || TYPES[f.aircraft]) === token) ||
      (/^CAT[A-F]$/.test(token) && recatCategory(f) === token.slice(3)) ||
      (/^[A-Z][A-Z0-9]{1,3}$/.test(token) && token.length === 4 && f.aircraft === token));
  }
  function occupiedStands(exceptId) {
    const used = new Set();
    for (const f of state.flights) {
      if (f.id === exceptId || !isActiveFlight(f)) continue;
      if (f.stand) used.add(f.stand);
      const gate = auroraRecord(f)?.gate;
      if (gate) used.add(upper(gate));
    }
    return used;
  }
  function standCandidates(f,used) {
    const catalogue = standCatalogue()?.stands.map(stand => stand.ref) ?? [];
    const rules = standRules();
    const matching = rules.filter(rule => ruleMatches(rule,f));
    if (!matching.length) return rules.length ? [] : catalogue.filter(ref => !used.has(ref));
    const result = [];
    for (const rule of matching) {
      for (const pattern of rule.patterns) {
        if (pattern.includes('*')) {
          const regex = patternRegex(pattern);
          for (const ref of catalogue) if (regex.test(ref) && !used.has(ref) && !result.includes(ref)) result.push(ref);
        } else if (/^[A-Z0-9-]{1,8}$/.test(pattern) && !used.has(pattern) && !result.includes(pattern)) result.push(pattern);
      }
    }
    return result;
  }
  const STAND_SUGGESTION_STATES = new Set(['approach','landClear','landed','vacated','groundHold','arrivalGround','groundTaxi']);

  // Analyse commune, recalculée au plus une fois par seconde ou à chaque modification.
  function analysis() {
    const key = [state.settings.airport,state.flights.length,state.log.length,state.movements.length,Math.floor(Date.now() / 1000),
      config.movementMode,airportIndex ? 1 : 0].join(':');
    if (cache.key === key && cache.state === state) return cache.data;
    const active = state.flights.filter(isActiveFlight);
    const squawks = new Map();
    for (const f of active) if (f.squawk) squawks.set(f.squawk,[...(squawks.get(f.squawk) ?? []),f]);
    const ranges = squawkRanges();
    const departures = config.wakeTimers ? lastDepartures() : [];
    const moves = config.agingMinutes ? lastMoves() : null;
    const used = occupiedStands();
    const result = new Map();
    for (const f of active) {
      const entry = {suggestion:movementSuggestion(f),issues:config.checks ? consistencyIssues(f,squawks,ranges) : [],wake:null,age:null,stand:''};
      if (f.flow === 'DEP' && ['taxiClear','taxiOut','holding','lineUp','linedUp','takeoffClear'].includes(f.status)) {
        const leader = departures.find(item => item.runway === f.runway && item.callsign !== f.callsign);
        const spacing = leader && requiredSpacing(leader.leader,f);
        if (spacing && Date.now() < leader.at + spacing.seconds * 1000) {
          entry.wake = {until:leader.at + spacing.seconds * 1000,leader:leader.leader,...spacing};
        }
      }
      if (moves && AGING_STATES.has(f.status)) {
        const since = moves.get(f.callsign);
        const minutes = since ? (Date.now() - since) / MINUTE : 0;
        if (since && minutes >= config.agingMinutes) entry.age = {since,level:minutes >= config.agingMinutes * 2 ? 2 : 1};
      }
      if (config.standSuggestions && f.flow === 'ARR' && !f.stand && !auroraRecord(f)?.gate && STAND_SUGGESTION_STATES.has(f.status)) {
        const candidate = standCandidates(f,used)[0];
        if (candidate) {
          entry.stand = candidate;
          used.add(candidate);
        }
      }
      result.set(f.id,entry);
    }
    const data = {flights:result,departures};
    cache = {key,state,data};
    return data;
  }
  function signature() {
    const {flights,departures} = analysis();
    return JSON.stringify([[...flights].map(([id,entry]) => [id,entry.suggestion?.key ?? '',entry.issues.length,
      Boolean(entry.wake),entry.age?.level ?? 0,entry.stand]),departures.map(item => item.runway + item.callsign + item.at),windAdvice()?.key ?? '']);
  }

  // Rendu sur les strips.
  function stripClass(f) {
    const entry = analysis().flights.get(f.id);
    if (!entry) return '';
    return (entry.suggestion ? ' suggesting' : '') + (entry.issues.length ? ' has-issues' : '') + (entry.age ? ' aged-' + entry.age.level : '');
  }
  function stripBanner(f) {
    const suggestion = analysis().flights.get(f.id)?.suggestion;
    if (!suggestion) return '';
    return '<div class="suggest-banner"><button type="button" class="suggest-accept" data-suggest title="' +
      esc('Proposition IVAO · ' + suggestion.reason + ' · Cliquer pour valider : ' + STATUS[suggestion.status][1] +
        (suggestion.runway && suggestion.runway !== f.runway ? ' piste ' + suggestion.runway : '')) + '">→ ' + esc(suggestion.label) + ' ?' +
      (suggestion.runway && suggestion.runway !== f.runway ? ' ' + esc(suggestion.runway) : '') +
      '<small>' + esc(suggestion.reason) + '</small><b>VALIDER</b></button>' +
      '<button type="button" class="suggest-dismiss" data-suggest-dismiss aria-label="Ignorer la proposition" title="Ignorer">×</button></div>';
  }
  function stripBadges(f) {
    const entry = analysis().flights.get(f.id);
    if (!entry) return '';
    const parts = [];
    if (entry.issues.length) {
      parts.push('<button type="button" class="cell check-tag" data-checks title="' + esc(entry.issues.join('\n')) + '">⚠ CONTRÔLE' +
        (entry.issues.length > 1 ? ' ×' + entry.issues.length : '') + '</button>');
    }
    if (entry.wake) {
      parts.push('<span class="cell wake-tag" title="' + esc('Sillage ' + entry.wake.scheme + ' derrière ' + entry.wake.leader.callsign + ' (' +
        (entry.wake.leader.aircraft || '?') + ' · ' + wakeCategory(entry.wake.leader) + ') : ' + duration(entry.wake.seconds * 1000) + ' requis') +
        '">SILLAGE <b data-until="' + entry.wake.until + '">' + duration(entry.wake.until - Date.now()) + '</b></span>');
    }
    if (entry.age) {
      parts.push('<span class="cell age-tag level-' + entry.age.level + '" title="Aucun changement d’état ou de baie depuis ' +
        shortUtc(entry.age.since) + '">⏱ <b data-since="' + entry.age.since + '">' + Math.floor((Date.now() - entry.age.since) / MINUTE) + ' MIN</b></span>');
    }
    if (entry.stand) {
      parts.push('<button type="button" class="cell stand-tag" data-stand-suggest="' + esc(entry.stand) +
        '" title="Proposition de poste · cliquer pour attribuer">POSTE ? ' + esc(entry.stand) + '</button>');
    }
    return parts.join('');
  }
  function onStripButton(f,button) {
    if (button.hasAttribute('data-suggest')) {
      try { acceptSuggestion(f); } catch (error) { toast(error.message); }
      return true;
    }
    if (button.hasAttribute('data-suggest-dismiss')) {
      const suggestion = movementSuggestion(f);
      if (suggestion) dismissedSuggestions.set(f.id,suggestion.key);
      cache.key = '';
      renderBoard();
      return true;
    }
    if (button.hasAttribute('data-checks')) {
      const issues = analysis().flights.get(f.id)?.issues ?? [];
      showPopover('<div class="check-list"><h3>' + esc(f.callsign) + ' · CONTRÔLES DE COHÉRENCE</h3><ul>' +
        issues.map(issue => '<li>' + esc(issue) + '</li>').join('') + '</ul><div class="inline">' +
        '<button class="btn" type="button" data-edit>MODIFIER LE VOL</button><button class="btn" type="button" data-cancel>FERMER</button></div></div>',button);
      $('popover').querySelector('[data-edit]').onclick = () => flightDialog(activeFlight(f.id));
      $('popover').querySelector('[data-cancel]').onclick = () => closePopover(true);
      return true;
    }
    if (button.dataset.standSuggest) {
      try {
        updateFlight(activeFlight(f.id),{stand:button.dataset.standSuggest});
        toast(f.callsign + ' · poste ' + button.dataset.standSuggest + ' attribué.');
      } catch (error) { toast(error.message); }
      return true;
    }
    return false;
  }
  function menuItems(f,anchor,point) {
    const items = [['Clairance de départ (FR / EN)',() => clearanceDialog(f)],['Attribuer un poste…',() => standDialog(f)]];
    const suggestion = movementSuggestion(f);
    if (suggestion) items.unshift(['Valider : ' + STATUS[suggestion.status][1],() => acceptSuggestion(f)]);
    items.push(['Assigner le niveau de croisière (RFL)',() => editField(f,'rfl',anchor,point)]);
    return items;
  }

  // 4. Vent et pistes.
  function windComponents(weather,heading,speed = weather.wind) {
    const angle = (weather.direction - heading) * Math.PI / 180;
    return {head:speed * Math.cos(angle),cross:Math.abs(speed * Math.sin(angle)),side:Math.sin(angle) >= 0 ? 'droite' : 'gauche'};
  }
  function knownRunways() {
    return [...new Set([...serviceRunways(),...Object.keys(state.settings.runwayDetails),...activeRunways()])]
      .filter(id => runwayData(id).heading != null).sort();
  }
  function runwayTitle(id) {
    const weather = freshWeather();
    if (!weather || weather.direction == null || !weather.wind) return '';
    const heading = runwayData(id).heading;
    if (heading == null) return '';
    const {head,cross,side} = windComponents(weather,heading);
    return ' · ' + (head >= 0 ? 'vent de face ' + Math.round(head) : 'vent arrière ' + Math.round(-head)) + ' kt · travers ' +
      Math.round(cross) + ' kt de ' + side + (weather.gust ? ' (rafales ' + weather.gust + ' kt)' : '');
  }
  function windTable(weather) {
    if (!weather || weather.direction == null || weather.wind == null) {
      return '<p class="help">Composantes de vent indisponibles' + (weather?.wind === 0 ? ' : vent calme.' : ' sans direction de vent.') + '</p>';
    }
    const rows = knownRunways().map(id => {
      const heading = runwayData(id).heading;
      const mean = windComponents(weather,heading);
      const gust = weather.gust ? windComponents(weather,heading,weather.gust) : null;
      const tail = mean.head < -0.5;
      const cross = Math.max(mean.cross,gust?.cross ?? 0);
      const flags = [tail && -mean.head > config.tailwindLimit ? 'VENT ARRIÈRE' : '',cross > config.crosswindLimit ? 'TRAVERS FORT' : ''].filter(Boolean);
      return '<tr' + (flags.length ? ' class="wind-bad"' : '') + '><td>' + id + (activeRunways().includes(id) ? ' ●' : '') + '</td><td>' +
        Math.round(heading) + '°</td><td>' + (tail ? 'Arrière ' + Math.round(-mean.head) : 'Face ' + Math.round(mean.head)) +
        (gust ? ' (' + Math.round(Math.abs(gust.head)) + ')' : '') + ' kt</td><td>' + Math.round(mean.cross) + (gust ? ' (' + Math.round(gust.cross) + ')' : '') +
        ' kt ' + mean.side + '</td><td>' + esc(flags.join(' · ') || '—') + '</td></tr>';
    });
    return '<h3 class="wind-title">COMPOSANTES DE VENT PAR QFU</h3>' + (rows.length ?
      '<div class="table-wrap"><table><thead><tr><th>QFU</th><th>Orientation vraie</th><th>Face / arrière (rafales)</th><th>Travers (rafales)</th><th>Alerte</th></tr></thead><tbody>' +
      rows.join('') + '</tbody></table></div><p class="help">● piste en service. Vent arrière toléré : ' + config.tailwindLimit +
      ' kt · travers signalé au-delà de ' + config.crosswindLimit + ' kt (réglages dans Outils).' + (weather.variable ? ' Vent variable ' + esc(weather.variable) + '.' : '') + '</p>' :
      '<p class="help">Aucune orientation de piste connue.</p>');
  }
  function reciprocal(id) {
    const number = (Number(id.slice(0,2)) + 17) % 36 + 1;
    return String(number).padStart(2,'0') + ({L:'R',R:'L',C:'C'}[id.slice(2)] ?? '');
  }
  function windAdvice() {
    const weather = freshWeather();
    if (!weather || weather.direction == null || !weather.wind || weather.wind < 3) return null;
    const tailwinds = activeRunways().map(id => {
      const heading = runwayData(id).heading;
      return heading == null ? null : {id,tail:-windComponents(weather,heading).head};
    }).filter(item => item && item.tail > config.tailwindLimit + 0.5);
    if (!tailwinds.length) return null;
    const known = new Set(knownRunways());
    const alternatives = [...new Set(tailwinds.map(item => reciprocal(item.id)))].filter(id => known.has(id) &&
      windComponents(weather,runwayData(id).heading).head > 0);
    const key = tailwinds.map(item => item.id).join('/') + '|' + Math.round(weather.direction / 10) + '|' + Math.round(weather.wind / 3);
    if (dismissedWind === key) return null;
    return {key,tailwinds,alternatives,weather};
  }

  // Bandeaux : sillage et vent.
  function renderBanners() {
    const container = $('tool-banners');
    if (!container) return;
    const parts = [];
    const advice = windAdvice();
    if (advice) {
      parts.push('<div class="tool-banner wind"><span><b>VENT ARRIÈRE</b> ' + esc(advice.tailwinds.map(item => item.id + ' ' + Math.round(item.tail) + ' kt').join(' · ')) +
        ' — ' + esc(weatherDisplay(advice.weather)) + (advice.alternatives.length ? ' · <b>ENVISAGER ' + esc(advice.alternatives.join('/')) + '</b>' : '') +
        '</span><span class="inline"><button class="btn" type="button" data-banner="wind-details">COMPOSANTES</button>' +
        '<button class="btn" type="button" data-banner="wind-dismiss">IGNORER</button></span></div>');
    }
    for (const departure of analysis().departures) {
      const until = departure.at + departure.longest * 1000;
      parts.push('<div class="tool-banner wake"><span><b>SILLAGE ' + esc(departure.runway) + '</b> · ' + esc(departure.callsign) + ' ' +
        esc((departure.leader.aircraft || '?') + ' (' + (config.wakeScheme === 'recat' ? 'CAT ' : '') + (wakeCategory(departure.leader) || '?') + ')') +
        ' décollé à ' + shortUtc(departure.at,true) + ' · espacement le plus long restant <b data-until="' + until + '"></b></span>' +
        '<small>' + (config.wakeScheme === 'recat' ? 'RECAT-EU' : 'OACI') + ' · départs · +1 min depuis une intersection</small></div>');
    }
    const markup = parts.join('');
    if (container.dataset.markup !== markup) {
      container.dataset.markup = markup;
      container.innerHTML = markup;
    }
    updateCountdowns();
  }
  function updateCountdowns() {
    const time = Date.now();
    for (const element of document.querySelectorAll('[data-until]')) {
      const remaining = Number(element.dataset.until) - time;
      element.textContent = remaining > 0 ? duration(remaining) : 'OK';
      element.closest('.wake-tag')?.classList.toggle('done',remaining <= 0);
    }
    for (const element of document.querySelectorAll('[data-since]')) {
      element.textContent = Math.floor((time - Number(element.dataset.since)) / MINUTE) + ' MIN';
    }
  }

  // Génération de la clairance.
  const PHONETIC = {A:'Alpha',B:'Bravo',C:'Charlie',D:'Delta',E:'Echo',F:'Foxtrot',G:'Golf',H:'Hotel',I:'India',J:'Juliett',K:'Kilo',
    L:'Lima',M:'Mike',N:'November',O:'Oscar',P:'Papa',Q:'Quebec',R:'Romeo',S:'Sierra',T:'Tango',U:'Uniform',V:'Victor',W:'Whiskey',
    X:'X-ray',Y:'Yankee',Z:'Zulu'};
  function spokenProcedure(name) {
    const match = /^([A-Z]{2,5})(\d)([A-Z])$/.exec(name);
    return match ? match[1] + ' ' + match[2] + ' ' + PHONETIC[match[3]] : name;
  }
  function spokenRunway(id,english) {
    const side = id.slice(2);
    const words = english ? {L:'left',R:'right',C:'center'} : {L:'gauche',R:'droite',C:'centre'};
    return id.slice(0,2) + (side ? ' ' + words[side] : '');
  }
  function spokenLevel(value,english) {
    const flight = /^FL(\d{3})$/.exec(value);
    if (flight) return (english ? 'flight level ' : 'niveau ') + Number(flight[1]);
    const altitude = /^(\d+) FT$/.exec(value);
    return altitude ? altitude[1] + (english ? ' feet' : ' pieds') : '';
  }
  function placeName(code) {
    if (!airportIndex) loadAirportIndex();
    const entry = airportIndex?.get(code);
    return entry?.city || entry?.name || code;
  }
  function freeSquawk(f) {
    const ranges = squawkRanges();
    const used = new Set(state.flights.filter(isActiveFlight).filter(other => other.id !== f.id).map(other => other.squawk));
    for (const [start,end] of ranges) {
      for (let value = start; value <= end; value++) {
        const code = value.toString(8).padStart(4,'0');
        if (!used.has(code) && !CONSPICUITY.has(code)) return code;
      }
    }
    return '';
  }
  function clearanceTexts(f) {
    const procedure = procedureName(f);
    const firstPoint = upper(f.route).split(/\s+/).find(token => token && token !== 'DCT' && token !== 'SID' && !/^N\d{4}F\d{3}$/.test(token)) ?? '';
    const runway = f.runway || activeRunways()[0] || '';
    const qnh = freshWeather()?.pressure ?? (state.service ? null : state.settings.qnh);
    const destination = f.destination ? placeName(f.destination) : '';
    const missing = [!f.destination && 'destination',!runway && 'piste',!f.assigned && 'niveau initial',!f.squawk && 'transpondeur',!qnh && 'QNH']
      .filter(Boolean);
    const vfr = f.rules === 'VFR';
    const fr = [f.callsign,
      vfr ? 'autorisé à quitter la zone' + (firstPoint ? ' via ' + firstPoint : '') : 'autorisé ' + (destination || '…'),
      !vfr && (procedure ? 'départ ' + spokenProcedure(procedure) : firstPoint ? 'via ' + firstPoint : ''),
      runway && 'piste ' + spokenRunway(runway,false),
      f.assigned && (vfr ? 'altitude maximale ' : 'montée initiale ') + spokenLevel(f.assigned,false),
      f.squawk && 'transpondeur ' + f.squawk,qnh && 'QNH ' + qnh].filter(Boolean).join(', ') + '.';
    const en = [f.callsign,
      vfr ? 'cleared to leave the control zone' + (firstPoint ? ' via ' + firstPoint : '') : 'cleared to ' + (destination || '…'),
      !vfr && (procedure ? spokenProcedure(procedure) + ' departure' : firstPoint ? 'via ' + firstPoint : ''),
      runway && 'runway ' + spokenRunway(runway,true),
      f.assigned && (vfr ? 'not above ' : 'climb ') + spokenLevel(f.assigned,true),
      f.squawk && 'squawk ' + f.squawk,qnh && 'QNH ' + qnh].filter(Boolean).join(', ') + '.';
    const text = [f.callsign,vfr ? 'CLRD VFR' : 'CLRD TO ' + (f.destination || '…'),procedure ? 'VIA ' + procedure + ' DEP' : firstPoint ? 'VIA ' + firstPoint : '',
      runway && 'RWY ' + runway,f.assigned && (vfr ? 'NOT ABV ' : 'CLB ') + f.assigned.replace(' FT','FT'),f.squawk && 'SQWK ' + f.squawk,
      qnh && 'QNH ' + qnh].filter(Boolean).join(' ');
    return {fr,en,text,missing};
  }
  function clearanceDialog(f) {
    const flight = activeFlight(f.id);
    if (!flight) return;
    const {fr,en,text,missing} = clearanceTexts(flight);
    const code = !flight.squawk ? freeSquawk(flight) : '';
    const block = (label,value,id) => '<div class="clearance-block"><div class="clearance-head"><h3>' + label + '</h3>' +
      '<button class="btn" type="button" data-copy="' + id + '">COPIER</button></div><p class="clearance-text" id="clearance-' + id + '">' + esc(value) + '</p></div>';
    const body = showDialog('CLAIRANCE / ' + flight.callsign,
      (missing.length ? '<p class="help warning-text">À compléter : ' + esc(missing.join(', ')) + '.</p>' : '') +
      block('FRANÇAIS','' + fr,'fr') + block('ENGLISH',en,'en') + block('TEXTE IVAO',text,'text') +
      '<p class="help">Texte préparé à partir du plan de vol : SID repérée dans la route, niveau assigné, transpondeur et QNH du METAR. Vérifie la publication en vigueur avant de lire la clairance.</p>' +
      '<div class="dialog-actions">' + (code ? '<button class="btn" type="button" data-squawk>ATTRIBUER LE CODE ' + code + '</button>' : '') +
      '<button class="btn" type="button" data-edit>MODIFIER LE VOL</button>' +
      (['filed','parked'].includes(flight.status) && validStates(flight.flow,flight.rules).includes('ifrClear') ?
        '<button class="btn primary" type="button" data-cleared>MARQUER CLAIRANCE DÉLIVRÉE</button>' : '') + '</div>');
    body.querySelectorAll('[data-copy]').forEach(button => button.onclick = async () => {
      try {
        await navigator.clipboard.writeText($('clearance-' + button.dataset.copy).textContent);
        button.textContent = 'COPIÉ';
      } catch { toast('Copie impossible : sélectionne le texte manuellement.'); }
    });
    body.querySelector('[data-edit]').onclick = () => flightDialog(activeFlight(flight.id));
    const squawk = body.querySelector('[data-squawk]');
    if (squawk) squawk.onclick = () => {
      try {
        updateFlight(activeFlight(flight.id),{squawk:code});
        clearanceDialog(flight);
      } catch (error) { toast(error.message); }
    };
    const cleared = body.querySelector('[data-cleared]');
    if (cleared) cleared.onclick = () => {
      try {
        updateFlight(activeFlight(flight.id),{status:'ifrClear'},true);
        closeDialog();
      } catch (error) { toast(error.message); }
    };
  }

  // Attribution des postes et mini-carte.
  let mapCache = {airport:'',data:null};
  async function airportMap() {
    const airport = state.settings.airport;
    if (mapCache.airport === airport) return mapCache.data;
    const reference = state.service?.reference;
    const runways = [];
    try {
      const text = await request(CATALOGUE_BASE + 'runways.csv','csv',12 * 60 * MINUTE);
      let header;
      parseCsv(text,cells => {
        if (!header) { header = cells; return; }
        const get = key => cells[header.indexOf(key)];
        if (get('airport_ident') !== airport || get('closed') === '1') return;
        const points = ['le','he'].map(side => [numeric(get(side + '_latitude_deg')),numeric(get(side + '_longitude_deg'))]);
        if (points.flat().every(value => value != null)) runways.push({ids:[get('le_ident'),get('he_ident')],points});
      });
    } catch { /* La carte affiche alors seulement les postes. */ }
    let taxiways = [];
    if (reference) {
      try {
        const query = '[out:json][timeout:25];way["aeroway"="taxiway"](around:4000,' + reference.join(',') + ');out geom 1500;';
        const response = await fetch('https://overpass-api.de/api/interpreter?data=' + encodeURIComponent(query),
          {signal:AbortSignal.timeout(30000),credentials:'omit'});
        if (response.ok) taxiways = ((await response.json()).elements ?? []).map(way => (way.geometry ?? []).map(point => [point.lat,point.lon]))
          .filter(line => line.length > 1);
      } catch { /* Les voies de circulation sont facultatives. */ }
    }
    mapCache = {airport,data:{runways,taxiways}};
    return mapCache.data;
  }
  function mapSvg(data,catalogue,f,proposed) {
    const points = [...catalogue.map(stand => [stand.lat,stand.lon]),...data.runways.flatMap(runway => runway.points)];
    if (!points.length) return '<p class="help">Aucune donnée cartographique pour cet aérodrome.</p>';
    const lat0 = points.reduce((sum,[lat]) => sum + lat,0) / points.length;
    const scaleX = Math.cos(lat0 * Math.PI / 180);
    const xs = points.map(([,lon]) => lon * scaleX);
    const ys = points.map(([lat]) => -lat);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const span = Math.max(Math.max(...xs) - minX,Math.max(...ys) - minY) || 0.01;
    const size = 1000;
    const margin = 30;
    const project = ([lat,lon]) => [margin + (lon * scaleX - minX) / span * (size - 2 * margin),margin + (-lat - minY) / span * (size - 2 * margin)];
    const height = Math.round(margin * 2 + (Math.max(...ys) - minY) / span * (size - 2 * margin));
    const line = list => list.map(point => project(point).map(value => value.toFixed(1)).join(',')).join(' ');
    const used = occupiedStands(f?.id);
    const radius = Math.max(4,Math.min(9,size / Math.sqrt(Math.max(catalogue.length,1)) / 6));
    return '<svg class="airport-map" viewBox="0 0 ' + size + ' ' + height + '" role="img" aria-label="Plan des postes de stationnement">' +
      data.taxiways.map(way => '<polyline class="map-taxiway" points="' + line(way) + '"/>').join('') +
      data.runways.map(runway => '<polyline class="map-runway" points="' + line(runway.points) + '"/>').join('') +
      data.runways.flatMap(runway => runway.points.map((point,i) => {
        const [x,y] = project(point);
        return '<text class="map-runway-label" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '">' + esc(runway.ids[i] ?? '') + '</text>';
      })).join('') +
      catalogue.map(stand => {
        const [x,y] = project([stand.lat,stand.lon]);
        const state_ = stand.ref === f?.stand ? 'current' : stand.ref === proposed ? 'proposed' : used.has(stand.ref) ? 'used' : 'free';
        return '<g class="map-stand ' + state_ + '" data-map-stand="' + esc(stand.ref) + '" tabindex="0" role="button" aria-label="Poste ' + esc(stand.ref) + '">' +
          '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="' + radius.toFixed(1) + '"/><title>' + esc(stand.ref) +
          (state_ === 'used' ? ' · occupé' : '') + '</title>' + (catalogue.length <= 160 || state_ !== 'free' ?
          '<text x="' + (x + radius + 2).toFixed(1) + '" y="' + (y + 4).toFixed(1) + '">' + esc(stand.ref) + '</text>' : '') + '</g>';
      }).join('') + '</svg>';
  }
  async function standDialog(f) {
    const flight = activeFlight(f.id);
    if (!flight) return;
    const used = occupiedStands(flight.id);
    const candidates = standCandidates(flight,used);
    const body = showDialog('POSTE / ' + flight.callsign,
      '<form><div class="settings-grid"><label class="field">Poste attribué<input name="stand" maxlength="8" list="stand-options" autocomplete="off" value="' +
      esc(flight.stand) + '" placeholder="' + esc(candidates[0] ?? 'K12') + '"></label>' +
      '<div class="field">Proposition<div class="inline">' + (candidates.length ? candidates.slice(0,6).map(ref =>
        '<button class="btn" type="button" data-pick="' + esc(ref) + '">' + esc(ref) + '</button>').join('') : '<span class="muted">Aucune</span>') + '</div></div></div>' +
      '<datalist id="stand-options">' + (standCatalogue()?.stands ?? []).map(stand => option(stand.ref,stand.ref)).join('') + '</datalist>' +
      '<p class="help">Règles de ' + esc(state.settings.airport) + ' : ' + esc(standRules().length ? standRules().length + ' règle(s) dans Outils' :
        'aucune règle, premier poste libre du catalogue') + '. Type ' + esc(flight.aircraft || '?') + ' · sillage ' + esc(flight.wake || '?') +
      ' · RECAT ' + esc(recatCategory(flight) || '?') + '.</p>' +
      '<div id="stand-map" class="stand-map"><p class="help">Chargement de la carte…</p></div>' +
      '<div class="inline"><button class="btn" type="button" data-reload-stands>RECHARGER LES POSTES OSM</button></div>' + dialogActions('ATTRIBUER') + '</form>');
    const form = body.querySelector('form');
    body.querySelectorAll('[data-pick]').forEach(button => button.onclick = () => { form.elements.stand.value = button.dataset.pick; });
    onForm(body,(_form,values) => {
      updateFlight(activeFlight(flight.id),{stand:values.get('stand')});
      closeDialog();
    });
    async function drawMap(force) {
      const container = $('stand-map');
      try {
        const catalogue = state.service ? await loadStands(force) : standCatalogue();
        const data = await airportMap();
        if (!container.isConnected) return;
        container.innerHTML = mapSvg(data,catalogue?.stands ?? [],activeFlight(flight.id),candidates[0]) +
          '<p class="help">Postes OpenStreetMap (' + (catalogue?.stands.length ?? 0) + ') · pistes OurAirports. Clique sur un poste pour le choisir. ' +
          '<span class="legend-dot free"></span>libre <span class="legend-dot used"></span>occupé <span class="legend-dot proposed"></span>proposé</p>';
        container.onclick = event => {
          const stand = event.target.closest('[data-map-stand]');
          if (stand) form.elements.stand.value = stand.dataset.mapStand;
        };
        container.onkeydown = event => {
          const stand = event.target.closest('[data-map-stand]');
          if (stand && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            form.elements.stand.value = stand.dataset.mapStand;
          }
        };
        if (!form.elements.stand.list.options.length && catalogue) {
          form.elements.stand.list.innerHTML = catalogue.stands.map(stand => option(stand.ref,stand.ref)).join('');
        }
      } catch (error) {
        if (container.isConnected) container.innerHTML = '<p class="help">' + esc(error.message) + '</p>';
      }
    }
    body.querySelector('[data-reload-stands]').onclick = () => {
      mapCache = {airport:'',data:null};
      drawMap(true);
    };
    drawMap(false);
  }

  // Réglages des outils.
  function toolsDialog() {
    const airport = state.settings.airport;
    const local = airportConfig(airport);
    const body = showDialog('OUTILS DE CONTRÔLE',
      '<form><div class="settings-grid">' +
      '<label class="field">Mouvements observés sur IVAO<select name="movementMode">' +
      option('suggest','Proposer · le contrôleur valide',config.movementMode) + option('auto','Appliquer automatiquement',config.movementMode) + '</select></label>' +
      '<label class="field">Séparation de sillage au départ<select name="wakeScheme">' +
      option('recat','RECAT-EU',config.wakeScheme) + option('icao','OACI · L / M / H / J',config.wakeScheme) + '</select></label>' +
      '<label class="field">Vent arrière toléré · kt<input name="tailwindLimit" type="number" min="0" max="20" value="' + config.tailwindLimit + '"></label>' +
      '<label class="field">Vent de travers signalé · kt<input name="crosswindLimit" type="number" min="5" max="60" value="' + config.crosswindLimit + '"></label>' +
      '<label class="field">Strip immobile signalé après · min (0 = jamais)<input name="agingMinutes" type="number" min="0" max="120" value="' + config.agingMinutes + '"></label>' +
      '</div><div class="bay-visibility-grid">' +
      [['checks','Contrôles de cohérence'],['wakeTimers','Minuteur de sillage'],['standSuggestions','Proposer un poste aux arrivées']].map(([key,label]) =>
        '<label class="bay-visibility-option"><input type="checkbox" name="' + key + '"' + (config[key] ? ' checked' : '') + '>' + label + '</label>').join('') +
      '</div><p class="help">En mode proposition, une fiche IVAO garde son état tant que tu ne valides pas. Les nouvelles fiches sont créées dans l’état observé.</p>' +
      '<div class="subsection"><h3>RÉGLAGES PROPRES À ' + esc(airport) + '</h3>' +
      '<label class="field">Plages de codes transpondeur du terrain<input name="squawkRanges" maxlength="400" placeholder="4201-4277, 5001-5077" value="' +
      esc(local.squawkRanges) + '"></label>' +
      '<label class="field">SID et STAR par piste · une règle par ligne<textarea name="sids" rows="4" maxlength="4000" placeholder="*9H 26R 27L&#10;*9W 08L 09R&#10;OKASI5A 26R">' +
      esc(local.sids) + '</textarea></label>' +
      '<p class="help">Le motif accepte * comme joker. La procédure est cherchée dans la route (forme OKASI9H).</p>' +
      '<label class="field">Règles d’attribution des postes · une règle par ligne<textarea name="stands" rows="4" maxlength="4000" placeholder="AFR HOP : 2E* 2F*&#10;H J : K* M*&#10;CATF : G*&#10;* : *">' +
      esc(local.stands) + '</textarea></label>' +
      '<p class="help">À gauche : compagnie (3 lettres), sillage (L M H J), catégorie RECAT (CATA à CATF), type OACI ou *. À droite : postes ou motifs. La première règle qui correspond l’emporte, et seuls les postes libres sont proposés.</p></div>' +
      '<div class="subsection"><h3>RACCOURCIS CLAVIER</h3>' + shortcutHelp() + '</div>' + dialogActions() + '</form>');
    onForm(body,(_form,values) => {
      const next = sanitizeConfig({...config,
        movementMode:values.get('movementMode'),wakeScheme:values.get('wakeScheme'),tailwindLimit:values.get('tailwindLimit'),
        crosswindLimit:values.get('crosswindLimit'),agingMinutes:values.get('agingMinutes'),
        checks:values.has('checks'),wakeTimers:values.has('wakeTimers'),standSuggestions:values.has('standSuggestions'),
        airports:{...config.airports,[airport]:{squawkRanges:values.get('squawkRanges'),sids:values.get('sids'),stands:values.get('stands')}}});
      const invalid = values.get('squawkRanges').replace(/[0-7]{4}\s*(?:[-–]\s*[0-7]{4})?/g,'').replace(/[\s,;]/g,'');
      validate(!invalid,'Plages de codes : quatre chiffres octaux (0–7), par exemple 4201-4277.');
      config = next;
      saveConfig();
      cache.key = '';
      log('SYSTÈME','Réglages des outils','—',(config.movementMode === 'auto' ? 'Mouvements automatiques' : 'Mouvements proposés') + ' · ' + config.wakeScheme.toUpperCase());
      commit();
      closeDialog();
    });
  }

  // Raccourcis clavier.
  const SHORTCUTS = [['↑ / ↓','Sélectionner le strip précédent / suivant'],['Alt + ↑ / ↓','Monter / descendre le strip dans sa baie'],
    ['Alt + ← / →','Déplacer le strip vers la baie précédente / suivante'],['Entrée','Ouvrir le vol'],['S','Changer l’état'],
    ['R','Assigner une piste'],['A','Altitude ou niveau assigné'],['Q','Transpondeur'],['V ou Espace','Valider la proposition de mouvement'],
    ['C','Clairance'],['P','Poste de stationnement'],['T','Traité / non traité'],['F','Signaler pour attention'],['Suppr','Archiver'],
    ['N','Nouveau vol'],['/','Rechercher'],['Échap','Désélectionner'],['?','Afficher les raccourcis']];
  function shortcutHelp() {
    return '<dl class="shortcut-list">' + SHORTCUTS.map(([keys,label]) => '<dt><kbd>' + esc(keys) + '</kbd></dt><dd>' + esc(label) + '</dd>').join('') + '</dl>';
  }
  function visibleStrips() {
    return [...$('board').querySelectorAll('.strip')];
  }
  function selectedElement() {
    return selectedId ? $('board').querySelector('.strip[data-id="' + CSS.escape(selectedId) + '"]') : null;
  }
  function focusSelection(element) {
    if (!element) return;
    selectStrip(element.dataset.id);
    element.scrollIntoView({block:'nearest'});
    element.querySelector('[data-flight]')?.focus({preventScroll:true});
  }
  function shortcuts(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || $('dialog').open || !$('popover').hidden || drag) return;
    if (event.target.closest('input,textarea,select,[contenteditable],#ai-panel')) return;
    const key = event.key;
    if (key === '?') {
      event.preventDefault();
      showDialog('RACCOURCIS CLAVIER',shortcutHelp());
      return;
    }
    if (key === '/') {
      event.preventDefault();
      $('search').focus();
      return;
    }
    if (key.toLowerCase() === 'n' && !event.altKey) {
      event.preventDefault();
      flightDialog();
      return;
    }
    const strips = visibleStrips();
    const element = selectedElement();
    if ((key === 'ArrowDown' || key === 'ArrowUp') && !event.altKey) {
      if (!strips.length) return;
      event.preventDefault();
      const index = element ? strips.indexOf(element) : -1;
      focusSelection(strips[Math.max(0,Math.min(strips.length - 1,index + (key === 'ArrowDown' ? 1 : -1)))] ?? strips[0]);
      return;
    }
    const f = element && activeFlight(element.dataset.id);
    if (!f) return;
    const field = name => element.querySelector('[data-field="' + name + '"]') ?? element.querySelector('[data-menu]');
    const run = action => {
      event.preventDefault();
      try { action(); } catch (error) { toast(error.message); }
    };
    if (event.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
      const stack = state.flights.filter(item => item.bay === f.bay && isActiveFlight(item));
      const index = stack.indexOf(f);
      const target = key === 'ArrowUp' ? stack[index - 1] : stack[index + 1];
      if (target) run(() => {
        moveFlight(f,f.bay,target.id,key === 'ArrowDown');
        focusSelection(selectedElement());
      });
      return;
    }
    if (event.altKey && (key === 'ArrowLeft' || key === 'ArrowRight')) {
      const order = state.settings.order.filter(id => !state.settings.bays[id].hidden);
      const target = order[order.indexOf(f.bay) + (key === 'ArrowLeft' ? -1 : 1)];
      if (target) run(() => {
        moveFlight(f,target,undefined,false);
        focusSelection(selectedElement());
      });
      return;
    }
    if (event.altKey) return;
    if ((key === 'Enter' || key === ' ') && event.target.closest('button,a,summary')) return;
    switch (key) {
      case 'Enter': run(() => flightDialog(f)); break;
      case 'Escape':
        selectedId = null;
        $('board').querySelector('.selected')?.classList.remove('selected');
        break;
      case 'Delete': run(() => archiveFlight(f)); break;
      case ' ': case 'v': case 'V': run(() => acceptSuggestion(f)); break;
      case 's': case 'S': run(() => editField(f,'status',field('status'))); break;
      case 'r': case 'R': run(() => editField(f,'runway',field('runway'))); break;
      case 'a': case 'A': run(() => editField(f,'assigned',field('assigned'))); break;
      case 'q': case 'Q': run(() => editField(f,'squawk',field('squawk'))); break;
      case 'c': case 'C': run(() => clearanceDialog(f)); break;
      case 'p': case 'P': run(() => standDialog(f)); break;
      case 't': case 'T': run(() => updateFlight(f,{processed:!f.processed})); break;
      case 'f': case 'F': run(() => updateFlight(f,{attention:!f.attention})); break;
      default: break;
    }
  }

  // Fenêtres multiples sur le même poste : état partagé par le stockage local.
  function reloadFromStorage() {
    if (drag) {
      pendingReload = true;
      return;
    }
    pendingReload = false;
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (!saved) return;
      const next = decodeState(JSON.parse(saved));
      if (next.settings.airport !== state.settings.airport && !secondaryWindow) return;
      restoreSessionParameters(next);
      applyBayLayout(next,sharedBayLayout);
      if (!secondaryWindow && state.service && next.service) next.service = state.service;
      state = next;
      if (selectedId && !activeFlight(selectedId)) selectedId = null;
      closePopover();
      render();
      if (typeof efsSync !== 'undefined') efsSync.localChanged();
    } catch { /* Une écriture incomplète sera relue au prochain message. */ }
  }
  function afterSave() {
    cache.key = '';
    channel?.postMessage({type:'saved',from:windowId});
    if (typeof efsSync !== 'undefined') efsSync.localChanged();
  }
  function openTouchWindow() {
    const target = new URL(location.href);
    target.search = '?tactile=1';
    const popup = window.open(target.href,'efs-tactile','popup,width=1280,height=800');
    if (!popup) toast('Le navigateur a bloqué la fenêtre. Autorise les fenêtres surgissantes pour E-Strips.');
  }

  function render_() {
    lastSignature = signature();
    renderBanners();
  }
  function tick() {
    if (pendingReload) reloadFromStorage();
    updateCountdowns();
    const current = signature();
    if (current !== lastSignature) {
      lastSignature = current;
      redrawPending = true;
    }
    flushRedraw();
    if (Math.floor(Date.now() / 1000) % 5 === 0) renderBanners();
  }

  function init() {
    if (secondaryWindow) {
      document.body.classList.add('touch-mode');
      document.title = 'E-Strips · Fenêtre tactile';
    }
    if (distant) {
      document.body.classList.add('touch-mode','distant-mode');
      document.title = 'E-Strips · Poste distant';
    }
    if ('BroadcastChannel' in globalThis) {
      channel = new BroadcastChannel('efs-etat');
      channel.onmessage = event => {
        if (event.data?.type === 'saved' && event.data.from !== windowId) reloadFromStorage();
      };
    }
    document.addEventListener('keydown',shortcuts);
    $('tools-settings').onclick = toolsDialog;
    $('touch-window').onclick = openTouchWindow;
    $('touch-window').hidden = passive;
    $('tool-banners').addEventListener('click',event => {
      const action = event.target.closest('[data-banner]')?.dataset.banner;
      if (action === 'wind-details') weatherDialog();
      if (action === 'wind-dismiss') {
        dismissedWind = windAdvice()?.key ?? '';
        renderBanners();
      }
    });
  }

  return {secondaryWindow,distant,passive,init,tick,afterSave,render:render_,renderBanners,stripClass,stripBanner,stripBadges,onStripButton,menuItems,
    proposeMovements,runwayTitle,windTable,windowId,clearanceDialog,standDialog,
    get config() { return config; },
    // Exposés pour les tests et les autres modules.
    _test:{movementSuggestion,consistencyIssues,requiredSpacing,windComponents,reciprocal,clearanceTexts,squawkRanges,semicircularIssue,
      setAirportIndex:index => { airportIndex = index; },setConfig:value => { config = sanitizeConfig(value); cache.key = ''; }}};
})();
