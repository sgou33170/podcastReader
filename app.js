'use strict';
const $ = id => document.getElementById(id);
const audio = $('audio');
const AUDIO_EXT = /\.(mp3|opus)$/i;
const canPickDir = 'showDirectoryPicker' in window;

/* ---------- Stockage (IndexedDB) ---------- */
const dbReady = new Promise((ok, ko) => {
  const r = indexedDB.open('podcasts', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('progress'); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => ko(r.error);
});
async function idb(store, mode, fn) {
  const db = await dbReady;
  return new Promise((ok, ko) => {
    const tx = db.transaction(store, mode), req = fn(tx.objectStore(store));
    tx.oncomplete = () => ok(req.result);
    tx.onerror = tx.onabort = () => ko(tx.error);
  });
}
const getKV = k => idb('kv', 'readonly', s => s.get(k));
const setKV = (k, v) => idb('kv', 'readwrite', s => s.put(v, k));

/* ---------- État ---------- */
let root = null;            // FileSystemDirectoryHandle choisi
let sessionFiles = null;    // mode de secours : chemin -> File, perdu à la fermeture
let episodes = [];          // { path, folder, name, size, mtime }
let current = null;         // épisode affiché dans le lecteur
let ready = false;          // vrai une fois la position restaurée (sinon on écraserait la position sauvée)
let loadId = 0;
let url = null;
let sleepAt = 0;
const progress = new Map(); // chemin -> { pos, dur, done }
const settings = { sort: 'newest', hideDone: false, speed: '1', autoNext: true, last: null };
const saveSettings = () => setKV('settings', { ...settings });

const message = text => { $('message').textContent = text; };
function fmt(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/* ---------- Bibliothèque ---------- */
function toEpisode(path, file) {
  const i = path.lastIndexOf('/');
  return { path, folder: i < 0 ? '' : path.slice(0, i),
    name: path.slice(i + 1).replace(AUDIO_EXT, '').replace(/_/g, ' '), size: file.size, mtime: file.lastModified };
}

async function walk(dir, prefix, out) {
  const jobs = [];
  for await (const h of dir.values()) {
    if (h.name.startsWith('.')) continue;
    if (h.kind === 'directory') jobs.push(walk(h, prefix + h.name + '/', out));
    else if (AUDIO_EXT.test(h.name))
      jobs.push(h.getFile().then(f => out.push(toEpisode(prefix + h.name, f)), () => {})); // fichier illisible : ignoré
  }
  await Promise.all(jobs);
}

// À appeler depuis un geste utilisateur si l'autorisation doit être redemandée.
async function ensureAccess() {
  if (sessionFiles) return true;
  if (!root) return false;
  if (await root.queryPermission({ mode: 'read' }) === 'granted') return true;
  return await root.requestPermission({ mode: 'read' }) === 'granted';
}

let scanning = false;
async function scan() {
  if (scanning) return;
  scanning = true;
  message('Lecture du dossier…');
  try {
    const found = [];
    await walk(root, '', found);
    episodes = found;
    await setKV('library', episodes);
    render();
  } catch (e) {
    console.error(e);
    message('Impossible de lire le dossier. Touchez « Choisir le dossier » pour le sélectionner à nouveau.');
  } finally { scanning = false; }
}

async function chooseFolder() {
  if (!canPickDir) return $('picker').click();
  try {
    root = await showDirectoryPicker({ id: 'podcasts', mode: 'read' });
  } catch (e) {
    if (e.name !== 'AbortError') message('Dossier refusé par le navigateur : ' + e.message);
    return;
  }
  await setKV('root', root);
  navigator.storage?.persist?.();
  await scan();
}

$('picker').onchange = () => {
  const files = [...$('picker').files].filter(f => AUDIO_EXT.test(f.name));
  if (!files.length) return message('Aucun fichier .mp3 ou .opus dans ce dossier.');
  sessionFiles = new Map(files.map(f => [(f.webkitRelativePath || f.name).replace(/^[^/]*\/(?=.)/, ''), f]));
  episodes = [...sessionFiles].map(([p, f]) => toEpisode(p, f));
  setKV('library', episodes);
  render();
};

async function getFile(ep) {
  if (sessionFiles) {
    const f = sessionFiles.get(ep.path);
    if (!f) throw new DOMException('', 'NotFoundError');
    return f;
  }
  const parts = ep.path.split('/'), file = parts.pop();
  let dir = root;
  for (const p of parts) dir = await dir.getDirectoryHandle(p);
  return (await dir.getFileHandle(file)).getFile();
}

/* ---------- Liste ---------- */
const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });
const compare = {
  newest: (a, b) => b.mtime - a.mtime || collator.compare(a.name, b.name),
  oldest: (a, b) => a.mtime - b.mtime || collator.compare(a.name, b.name),
  name: (a, b) => collator.compare(a.name, b.name),
};
const sorted = () => [...episodes].sort((a, b) => collator.compare(a.folder, b.folder) || compare[settings.sort](a, b));
const rows = new Map();

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
}

