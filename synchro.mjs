// Relais WebSocket pour partager les strips entre plusieurs postes E-Strips (SOL, TWR, APP…).
// Implémentation minimale de RFC 6455 sans dépendance : messages texte, ping, fermeture.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 1024 * 1024;
const MAX_CLIENTS = 24;
const MAX_ENTRIES = 800;
const MAX_MOVEMENTS = 400;
const TOMBSTONE_AGE = 60 * 60 * 1000;
const ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5}$/;
// Le relais sert aussi la page aux téléphones et tablettes du réseau local, seulement par adresse IP
// (un nom de domaine inconnu pourrait viser le relais par rebond DNS).
const LAN_HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|localhost):\d{2,5}$/;
const PAGES = new Map([
  ['/index.html',['index.html','text/html; charset=utf-8']],
  ['/timezone-lookup.js',['timezone-lookup.js','text/javascript; charset=utf-8']],
  ['/assistant.js',['assistant.js','text/javascript; charset=utf-8']],
  ['/assistant.css',['assistant.css','text/css; charset=utf-8']],
  ['/outils.js',['outils.js','text/javascript; charset=utf-8']],
  ['/outils.css',['outils.css','text/css; charset=utf-8']],
  ['/synchro.js',['synchro.js','text/javascript; charset=utf-8']],
  ['/formation.js',['formation.js','text/javascript; charset=utf-8']]
]);
const ID = /^[\w-]{1,80}$/;
const ROOM = /^(?:SIM-)?[A-Z]{4}$/;
export const SYNC_CODE = /^[A-Za-z0-9-]{6,40}$/;

let hub = null;

function digest(value) {
  return createHash('sha256').update(String(value)).digest();
}
export function lanAddresses() {
  return Object.values(networkInterfaces()).flat()
    .filter(item => item && item.family === 'IPv4' && !item.internal).map(item => item.address);
}
function sameHostOrigin(req) {
  const host = req.headers.host ?? '';
  return LAN_HOST.test(host) && req.headers.origin === 'http://' + host;
}
async function servePage(req,res) {
  const reply = (status,body,type = 'text/plain; charset=utf-8',extra = {}) => {
    res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
      'Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin','X-Frame-Options':'DENY',...extra});
    res.end(body);
  };
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405,'Méthode non autorisée.');
    if (!LAN_HOST.test(req.headers.host ?? '')) return reply(403,'Ouvre le poste distant par l’adresse IP du PC hôte.');
    const url = new URL(req.url,'http://' + req.headers.host);
    if (url.pathname === '/' || (url.pathname === '/index.html' && !url.searchParams.has('distant'))) {
      return reply(302,'','text/plain; charset=utf-8',{Location:'/index.html?distant=1'});
    }
    if (url.pathname.startsWith('/api/')) {
      return reply(404,JSON.stringify({error:'Indisponible sur un poste distant : utilise le PC hôte.'}),'application/json; charset=utf-8');
    }
    const page = PAGES.get(url.pathname);
    if (!page) return reply(404,'Page introuvable.');
    return reply(200,req.method === 'HEAD' ? '' : await readFile(new URL(page[0],import.meta.url)),page[1]);
  } catch {
    if (!res.headersSent) reply(500,'Erreur du relais.');
  }
}
export function syncStatus() {
  return {hosting:Boolean(hub),port:hub?.port ?? null,addresses:hub ? lanAddresses() : [],
    clients:hub ? [...hub.clients].filter(client => client.room).length : 0};
}

