'use strict';
// Mode formation : scénarios de trafic fictif programmés et rejeu de la session à partir du journal.
const efsTraining = (() => {
  const SCENARIO_KEY = 'atc-efs-workstation.v1.exercice';
  const OPERATORS = ['AFR','EZY','BAW','DLH','KLM','IBE','SWR','TAP','VLG','RYR','HOP','TVF','AUA','SAS','UAE','QTR'];
  const FLEET = [['A320','DCT OKASI'],['A20N','DCT LANVI'],['A321','DCT PILUL'],['B738','DCT NURMO'],['E190','DCT EVX'],
    ['BCS3','DCT ATREX'],['A359','DCT BUBLI'],['B77W','DCT LORNI'],['AT76','DCT ABBEY'],['C172','']];
  const REMOTES = ['LFMN','LFBO','LFML','EGLL','EDDF','EHAM','LEMD','LIRF','LSZH','LSGG','LPPT','EBBR','EKCH','LFBD','LFRS','LFLL'];
  const SCENARIOS = {
    departures:{title:'Vague de départs',text:'Une dizaine de départs IFR en 20 minutes, dont un gros porteur suivi d’avions légers pour travailler le sillage.',
      plan:() => [...Array(10)].map((_,i) => ({at:i * 2,kind:'DEP',heavy:i === 3,light:i === 4}))},
    arrivals:{title:'Vague d’arrivées',text:'Des arrivées annoncées toutes les 2 minutes, à séquencer jusqu’au parking.',
      plan:() => [...Array(8)].map((_,i) => ({at:i * 2,kind:'ARR'}))},
    mixed:{title:'Trafic mixte',text:'Départs et arrivées alternés sur 30 minutes avec un vol VFR et un code transpondeur en double.',
      plan:() => [...Array(12)].map((_,i) => ({at:i * 2.5,kind:i % 2 ? 'ARR' : 'DEP',vfr:i === 5,duplicateSquawk:i === 8}))},
    emergency:{title:'Urgence en approche',text:'Trafic d’arrivée normal, puis un avion affiche 7700 et demande une priorité.',
      plan:() => [{at:0,kind:'ARR'},{at:1,kind:'ARR'},{at:2,kind:'DEP'},{at:4,kind:'ARR',emergencyAfter:3},{at:6,kind:'DEP'},{at:8,kind:'ARR'}]},
    checks:{title:'Plans de vol à corriger',text:'Des départs avec erreurs volontaires : RFL non conforme, sillage incohérent, VFR à un niveau IFR.',
      plan:() => [{at:0,kind:'DEP',wrongRfl:true},{at:1,kind:'DEP',wrongWake:true},{at:2,kind:'DEP',vfr:true,wrongVfr:true},{at:3,kind:'DEP'},{at:4,kind:'DEP',wrongRfl:true}]}
  };
  let scenario = load();

  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(SCENARIO_KEY) ?? 'null');
      if (raw && typeof raw.id === 'string' && Object.hasOwn(SCENARIOS,raw.id) && Array.isArray(raw.events)) return raw;
    } catch { /* Aucun exercice en cours. */ }
    return null;
  }
  function persist() {
    try {
      if (scenario) localStorage.setItem(SCENARIO_KEY,JSON.stringify(scenario));
      else localStorage.removeItem(SCENARIO_KEY);
    } catch { /* L’exercice continue en mémoire. */ }
  }
  const pick = list => list[Math.floor(Math.random() * list.length)];
  function freeCallsign(used) {
    for (let i = 0; i < 200; i++) {
      const callsign = pick(OPERATORS) + (100 + Math.floor(Math.random() * 8900));
      if (!used.has(callsign)) return callsign;
    }
    return '';
  }
  function freeSquawk(used) {
    for (let i = 0; i < 600; i++) {
      const code = '4' + Math.floor(Math.random() * 512).toString(8).padStart(3,'0');
      if (!used.has(code)) return code;
    }
    return '';
  }
  function makeFlight(event) {
    const local = state.settings.airport;
    const used = new Set(state.flights.map(f => f.callsign));
    const squawks = new Set(state.flights.map(f => f.squawk));
    const callsign = freeCallsign(used);
    if (!callsign) return null;
    const [aircraft,route] = event.heavy ? ['B77W','DCT LORNI'] : event.light || event.vfr ? ['C172',''] : pick(FLEET.slice(0,8));
    const remote = pick(REMOTES.filter(code => code !== local));
    const runways = activeRunways();
    const runway = runways.length ? pick(runways) : '';
    const arrival = event.kind === 'ARR';
    const vfr = Boolean(event.vfr);
    let squawk = vfr ? '7000' : freeSquawk(squawks);
    if (event.duplicateSquawk) squawk = state.flights.find(f => f.squawk && f.squawk !== '7000')?.squawk ?? squawk;
    const rfl = vfr ? (event.wrongVfr ? 'FL060' : 'FL055') : event.wrongRfl ? 'FL360' : 'FL' + pick(['310','330','350','370','340','360']);
    const wake = event.wrongWake ? (TYPES[aircraft] === 'H' ? 'L' : 'H') : TYPES[aircraft] ?? 'M';
    const status = arrival ? 'announced' : 'filed';
    return {callsign:callsign.slice(0,7),aircraft,wake,rules:vfr ? 'VFR' : 'IFR',flow:event.kind,runway,squawk,status,bay:bayForStatus(status),
      origin:arrival ? remote : local,destination:arrival ? local : vfr ? local : remote,estimate:utcMinute(arrival ? 12 : 6),
      current:arrival ? 'FL090' : '',assigned:arrival ? 'FL070' : vfr ? '1500 FT' : '5000 FT',speed:arrival ? '250 KT' : '',
      route:vfr ? '' : route,rfl:arrival ? '' : rfl,remarks:'EXERCICE'};
  }
  function inject(event) {
    const input = makeFlight(event);
    if (!input) return;
    const f = addFlight(input,'Exercice');
    if (event.emergencyAfter) scenario.events.push({at:Date.now() + event.emergencyAfter * MINUTE,emergency:f.id});
    toast('Exercice · ' + f.callsign + (event.kind === 'ARR' ? ' annoncé à l’arrivée' : ' dépose un plan de vol') + '.');
  }
  function tick() {
    if (!scenario || efsTools.passive) return;
    if (state.service) {
      // Prise de service IVAO : l’exercice appartient au mode simulation et s’arrête sans toucher au journal réel.
      scenario = null;
      persist();
      toast('Exercice arrêté : il ne tourne qu’en mode simulation.');
      return;
    }
    if (drag || !$('popover').hidden || $('dialog').open) return;
    const due = scenario.events.filter(event => event.at <= Date.now());
    if (!due.length) return;
    scenario.events = scenario.events.filter(event => event.at > Date.now());
    for (const event of due) {
      try {
        if (event.emergency) {
          const f = activeFlight(event.emergency);
          if (f) {
            updateFlight(f,{squawk:'7700',remarks:'EXERCICE · MAYDAY, demande priorité',attention:true});
            toast('Exercice · ' + f.callsign + ' affiche 7700.');
          }
        } else inject(event);
      } catch (error) { toast('Exercice : ' + error.message); }
    }
    if (!scenario.events.length) {
      log('SYSTÈME','Exercice terminé',SCENARIOS[scenario.id].title,'Toutes les injections faites');
      scenario = null;
    }
    persist();
    commit();
  }
  function start(id,speed) {
    validate(!state.service,'Les exercices se déroulent en mode simulation. Quitte la prise de service pour en lancer un.');
    const base = Date.now();
    scenario = {id,events:SCENARIOS[id].plan().map(event => ({...event,at:base + event.at * MINUTE / speed}))};
    log('SYSTÈME','Exercice','—',SCENARIOS[id].title + (speed !== 1 ? ' · ×' + speed : ''));
    persist();
    tick();
    commit();
  }
  function stop() {
    if (!scenario) return;
    log('SYSTÈME','Exercice interrompu',SCENARIOS[scenario.id].title,'—');
    scenario = null;
    persist();
    commit();
  }

  // Rejeu de la session : l’état du tableau est reconstruit à partir du journal.
  const REMOVALS = new Set(['Archivage','Suppression','Suppression automatique IVAO','Sortie de zone IVAO']);
  const CREATIONS = new Set(['Création','Création automatique IVAO','Ajout manuel IVAO','Duplication','Trafic généré','Exercice']);
  function fieldKey(field) {
    const base = field.replace(/ · IVAO$/,'');
    return Object.keys(FIELDS).find(key => FIELDS[key] === base) ?? '';
  }
  function timeline() {
    return [...state.log].sort(sortTime);
  }
  function snapshot(entries,until) {
    const board = new Map();
    const statusByLabel = new Map(Object.entries(STATUS).map(([key,value]) => [value[1],key]));
    let lastIndex = -1;
    entries.forEach((entry,index) => {
      if (Date.parse(entry.at) > until) return;
      lastIndex = index;
      if (entry.callsign === 'SYSTÈME') {
        if (entry.field === 'Remise à zéro' || entry.field === 'Prise de service' || entry.field === 'Import JSON') board.clear();
        return;
      }
      const flight = board.get(entry.callsign) ?? {callsign:entry.callsign,bay:'',status:'',runway:'',squawk:'',assigned:'',lost:false,at:entry.at};
      if (CREATIONS.has(entry.field) || entry.field === 'Synchronisation' && entry.before === '—') {
        const [bay,status] = entry.after.split(' · ');
        Object.assign(flight,{bay,status:statusByLabel.get(status) ?? flight.status,lost:false});
      } else if (REMOVALS.has(entry.field) || (entry.field === 'Synchronisation' && /^(?:Archivé|Retiré)/.test(entry.after))) {
        board.delete(entry.callsign);
        return;
      } else if (entry.field === 'Restauration') {
        flight.bay = entry.after.split(' #')[0];
      } else if (entry.field === 'Signal IVAO') {
        flight.lost = true;
      } else if (entry.field === 'Reprise du signal IVAO' || entry.field === 'Liaison IVAO') {
        flight.lost = false;
      } else if (entry.field === 'Baie' || entry.field === 'Baie · IVAO') {
        flight.bay = entry.after;
      } else if (entry.field === 'Synchronisation') {
        const [bay,status] = entry.after.split(' · ');
        flight.bay = bay;
        flight.status = statusByLabel.get(status) ?? flight.status;
      } else {
        const key = fieldKey(entry.field);
        if (key === 'status') flight.status = statusByLabel.get(entry.after) ?? flight.status;
        else if (['runway','squawk','assigned'].includes(key)) flight[key] = entry.after === '—' ? '' : entry.after;
        else if (key === 'callsign' && entry.after !== entry.callsign) {
          board.delete(entry.callsign);
          flight.callsign = entry.after;
          board.set(entry.after,{...flight,at:entry.at});
          return;
        }
      }
      flight.at = entry.at;
      board.set(flight.callsign,flight);
    });
    return {board,lastIndex};
  }
  function replayDialog() {
    const entries = timeline().filter(entry => entry.callsign !== 'SYSTÈME' || ['Remise à zéro','Prise de service','Import JSON','Exercice','Exercice terminé'].includes(entry.field));
    if (!entries.length) {
      showDialog('REJEU DE LA SESSION','<p class="help">Le journal est vide : rien à rejouer.</p>');
      return;
    }
    const start = Date.parse(entries[0].at);
    const end = Math.max(Date.parse(entries.at(-1).at),start + 1000);
    let position = end;
    let timer = null;
    let speed = 30;
    const body = showDialog('REJEU DE LA SESSION',
      '<div class="replay-controls"><button class="btn" type="button" data-play>LECTURE</button>' +
      '<select aria-label="Vitesse de lecture" data-speed>' + [[10,'×10'],[30,'×30'],[60,'×60'],[300,'×300']].map(([value,label]) => option(String(value),label,'30')).join('') + '</select>' +
      '<input type="range" min="' + start + '" max="' + end + '" step="1000" value="' + end + '" aria-label="Instant du rejeu" data-range>' +
      '<span class="replay-time" data-time></span></div>' +
      '<div class="replay-board" data-board></div><div class="replay-events"><h3 class="wind-title">ÉVÉNEMENTS</h3><ol data-events></ol></div>' +
      '<div class="dialog-actions"><button class="btn" type="button" data-export>EXPORTER LE DÉBRIEFING</button></div>');
    const range = body.querySelector('[data-range]');
    const play = body.querySelector('[data-play]');
    function draw() {
      const {board,lastIndex} = snapshot(entries,position);
      body.querySelector('[data-time]').textContent = new Date(position).toISOString().slice(11,19) + 'Z';
      const order = state.settings.order.map(id => state.settings.bays[id].code);
      const codes = [...new Set([...order,...[...board.values()].map(f => f.bay).filter(Boolean)])];
      body.querySelector('[data-board]').innerHTML = codes.map(code => {
        const flights = [...board.values()].filter(f => f.bay === code);
        if (!flights.length && !order.includes(code)) return '';
        return '<section class="replay-bay"><h3>' + esc(code) + ' · ' + flights.length + '</h3>' + flights.map(f =>
          '<div class="replay-strip' + (position - Date.parse(f.at) < 60000 ? ' changed' : '') + (f.lost ? ' lost' : '') + '"><b>' + esc(f.callsign) + '</b>' +
          esc([f.status ? STATUS[f.status]?.[2] : '',f.runway,f.squawk,f.assigned].filter(Boolean).join(' · ')) + '</div>').join('') + '</section>';
      }).join('');
      const from = Math.max(0,lastIndex - 9);
      body.querySelector('[data-events]').innerHTML = entries.slice(from,lastIndex + 3).map((entry,index) =>
        '<li class="' + (from + index === lastIndex ? 'current' : '') + '" value="' + (from + index + 1) + '">' + esc(entry.at.slice(11,19) + 'Z · ' +
          entry.callsign + ' · ' + entry.field + ' : ' + entry.before + ' → ' + entry.after) + '</li>').join('');
    }
    function stopPlayback() {
      clearInterval(timer);
      timer = null;
      play.textContent = 'LECTURE';
    }
    range.oninput = () => {
      position = Number(range.value);
      draw();
    };
    body.querySelector('[data-speed]').onchange = event => { speed = Number(event.target.value); };
    play.onclick = () => {
      if (timer) return stopPlayback();
      if (position >= end) position = start;
      play.textContent = 'PAUSE';
      timer = setInterval(() => {
        if (!body.isConnected || !$('dialog').open) return stopPlayback();
        position = Math.min(end,position + speed * 250);
        range.value = String(position);
        draw();
        if (position >= end) stopPlayback();
      },250);
    };
    body.querySelector('[data-export]').onclick = () => {
      const lines = ['Horodatage UTC;Indicatif;Champ;Avant;Après',...entries.map(entry =>
        [entry.at,entry.callsign,entry.field,entry.before,entry.after].map(value => '"' + String(value).replace(/"/g,'""') + '"').join(';'))];
      const url = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\r\n')],{type:'text/csv;charset=utf-8'}));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'efs-debriefing-' + state.settings.airport + '-' + now().slice(0,10) + '.csv';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url),30000);
    };
    draw();
  }

  function trainingDialog() {
    const running = scenario ? SCENARIOS[scenario.id] : null;
    const body = showDialog('FORMATION · INSTRUCTEUR',
      '<div class="subsection" style="margin-top:0;padding-top:0;border:0"><h3>SCÉNARIOS DE TRAFIC FICTIF</h3>' +
      (running ? '<p class="help">Exercice en cours : <b>' + esc(running.title) + '</b> · ' + scenario.events.length + ' injection(s) restante(s).</p>' +
        '<div class="inline"><button class="btn danger" type="button" data-stop>ARRÊTER L’EXERCICE</button></div>' :
        (state.service ? '<p class="help warning-text">Les exercices se lancent en mode simulation, hors prise de service IVAO.</p>' : '') +
        '<form><div class="scenario-grid">' + Object.entries(SCENARIOS).map(([id,item],index) =>
          '<label class="scenario-card' + (index === 0 ? ' selected' : '') + '"><span class="inline"><input type="radio" name="scenario" value="' + id + '"' + (index === 0 ? ' checked' : '') +
          '><h3>' + esc(item.title) + '</h3></span><p>' + esc(item.text) + '</p></label>').join('') + '</div>' +
        '<div class="settings-grid" style="margin-top:10px"><label class="field">Rythme<select name="speed">' +
        option('1','Temps réel','1') + option('2','×2','1') + option('4','×4','1') + '</select></label></div>' +
        '<p class="help">Les vols fictifs portent la remarque EXERCICE et sont injectés au fil du temps. Le journal sert ensuite au débriefing.</p>' +
        dialogActions('LANCER L’EXERCICE') + '</form>') + '</div>' +
      '<div class="subsection"><h3>DÉBRIEFING</h3><p class="help">Rejoue la session à partir du journal : position des strips, états et événements minute par minute.</p>' +
      '<div class="inline"><button class="btn" type="button" data-replay>REJOUER LA SESSION</button></div></div>');
    body.querySelector('[data-replay]').onclick = replayDialog;
    const stopButton = body.querySelector('[data-stop]');
    if (stopButton) stopButton.onclick = () => {
      stop();
      trainingDialog();
    };
    const form = body.querySelector('form');
    if (!form) return;
    form.addEventListener('change',() => {
      body.querySelectorAll('.scenario-card').forEach(card => card.classList.toggle('selected',card.querySelector('input').checked));
    });
    onForm(body,(_form,values) => {
      start(values.get('scenario'),Number(values.get('speed')) || 1);
      closeDialog();
      toast('Exercice lancé : ' + SCENARIOS[values.get('scenario')].title + '.');
    });
  }

  function init() {
    $('training').onclick = trainingDialog;
    if (efsTools.passive) $('training').hidden = true;
    setInterval(tick,1000);
  }
  return {init,replayDialog,get scenario() { return scenario; }};
})();