function updateRow(ep) {
  const r = ep && rows.get(ep.path);
  if (!r) return;
  const p = progress.get(ep.path) || {};
  r.row.classList.toggle('done', !!p.done);
  r.row.classList.toggle('current', current?.path === ep.path);
  const started = !p.done && p.pos > 0 && p.dur > 0;
  r.info.textContent = [new Date(ep.mtime).toLocaleDateString('fr'), p.dur ? fmt(p.dur) : `${(ep.size / 1e6).toFixed(0)} Mo`,
    p.done ? 'écouté' : started ? `reste ${fmt(p.dur - p.pos)}` : ''].filter(Boolean).join(' · ');
  r.bar.hidden = !started;
  r.bar.value = started ? p.pos / p.dur : 0;
  r.mark.textContent = p.done ? '✓' : '○';
  r.mark.setAttribute('aria-label', p.done ? 'Marquer comme non écouté' : 'Marquer comme écouté');
}

function render() {
  const q = $('search').value.trim().toLocaleLowerCase('fr');
  const shown = sorted().filter(e => (!q || e.path.toLocaleLowerCase('fr').includes(q) || e.name.toLocaleLowerCase('fr').includes(q))
    && !(settings.hideDone && progress.get(e.path)?.done));
  const frag = document.createDocumentFragment();
  rows.clear();
  let folder = '';
  for (const ep of shown) {
    if (ep.folder !== folder) frag.append(el('h2', '', folder = ep.folder));
    const row = el('div', 'ep'), open = el('button', 'open'), info = el('span', 'info'), bar = el('progress'), mark = el('button', 'mark');
    open.append(el('span', 'name', ep.name), info, bar);
    open.onclick = () => playEpisode(ep);
    mark.onclick = () => toggleDone(ep);
    row.append(open, mark);
    frag.append(row);
    rows.set(ep.path, { row, info, bar, mark });
    updateRow(ep);
  }
  $('list').replaceChildren(frag);
  $('filters').hidden = !episodes.length;
  $('refresh').hidden = !root;
  $('choose').textContent = episodes.length ? 'Dossier' : 'Choisir le dossier';
  message(shown.length ? '' : episodes.length ? 'Aucun épisode ne correspond.'
    : root ? 'Aucun fichier .mp3 ou .opus dans ce dossier.'
    : 'Touchez « Choisir le dossier » et sélectionnez le répertoire de vos podcasts. Android interdit la racine du téléphone et le dossier Download lui-même : utilisez un sous-dossier, par exemple « Podcasts ».');
}