function frame(opcode,payload = Buffer.alloc(0)) {
  const length = payload.length;
  const head = length < 126 ? Buffer.from([0x80 | opcode,length]) :
    length < 65536 ? Buffer.from([0x80 | opcode,126,length >> 8,length & 255]) :
      Buffer.concat([Buffer.from([0x80 | opcode,127]),(() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
  return Buffer.concat([head,payload]);
}
function send(client,message) {
  if (client.socket.writable) client.socket.write(frame(1,Buffer.from(JSON.stringify(message))));
}
function close(client,code = 1000) {
  if (client.closed) return;
  client.closed = true;
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code);
  try { client.socket.end(frame(8,payload)); } catch { client.socket.destroy(); }
}

function compareRev(a,b) {
  return a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
}
function validRev(rev) {
  return Array.isArray(rev) && rev.length === 2 && Number.isSafeInteger(rev[0]) && rev[0] > 0 &&
    typeof rev[1] === 'string' && rev[1].length >= 1 && rev[1].length <= 40;
}
function room(name) {
  if (!hub.rooms.has(name)) hub.rooms.set(name,{entries:new Map(),movements:[]});
  return hub.rooms.get(name);
}
function peers(name) {
  return [...hub.clients].filter(client => client.room === name).map(client => ({position:client.position,client:client.id}));
}
function broadcast(name,message,except) {
  for (const client of hub.clients) if (client.room === name && client !== except) send(client,message);
}
function prune(target) {
  const limit = Date.now() - TOMBSTONE_AGE;
  for (const [id,entry] of target.entries) if (entry.removed && entry.at < limit) target.entries.delete(id);
}

function handleMessage(client,text) {
  let message;
  try { message = JSON.parse(text); } catch { return close(client,1007); }
  if (!message || typeof message !== 'object') return close(client,1007);
  if (!client.room) {
    if (message.type !== 'hello') return close(client,1008);
    const valid = typeof message.code === 'string' && SYNC_CODE.test(message.code) &&
      timingSafeEqual(digest(message.code),hub.codeHash);
    if (!valid) {
      const failures = (hub.failures.get(client.address) ?? []).filter(at => Date.now() - at < 60000);
      failures.push(Date.now());
      hub.failures.set(client.address,failures);
      send(client,{type:'error',message:'Code de session incorrect.'});
      return close(client,1008);
    }
    if (typeof message.room !== 'string' || !ROOM.test(message.room) || typeof message.client !== 'string' || !ID.test(message.client)) {
      send(client,{type:'error',message:'Présentation du poste invalide.'});
      return close(client,1008);
    }
    client.id = message.client;
    client.position = typeof message.position === 'string' ? message.position.trim().slice(0,24) || 'POSTE' : 'POSTE';
    client.follow = message.follow === true;
    // Un poste distant rejoint la salle des postes principaux, quel que soit son propre aérodrome.
    const leader = client.follow ? [...hub.clients].find(other => other.room && !other.follow) : null;
    client.room = leader?.room ?? message.room;
    const target = room(client.room);
    prune(target);
    send(client,{type:'welcome',room:client.room,peers:peers(client.room),entries:[...target.entries.values()],movements:target.movements});
    broadcast(client.room,{type:'peers',peers:peers(client.room)},client);
    return;
  }
  if (message.type === 'hello') {
    // Changement d’aérodrome : le poste rejoint une autre salle.
    if (typeof message.room !== 'string' || !ROOM.test(message.room)) return close(client,1008);
    const previous = client.room;
    client.room = message.room;
    broadcast(previous,{type:'peers',peers:peers(previous)});
    const target = room(client.room);
    prune(target);
    send(client,{type:'welcome',room:client.room,peers:peers(client.room),entries:[...target.entries.values()],movements:target.movements});
    broadcast(client.room,{type:'peers',peers:peers(client.room)},client);
    if (!client.follow) {
      // Les postes distants suivent le poste principal qui change d’aérodrome.
      for (const other of hub.clients) if (other.follow && other.room === previous) send(other,{type:'follow',room:client.room});
    }
    return;
  }
  if (message.type !== 'update') return;
  const target = room(client.room);
  const accepted = [];
  for (const entry of Array.isArray(message.entries) ? message.entries.slice(0,MAX_ENTRIES) : []) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !ID.test(entry.id) || !validRev(entry.rev)) continue;
    if (!entry.removed && (!entry.data || typeof entry.data !== 'object')) continue;
    if (JSON.stringify(entry).length > 16384) continue;
    const existing = target.entries.get(entry.id);
    if (existing && compareRev(existing.rev,entry.rev) >= 0) continue;
    if (!existing && target.entries.size >= MAX_ENTRIES) prune(target);
    if (!existing && target.entries.size >= MAX_ENTRIES) continue;
    const stored = {...entry,at:Date.now(),from:client.position};
    target.entries.set(entry.id,stored);
    accepted.push(stored);
  }
  const movements = [];
  for (const movement of Array.isArray(message.movements) ? message.movements.slice(0,100) : []) {
    if (!movement || typeof movement !== 'object' || JSON.stringify(movement).length > 400) continue;
    const key = movement.at + '|' + movement.callsign + '|' + movement.status;
    if (target.movements.some(item => item.at + '|' + item.callsign + '|' + item.status === key)) continue;
    target.movements.push(movement);
    movements.push(movement);
  }
  if (target.movements.length > MAX_MOVEMENTS) target.movements.splice(0,target.movements.length - MAX_MOVEMENTS);
  if (accepted.length || movements.length) broadcast(client.room,{type:'update',from:client.position,entries:accepted,movements},client);
}

function readFrames(client,chunk) {
  client.buffer = Buffer.concat([client.buffer,chunk]);
  while (client.buffer.length >= 2) {
    const first = client.buffer[0];
    const second = client.buffer[1];
    const opcode = first & 0x0f;
    if (!(second & 0x80)) return close(client,1002);
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (client.buffer.length < 4) return;
      length = client.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (client.buffer.length < 10) return;
      const big = client.buffer.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE)) return close(client,1009);
      length = Number(big);
      offset = 10;
    }
    if (length > MAX_MESSAGE) return close(client,1009);
    if (client.buffer.length < offset + 4 + length) return;
    const mask = client.buffer.subarray(offset,offset + 4);
    const payload = Buffer.from(client.buffer.subarray(offset + 4,offset + 4 + length));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    client.buffer = client.buffer.subarray(offset + 4 + length);
    if (opcode === 8) return close(client);
    if (opcode === 9) { client.socket.write(frame(10,payload)); continue; }
    if (opcode === 10) continue;
    if (opcode === 1 || opcode === 0) {
      if (opcode === 1) client.fragments = [];
      client.fragments.push(payload);
      if (client.fragments.reduce((sum,item) => sum + item.length,0) > MAX_MESSAGE) return close(client,1009);
      if (first & 0x80) {
        const text = Buffer.concat(client.fragments).toString('utf8');
        client.fragments = [];
        handleMessage(client,text);
      }
      continue;
    }
    return close(client,1003);
  }
}

function upgrade(req,socket) {
  const reject = status => {
    socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  };
  const address = socket.remoteAddress ?? '';
  const failures = (hub.failures.get(address) ?? []).filter(at => Date.now() - at < 60000);
  if (failures.length >= 5) return reject('429 Too Many Requests');
  if (req.url !== '/sync' || (req.headers.upgrade ?? '').toLowerCase() !== 'websocket' ||
    req.headers['sec-websocket-version'] !== '13' || !/^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] ?? '')) {
    return reject('400 Bad Request');
  }
  if (!ORIGIN.test(req.headers.origin ?? '') && !sameHostOrigin(req)) return reject('403 Forbidden');
  if (hub.clients.size >= MAX_CLIENTS) return reject('503 Service Unavailable');
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  const client = {socket,address,buffer:Buffer.alloc(0),fragments:[],room:null,position:'',id:'',follow:false,closed:false};
  hub.clients.add(client);
  const hello = setTimeout(() => { if (!client.room) close(client,1008); },8000);
  const heartbeat = setInterval(() => { if (client.socket.writable) client.socket.write(frame(9)); },25000);
  socket.on('data',chunk => {
    try { readFrames(client,chunk); } catch { close(client,1011); }
  });
  const cleanup = () => {
    clearTimeout(hello);
    clearInterval(heartbeat);
    if (!hub?.clients.delete(client)) return;
    if (client.room) broadcast(client.room,{type:'peers',peers:peers(client.room)});
  };
  socket.on('close',cleanup);
  socket.on('error',() => socket.destroy());
}

export async function startHub(code,port = Number(process.env.EFS_SYNC_PORT || 4311)) {
  if (!SYNC_CODE.test(code ?? '')) throw Object.assign(new Error('Code de session : 6 à 40 lettres, chiffres ou tirets.'),{status:422});
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Object.assign(new Error('Port de synchronisation invalide.'),{status:422});
  if (hub) {
    hub.codeHash = digest(code);
    return syncStatus();
  }
  const server = createServer(servePage);
  const next = {server,port,codeHash:digest(code),clients:new Set(),rooms:new Map(),failures:new Map()};
  server.on('upgrade',(req,socket) => {
    if (hub !== next) return socket.destroy();
    upgrade(req,socket);
  });
  await new Promise((resolve,reject) => {
    server.once('error',error => reject(Object.assign(new Error(error.code === 'EADDRINUSE' ?
      'Le port ' + port + ' est déjà utilisé.' : 'Impossible d’ouvrir le relais multi-postes.'),{status:409})));
    server.listen(port,'0.0.0.0',resolve);
  });
  hub = next;
  return syncStatus();
}
export async function stopHub() {
  if (!hub) return syncStatus();
  const current = hub;
  hub = null;
  for (const client of current.clients) close(client,1001);
  await new Promise(resolve => current.server.close(() => resolve()));
  for (const client of current.clients) client.socket.destroy();
  return syncStatus();
}