function saveProgress(ep, p) {
  progress.set(ep.path, p);
  updateRow(ep);
  return idb('progress', 'readwrite', s => s.put(p, ep.path)).catch(console.error);
}
function toggleDone(ep) {
  const p = progress.get(ep.path) || { pos: 0, dur: 0 };
  saveProgress(ep, { ...p, pos: 0, done: !p.done });
}
let lastSave = 0;
function savePosition() {
  if (!ready || !current || audio.ended) return;
  lastSave = Date.now();
  // Ouvrir un épisode déjà écouté sans l'avancer ne change pas son état.
  if (audio.currentTime < 1 && progress.get(current.path)?.done) return;
  saveProgress(current, { pos: audio.currentTime, dur: audio.duration || 0, done: false });
}

/* ---------- Lecture ---------- */
function showInPlayer(ep) {
  const prev = current;
  current = ep;
  ready = false;
  updateRow(prev); updateRow(ep);
  const p = progress.get(ep.path) || {};
  $('player').hidden = false;
  $('title').textContent = ep.name;
  $('seek').max = p.dur || 0;
  $('seek').value = p.pos || 0;
  $('pos').textContent = fmt(p.pos);
  $('dur').textContent = fmt(p.dur);
}

async function playEpisode(ep) {
  if (ready && current?.path === ep.path) return audio.play().catch(console.error);
  const id = ++loadId;
  savePosition();
  audio.pause();
  showInPlayer(ep);
  try {
    if (!await ensureAccess()) {
      return message(canPickDir ? 'Accès au dossier refusé. Touchez un épisode pour réessayer.'
        : 'Touchez « Dossier » pour sélectionner à nouveau vos podcasts ; les positions sont conservées.');
    }
    const file = await getFile(ep);
    if (id !== loadId) return; // un autre épisode a été choisi entre-temps
    message('');
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(file);
    audio.src = url;
    audio.playbackRate = audio.defaultPlaybackRate = +settings.speed;
    settings.last = ep.path;
    saveSettings();
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({
      title: ep.name, artist: ep.folder || 'Mes podcasts', artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }] });
    await audio.play();
  } catch (e) {
    if (id !== loadId || e.name === 'AbortError') return;
    console.error(e);
    message(e.name === 'NotFoundError' ? `Fichier introuvable : ${ep.name}. Touchez « Actualiser ».` : `Lecture impossible : ${ep.name}`);
  }
}

function togglePlay() {
  if (!ready) return current && playEpisode(current);
  audio.paused ? audio.play().catch(console.error) : audio.pause();
}
function seekTo(t) {
  if (!ready) return;
  audio.currentTime = Math.min(Math.max(0, t), audio.duration || 0);
  savePosition();
}
function neighbour(step) {
  const list = sorted().filter(e => e.folder === current?.folder);
  let i = list.findIndex(e => e.path === current?.path);
  if (i < 0) return null;
  // Suivant : on saute les épisodes déjà écoutés.
  do i += step; while (step > 0 && list[i] && progress.get(list[i].path)?.done);
  return list[i] || null;
}
function go(step) { const ep = neighbour(step); if (ep) playEpisode(ep); }

function showPosition() {
  $('pos').textContent = fmt(audio.currentTime);
  if (!seeking) $('seek').value = audio.currentTime;
}
function syncMediaSession() {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
  if (ready && Number.isFinite(audio.duration))
    navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: audio.playbackRate });
}

audio.onloadedmetadata = () => {
  const p = progress.get(current.path);
  if (p && !p.done && p.pos > 0 && p.pos < audio.duration - 2) audio.currentTime = p.pos;
  ready = true;
  $('seek').max = audio.duration;
  $('dur').textContent = fmt(audio.duration);
  showPosition(); syncMediaSession();
};
audio.ondurationchange = () => {
  if (ready && Number.isFinite(audio.duration)) { $('seek').max = audio.duration; $('dur').textContent = fmt(audio.duration); syncMediaSession(); }
};
audio.ontimeupdate = () => {
  if (!ready) return;
  showPosition();
  if (Date.now() - lastSave > 5000 && !audio.paused) savePosition();
  if (sleepAt && Date.now() >= sleepAt && !audio.paused) { resetSleep(); audio.pause(); }
};
audio.onplay = audio.onpause = () => {
  $('playIcon').setAttribute('d', audio.paused ? 'M7 4v16l13-8z' : 'M6 4h4v16H6zM14 4h4v16h-4z');
  $('play').setAttribute('aria-label', audio.paused ? 'Lecture' : 'Pause');
  if (audio.paused) savePosition();
  syncMediaSession();
};
audio.onseeked = audio.onratechange = syncMediaSession;
audio.onended = () => {
  const next = neighbour(1);
  saveProgress(current, { pos: 0, dur: audio.duration, done: true });
  if ($('sleep').value === 'end') return resetSleep();
  if (settings.autoNext && next) playEpisode(next);
};
audio.onerror = () => {
  if (!audio.src) return;
  ready = false;
  message(`Lecture impossible : ${current?.name}`);
};

/* ---------- Commandes ---------- */
let seeking = false;
$('seek').oninput = () => { seeking = true; $('pos').textContent = fmt($('seek').value); };
$('seek').onchange = () => { seeking = false; seekTo(+$('seek').value); };
$('play').onclick = togglePlay;
$('back').onclick = () => seekTo(audio.currentTime - 15);
$('fwd').onclick = () => seekTo(audio.currentTime + 30);
$('choose').onclick = chooseFolder;
$('refresh').onclick = async () => {
  if (await ensureAccess()) await scan();
  else message('Accès au dossier refusé.');
};
$('search').oninput = render;
$('sort').onchange = () => { settings.sort = $('sort').value; saveSettings(); render(); };
$('hideDone').onchange = () => { settings.hideDone = $('hideDone').checked; saveSettings(); render(); };
$('autoNext').onchange = () => { settings.autoNext = $('autoNext').checked; saveSettings(); };
$('speed').onchange = () => { settings.speed = $('speed').value; audio.playbackRate = audio.defaultPlaybackRate = +settings.speed; saveSettings(); };
function resetSleep() { sleepAt = 0; $('sleep').value = '0'; }
$('sleep').onchange = () => { const min = +$('sleep').value; sleepAt = min > 0 ? Date.now() + min * 60000 : 0; };

document.addEventListener('visibilitychange', () => { if (document.hidden) savePosition(); });
window.addEventListener('pagehide', savePosition);

if ('mediaSession' in navigator) {
  const actions = {
    play: togglePlay, pause: () => audio.pause(),
    seekbackward: d => seekTo(audio.currentTime - (d.seekOffset || 15)),
    seekforward: d => seekTo(audio.currentTime + (d.seekOffset || 30)),
    seekto: d => seekTo(d.seekTime), previoustrack: () => go(-1), nexttrack: () => go(1),
  };
  for (const [name, fn] of Object.entries(actions)) {
    try { navigator.mediaSession.setActionHandler(name, fn); } catch { /* action non prise en charge */ }
  }
}

/* ---------- Démarrage ---------- */
(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.error);
  const [savedRoot, library, savedSettings, keys, values] = await Promise.all([
    getKV('root'), getKV('library'), getKV('settings'),
    idb('progress', 'readonly', s => s.getAllKeys()), idb('progress', 'readonly', s => s.getAll())]);
  root = canPickDir && savedRoot || null;
  episodes = library || [];
  Object.assign(settings, savedSettings);
  keys.forEach((k, i) => progress.set(k, values[i]));
  for (const id of ['sort', 'speed']) $(id).value = settings[id];
  for (const id of ['hideDone', 'autoNext']) $(id).checked = settings[id];
  render();
  const last = episodes.find(e => e.path === settings.last);
  if (last) showInPlayer(last);
  if (root && await root.queryPermission({ mode: 'read' }) === 'granted') await scan();
})().catch(e => { console.error(e); message('Erreur au démarrage : ' + e.message); });
