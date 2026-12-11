'use strict';

/* ===================== Protecció contra errors i versions barrejades ===================== */

const VERSIO_APP = '20';

function netejarIRecarregar() {
  // Esborra els fitxers del programa guardats al mòbil (NO les dades dels llibres) i torna a carregar
  const feines = [];
  if ('serviceWorker' in navigator) feines.push(navigator.serviceWorker.getRegistrations().then(rs => Promise.all(rs.map(r => r.unregister()))));
  if (window.caches) feines.push(caches.keys().then(ks => Promise.all(ks.map(k => caches.delete(k)))));
  Promise.all(feines).catch(() => {}).finally(() => location.reload());
}

function mostrarError(text) {
  let caixa = document.getElementById('caixa-error');
  if (!caixa) {
    caixa = document.createElement('div');
    caixa.id = 'caixa-error';
    caixa.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:99;background:#b71c1c;color:#fff;padding:12px;border-radius:8px;font:14px system-ui;';
    caixa.innerHTML = '<b>Hi ha hagut un error</b><div id="caixa-error-text" style="margin:6px 0;word-break:break-word"></div>' +
      '<button style="background:#fff;color:#b71c1c;border:0;border-radius:6px;padding:8px 12px;font-weight:600">Reparar i tornar a carregar</button>';
    caixa.querySelector('button').onclick = netejarIRecarregar;
    document.body.appendChild(caixa);
  }
  const t = document.getElementById('caixa-error-text');
  if (!t.textContent.includes(text)) t.textContent = (t.textContent ? t.textContent + ' | ' : '') + text;
}

window.addEventListener('error', e => mostrarError(`${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})`));
window.addEventListener('unhandledrejection', e => mostrarError(String(e.reason?.message || e.reason)));

// Si la pàgina i el programa són de versions diferents, es repara sol una vegada.
function desajust() {
  let fet = false;
  try { fet = sessionStorage.getItem('reparat') === VERSIO_APP; sessionStorage.setItem('reparat', VERSIO_APP); } catch { /* res */ }
  if (!fet) netejarIRecarregar();
  else mostrarError('Els fitxers de l\'app són de versions diferents. Espera uns minuts i torna a obrir l\'app.');
}
if (document.body.dataset.versio !== VERSIO_APP) desajust();

function on(selector, event, funcio) {
  const el = document.querySelector(selector);
  if (!el) { desajust(); return; }
  el.addEventListener(event, funcio);
}


/* ===================== Base de dades (al mòbil) ===================== */

const BD_NOM = 'biblioteca';
let bd;

function obrirBD() {
  return new Promise((ok, ko) => {
    const peticio = indexedDB.open(BD_NOM, 1);
    peticio.onupgradeneeded = () => {
      const d = peticio.result;
      if (!d.objectStoreNames.contains('llibres')) d.createObjectStore('llibres', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('portades')) d.createObjectStore('portades');
    };
    peticio.onsuccess = () => ok(peticio.result);
    peticio.onerror = () => ko(peticio.error);
  });
}

function tx(magatzems, mode, feina) {
  return new Promise((ok, ko) => {
    const t = bd.transaction(magatzems, mode);
    let resultat;
    Promise.resolve(feina(t)).then(r => { resultat = r; });
    t.oncomplete = () => ok(resultat);
    t.onerror = () => ko(t.error);
    t.onabort = () => ko(t.error || new Error('Operació cancel·lada'));
  });
}

function req(peticio) {
  return new Promise((ok, ko) => { peticio.onsuccess = () => ok(peticio.result); peticio.onerror = () => ko(peticio.error); });
}

const totsElsLlibres = () => tx('llibres', 'readonly', t => req(t.objectStore('llibres').getAll()));
const idsAmbPortada = () => tx('portades', 'readonly', t => req(t.objectStore('portades').getAllKeys()));
const desarLlibre = (ll) => {
  ll.modificat = new Date().toISOString();
  return tx('llibres', 'readwrite', t => { t.objectStore('llibres').put(ll); }).then(() => marcarPendent(ll.id));
};
const llegirPortada = (id) => tx('portades', 'readonly', t => req(t.objectStore('portades').get(id)));
const desarPortada = (id, blob) => tx('portades', 'readwrite', t => { t.objectStore('portades').put(blob, id); });
const treureLlibreBD = (id) => tx(['llibres', 'portades'], 'readwrite', t => {
  t.objectStore('llibres').delete(id); t.objectStore('portades').delete(id);
});
const esborrarLlibreBD = (id) => treureLlibreBD(id).then(() => marcarEsborrat(id));

/* ===================== Estat de l'app ===================== */

let llibres = [];
let ambPortada = new Set();       // ids dels llibres que tenen portada
const filtre = { estat: '', tipus: 'Llibre', text: '', ordre: 'titol', categoria: '', serie: '' };
const urlsPortades = new Map();   // id -> URL de la imatge ja carregada
let actual = null;                // llibre que es mostra a la fitxa
let editant = null;               // còpia del llibre que s'edita
let novaPortada = null;           // imatge triada al formulari
let conversio = null;             // { vull: llibre } quan passem un llibre de "Vull" a la biblioteca
let modeVista = llegirPreferencia('modeVista', 'quadricula');

/* ----- Qui fa servir l'app: cada persona té les seves dades de lectura ----- */
// Cada llibre té:
//   propietat: 'Tinc' o 'Vull' (compartit)
//   afegitPer: qui l'ha afegit ('nestor' o 'ale')
//   lectors: { nestor: {estat, dataInici, dataFinal, nota}, ale: {...} }  (dades de cadascú)
const PERSONES = { nestor: 'Néstor', ale: 'Ale' };
let usuari = PERSONES[llegirPreferencia('usuari', '')] ? llegirPreferencia('usuari', '') : null;
const nomDe = (u) => PERSONES[u] || '';
const altra = () => Object.keys(PERSONES).find(u => u !== usuari);

// Dades de lectura d'una persona (si no n'hi ha, el llibre és pendent)
function lec(ll, u = usuari) {
  return { estat: 'Pendent', dataInici: null, dataFinal: null, nota: null, ...((ll.lectors || {})[u] || {}) };
}
const esVull = (ll) => ll.propietat === 'Vull';
// Text de l'estat tal com es veu (per a la persona actual)
const estatText = (ll) => esVull(ll) ? 'Vull aconseguir-lo' : lec(ll).estat;

// Converteix un llibre del format antic (estat, dates i nota al llibre) al nou. Les dades antigues són d'en Néstor.
function migrar(ll) {
  if (ll.propietat) return false;
  ll.propietat = ll.estat === 'Vull aconseguir-lo' ? 'Vull' : 'Tinc';
  if (ll.propietat === 'Vull') ll.afegitPer = 'nestor';
  else ll.lectors = { nestor: { estat: ll.estat === 'Llegit' ? 'Llegit' : 'Pendent',
    dataInici: ll.dataInici || null, dataFinal: ll.dataFinal || null, nota: ll.nota ?? null } };
  if (!ll.afegitPer) ll.afegitPer = null;
  delete ll.estat; delete ll.dataInici; delete ll.dataFinal; delete ll.nota;
  return true;
}

const $ = (s) => document.querySelector(s);
const colla = new Intl.Collator('ca', { sensitivity: 'base', numeric: true });

function llegirPreferencia(clau, perDefecte) {
  try { return localStorage.getItem(clau) || perDefecte; } catch { return perDefecte; }
}
function desarPreferencia(clau, valor) {
  try { localStorage.setItem(clau, valor); } catch { /* no passa res */ }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function avis(text) {
  const a = $('#avis'); a.textContent = text; a.hidden = false;
  clearTimeout(avis.t); avis.t = setTimeout(() => { a.hidden = true; }, 3500);
}

function carregant(text) {
  if (text === false) { $('#carregant').hidden = true; return; }
  $('#carregant-text').textContent = text; $('#carregant').hidden = false;
}

function estrelles(n) {
  if (n == null) return '';
  const plenes = Math.floor(n), mitja = n % 1 !== 0;
  return '★'.repeat(plenes) + (mitja ? '½' : '') + '☆'.repeat(5 - plenes - (mitja ? 1 : 0));
}

function dataCurta(iso) {
  if (!iso) return '';
  const [a, m, d] = iso.split('-'); return `${d}/${m}/${a}`;
}

function normalitzar(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/* ===================== ISBN ===================== */

// Deixa només xifres (i la X final dels ISBN-10) i ho passa tot a ISBN-13.
function isbn13(text) {
  const net = String(text || '').toUpperCase().replace(/[^0-9X]/g, '');
  if (/^97[89]\d{10}$/.test(net)) return net;
  if (/^\d{9}[\dX]$/.test(net)) {
    const base = '978' + net.slice(0, 9);
    let suma = 0;
    for (let i = 0; i < 12; i++) suma += Number(base[i]) * (i % 2 ? 3 : 1);
    return base + ((10 - (suma % 10)) % 10);
  }
  return null;
}

function semblaISBN(text) { return isbn13(text) !== null; }

function llibreAmbISBN(isbn) {
  const i13 = isbn13(isbn);
  return i13 ? llibres.find(l => isbn13(l.isbn) === i13) : null;
}

/* ===================== Internet: Open Library i Google Books ===================== */

async function demanarJSON(url, segons = 12) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), segons * 1000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function descarregarImatge(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    if (!blob.type.startsWith('image/') || blob.size < 1000) throw new Error('No és una imatge');
    return await reduirImatge(blob);
  } finally { clearTimeout(t); }
}

const portadaOL = (idPortada, mida = 'M') => `https://covers.openlibrary.org/b/id/${idPortada}-${mida}.jpg`;

// Google Books: sense clau gairebé sempre diu que s'ha esgotat la quota. Amb una clau pròpia (gratuïta) funciona.
const clauGoogle = () => llegirPreferencia('clauGoogle', '').trim();
function urlGoogle(consulta, max = 1) {
  const clau = clauGoogle();
  return `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(consulta)}&maxResults=${max}` + (clau ? `&key=${encodeURIComponent(clau)}` : '');
}
function dadesGoogle(v) {
  const isbn = (v.industryIdentifiers || []).find(x => x.type === 'ISBN_13')?.identifier
    || (v.industryIdentifiers || []).find(x => x.type === 'ISBN_10')?.identifier || null;
  return { titol: v.title + (v.subtitle ? ': ' + v.subtitle : ''), autors: v.authors || [], editorial: v.publisher || null,
    dataPublicacio: v.publishedDate || null, pagines: v.pageCount || null, sinopsi: v.description || null, isbn,
    miniatura: (v.imageLinks?.thumbnail || v.imageLinks?.smallThumbnail || '').replace('http:', 'https:') || null };
}

// Busca les dades d'un llibre pel seu ISBN. Torna null si no el troba enlloc.
async function buscarPerISBN(isbn) {
  const i13 = isbn13(isbn) || isbn;
  let d = null;
  try {
    const r = await demanarJSON(`https://openlibrary.org/api/books?bibkeys=ISBN:${i13}&jscmd=data&format=json`);
    const x = r['ISBN:' + i13];
    if (x) {
      d = {
        titol: x.title + (x.subtitle ? ': ' + x.subtitle : ''),
        autors: (x.authors || []).map(a => a.name),
        editorial: x.publishers?.[0]?.name || null,
        dataPublicacio: x.publish_date || null,
        pagines: x.number_of_pages || null,
        portadaUrl: x.cover?.large || x.cover?.medium || null,
      };
    }
  } catch { /* provem Google */ }
  if (!d || !d.pagines || !d.editorial || !d.sinopsi) {
    try {
      const g = await demanarJSON(urlGoogle('isbn:' + i13));
      const v = g.items?.[0]?.volumeInfo;
      if (v) {
        const x = dadesGoogle(v);
        d = d || { titol: x.titol, autors: x.autors };
        d.editorial = d.editorial || x.editorial;
        d.dataPublicacio = d.dataPublicacio || x.dataPublicacio;
        d.pagines = d.pagines || x.pagines;
        d.sinopsi = d.sinopsi || x.sinopsi;
      }
    } catch { /* Google de vegades no respon: no passa res */ }
  }
  if (d) d.isbn = i13;
  return d;
}

// Busca llibres per text (títol i autor). Torna una llista de resultats d'Open Library.
async function buscarPerText(text, autor) {
  const camps = 'key,title,author_name,cover_i,first_publish_year,number_of_pages_median,publisher';
  let url = `https://openlibrary.org/search.json?fields=${camps}&limit=20&`;
  url += autor ? `title=${encodeURIComponent(text)}&author=${encodeURIComponent(autor)}` : `q=${encodeURIComponent(text)}`;
  const r = await demanarJSON(url, 15);
  return r.docs || [];
}

/* ===================== Navegació ===================== */
// Cada pantalla queda a l'historial perquè el botó "enrere" del mòbil funcioni.

const vistes = ['llista', 'fitxa', 'form', 'menu', 'escaner', 'cercaweb', 'senseportada', 'estadistiques', 'autors', 'classificar'];

function mostrarVista(nom) {
  vistes.forEach(v => { $('#vista-' + v).hidden = (v !== nom); });
  window.scrollTo(0, nom === 'llista' ? (mostrarVista.scrollLlista || 0) : 0);
}

function anarA(nom, dades = {}, substituir = false) {
  if (!$('#vista-llista').hidden) mostrarVista.scrollLlista = window.scrollY;
  // n = quantes pantalles hi ha per sobre de la llista principal
  const n = (history.state?.n || 0) + (substituir ? 0 : 1);
  if (substituir) history.replaceState({ v: nom, ...dades, n }, '');
  else history.pushState({ v: nom, ...dades, n }, '');
  pintarVista({ v: nom, ...dades });
}

function pintarVista(estat) {
  const v = estat?.v || 'llista';
  if (v !== 'escaner') aturarCamera();
  if (['llista', 'fitxa', 'menu', 'estadistiques', 'senseportada', 'autors', 'classificar'].includes(v)) conversio = null;
  tancarModals();
  if (v === 'fitxa') { actual = llibres.find(l => l.id === estat.id); if (!actual) return pintarVista({}); pintarFitxa(); }
  if (v === 'form' && !editant) return pintarVista({});
  if (v === 'menu') pintarMenu();
  if (v === 'senseportada') pintarSensePortada();
  if (v === 'estadistiques') pintarEstadistiques();
  if (v === 'autors') pintarAutorsRepetits();
  if (v === 'classificar') { classif.desfer = []; pintarClassificar(); }
  if (v === 'escaner') { mostrarVista(v); return iniciarCamera(); }
  mostrarVista(v);
}

let enTornar = null;   // feina pendent per quan acabem de tornar enrere
window.addEventListener('popstate', e => {
  if (e.state?.v !== 'form') { editant = null; novaPortada = null; }
  pintarVista(e.state);
  if (enTornar) { const f = enTornar; enTornar = null; f(); }
});

document.querySelectorAll('[data-tornar]').forEach(b => b.addEventListener('click', () => history.back()));

function tancarModals() { $('#full-afegir').hidden = true; $('#panell-portades').hidden = true; $('#panell-filtres').hidden = true; }

/* ===================== Llista ===================== */

function cognom(ll) {
  const a = (ll.autors && ll.autors[0]) || '';
  const parts = a.trim().split(/\s+/);
  return (parts[parts.length - 1] || '') + ' ' + a;
}

// Pestanyes: '' = Tots (els que tinc), 'Llegit', 'Pendent' (segons qui ets) i 'Vull' (a part)
function aLaPestanya(ll, pestanya) {
  if (pestanya === 'Vull') return esVull(ll);
  if (esVull(ll)) return false;
  return !pestanya || lec(ll).estat === pestanya;
}

function llibresFiltrats(ambEstat = true) {
  const t = normalitzar(filtre.text.trim());
  return llibres.filter(ll =>
    (!ambEstat || aLaPestanya(ll, filtre.estat)) &&
    (!filtre.tipus || ll.tipus === filtre.tipus) &&
    (!filtre.categoria || (ll.categories || []).includes(filtre.categoria)) &&
    (!filtre.serie || ll.serie === filtre.serie) &&
    (!t || normalitzar([ll.titol, (ll.autors || []).join(' '), ll.serie].join(' ')).includes(t))
  );
}

function ordenar(llista) {
  const o = filtre.ordre;
  return llista.sort((a, b) => {
    if (filtre.serie) return (a.numSerie ?? 9999) - (b.numSerie ?? 9999) || colla.compare(a.titol, b.titol);
    if (o === 'autor') return colla.compare(cognom(a), cognom(b)) || colla.compare(a.titol, b.titol);
    if (o === 'nota') return (lec(b).nota ?? -1) - (lec(a).nota ?? -1) || colla.compare(a.titol, b.titol);
    if (o === 'lectura') return (lec(b).dataFinal || '').localeCompare(lec(a).dataFinal || '') || colla.compare(a.titol, b.titol);
    if (o === 'alta') return (b.dataAlta || '').localeCompare(a.dataAlta || '') || b.id.localeCompare(a.id);
    return colla.compare(a.titol, b.titol);
  });
}

const observador = new IntersectionObserver(entrades => {
  entrades.forEach(e => {
    if (!e.isIntersecting) return;
    observador.unobserve(e.target);
    posarPortada(e.target.dataset.id, e.target);
  });
}, { rootMargin: '400px' });

async function urlPortada(id) {
  if (urlsPortades.has(id)) return urlsPortades.get(id);
  const blob = await llegirPortada(id);
  const url = blob ? URL.createObjectURL(blob) : null;
  urlsPortades.set(id, url);
  return url;
}

function oblidarPortada(id) {
  const vella = urlsPortades.get(id); if (vella) URL.revokeObjectURL(vella);
  urlsPortades.delete(id);
}

async function posarPortada(id, contenidor) {
  const url = await urlPortada(id);
  if (!url) return;
  contenidor.querySelector('.sense')?.remove();
  contenidor.insertAdjacentHTML('afterbegin', `<img src="${url}" alt="" loading="lazy">`);
}

function pintarLlista() {
  // Comptadors de cada pestanya (tenint en compte la cerca i el tipus)
  const base = llibresFiltrats(false);
  document.querySelectorAll('#pestanyes button').forEach(b => {
    const e = b.dataset.estat;
    b.querySelector('span').textContent = base.filter(ll => aLaPestanya(ll, e)).length;
    b.classList.toggle('actiu', e === filtre.estat);
  });

  document.querySelectorAll('#selector-tipus button').forEach(b => b.classList.toggle('actiu', b.dataset.tipus === filtre.tipus));
  pintarXips();
  $('#buit').hidden = llibres.length > 0;
  const graella = $('#graella');
  $('#barra-vull').hidden = !(filtre.estat === 'Vull' && llibresFiltrats().length);
  graella.classList.toggle('mode-llista', modeVista === 'llista');
  document.querySelectorAll('#commutador-vista button').forEach(b => b.classList.toggle('actiu', b.dataset.mode === modeVista));
  graella.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const ll of ordenar(llibresFiltrats())) {
    const b = document.createElement('button');
    b.className = 'targeta';
    const serie = ll.serie ? ll.serie + (ll.numSerie != null ? ' #' + ll.numSerie : '') : '';
    const meu = lec(ll), vull = esVull(ll);
    const qui = vull ? [ll.afegitPer ? 'Ho vol ' + nomDe(ll.afegitPer) : '', ll.recomanacio || ''].filter(Boolean).join(' · ') : '';
    const marca = !vull && meu.estat === 'Llegit' ? '<span class="marca-llegit" aria-label="Llegit"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>' : '';
    b.innerHTML = `<div class="coberta" data-id="${esc(ll.id)}"><div class="sense">${esc(ll.titol)}</div>${marca}</div>
      <div class="textos"><div class="t">${esc(ll.titol)}</div>
      <div class="a">${esc((ll.autors || []).join(', '))}</div>
      ${serie ? `<div class="s">${esc(serie)}</div>` : ''}
      ${qui ? `<div class="s">${esc(qui)}</div>` : ''}
      ${!vull && meu.nota != null ? `<div class="e">${estrelles(meu.nota)}</div>` : ''}</div>`;
    b.addEventListener('click', () => anarA('fitxa', { id: ll.id }));
    // Mantenir premut: recomanar
    b.addEventListener('contextmenu', e => { e.preventDefault(); recomanar(ll); });
    frag.appendChild(b);
    if (ambPortada.has(ll.id)) observador.observe(b.querySelector('.coberta'));
  }
  graella.appendChild(frag);
}

on('#pestanyes', 'click', e => {
  const b = e.target.closest('button'); if (!b) return;
  filtre.estat = b.dataset.estat; pintarLlista(); window.scrollTo(0, 0);
});
on('#cerca', 'input', e => { filtre.text = e.target.value; pintarLlista(); });
on('#selector-tipus', 'click', e => {
  const b = e.target.closest('button'); if (!b || filtre.tipus === b.dataset.tipus) return;
  filtre.tipus = b.dataset.tipus; filtre.categoria = ''; filtre.serie = '';
  mostrarVista.scrollLlista = 0; pintarLlista(); window.scrollTo(0, 0);
});
on('#ordre', 'change', e => { filtre.ordre = e.target.value; pintarLlista(); });
on('#btn-menu', 'click', () => anarA('menu'));
on('#commutador-vista', 'click', e => {
  const b = e.target.closest('button'); if (!b) return;
  modeVista = b.dataset.mode;
  desarPreferencia('modeVista', modeVista);
  pintarLlista();
});



/* ===================== Recomanar un llibre (targeta per compartir) ===================== */

function carregarImatge(url) {
  return new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = url; });
}

async function crearTargeta(ll) {
  const W = 1080, H = 1350;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#f4f1ea'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#2f3e46'; ctx.fillRect(0, 0, W, 520);

  // Portada (o una de generada si no en té)
  let url = await urlPortada(ll.id), temporal = null;
  if (!url) { temporal = URL.createObjectURL(await generarPortada(ll.titol, (ll.autors || []).join(', '))); url = temporal; }
  const img = await carregarImatge(url);
  if (temporal) URL.revokeObjectURL(temporal);
  const altP = 760, ampleP = Math.min(620, Math.round(img.naturalWidth * altP / img.naturalHeight));
  const x = (W - ampleP) / 2, y = 90;
  ctx.save(); ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 30; ctx.shadowOffsetY = 10;
  ctx.fillStyle = '#fff'; ctx.fillRect(x, y, ampleP, altP); ctx.restore();
  ctx.drawImage(img, x, y, ampleP, altP);

  // Títol, autor i nota
  ctx.textAlign = 'center'; ctx.fillStyle = '#22282c';
  let mida = 64, linies;
  do { ctx.font = `bold ${mida}px system-ui, sans-serif`; linies = partirText(ctx, ll.titol, W - 140); mida -= 4; }
  while (linies.length > 3 && mida > 36);
  let yt = y + altP + 110;
  linies.slice(0, 3).forEach(l => { ctx.fillText(l, W / 2, yt); yt += mida * 1.2; });
  const autors = (ll.autors || []).join(', ');
  if (autors) {
    ctx.font = '42px system-ui, sans-serif'; ctx.fillStyle = '#6b7378';
    partirText(ctx, autors, W - 140).slice(0, 2).forEach(l => { ctx.fillText(l, W / 2, yt + 10); yt += 52; });
  }
  const nota = esVull(ll) ? null : lec(ll).nota;
  if (nota != null) {
    ctx.font = '56px system-ui, sans-serif'; ctx.fillStyle = '#e0a100';
    ctx.fillText(estrelles(nota), W / 2, Math.min(yt + 80, H - 40));
  }
  return new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.88));
}

async function recomanar(ll) {
  if (!ll) return;
  carregant('Preparant la recomanació...');
  try {
    const blob = await crearTargeta(ll);
    const autors = (ll.autors || []).join(', ');
    const text = `Et recomano «${ll.titol}»${autors ? ', de ' + autors : ''}.`;
    const nomFitxer = 'recomanacio-' + normalitzar(ll.titol).replace(/[^a-z0-9]+/g, '-').slice(0, 40) + '.jpg';
    const fitxer = new File([blob], nomFitxer, { type: 'image/jpeg' });
    carregant(false);
    if (navigator.canShare && navigator.canShare({ files: [fitxer] })) {
      await navigator.share({ files: [fitxer], text, title: ll.titol });
    } else {
      // Si el mòbil no pot compartir imatges, la desa a Baixades i comparteix el text
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = nomFitxer;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      if (navigator.share) await navigator.share({ text, title: ll.titol });
      else avis('Imatge desada a Baixades');
    }
  } catch (err) {
    carregant(false);
    if (err.name !== 'AbortError') avis('No s\'ha pogut compartir: ' + err.message);
  }
}

/* ===================== Compartir la llista Vull ===================== */

on('#btn-compartir', 'click', async () => {
  const llista = ordenar(llibresFiltrats());
  const nom = filtre.tipus === 'Còmic' ? 'Còmics' : 'Llibres';
  const text = `${nom} que vull (${llista.length}):\n\n` +
    llista.map(l => '• ' + l.titol + ((l.autors || []).length ? ' — ' + l.autors.join(', ') : '')
      + (l.afegitPer ? ` (${nomDe(l.afegitPer)})` : '')).join('\n');
  try {
    if (navigator.share) { await navigator.share({ title: nom + ' que vull', text }); return; }
    await navigator.clipboard.writeText(text);
    avis('Llista copiada: ja la pots enganxar on vulguis');
  } catch (err) { if (err.name !== 'AbortError') avis('No s\'ha pogut compartir'); }
});

/* ===================== Filtres per categoria i sèrie ===================== */

function pintarXips() {
  const xips = [];
  if (filtre.categoria) xips.push(['categoria', filtre.categoria]);
  if (filtre.serie) xips.push(['serie', 'Sèrie: ' + filtre.serie]);
  $('#xips').hidden = !xips.length;
  $('#xips').innerHTML = xips.map(([k, t]) => `<button data-treure="${k}">${esc(t)} <span aria-hidden="true">✕</span></button>`).join('');
  $('#filtres-compte').textContent = xips.length ? xips.length : '';
  $('#btn-filtres').classList.toggle('actiu', xips.length > 0);
}

on('#xips', 'click', e => {
  const b = e.target.closest('button'); if (!b) return;
  filtre[b.dataset.treure] = ''; pintarLlista();
});

function opcions(select, mapa, totes, actual) {
  const claus = [...mapa.keys()].sort(colla.compare);
  select.innerHTML = `<option value="">${totes}</option>` +
    claus.map(c => `<option value="${esc(c)}"${c === actual ? ' selected' : ''}>${esc(c)} (${mapa.get(c)})</option>`).join('');
}

function omplirFiltres() {
  const delTipus = llibres.filter(l => l.tipus === filtre.tipus);
  const cats = new Map(), series = new Map();
  delTipus.forEach(l => {
    (l.categories || []).forEach(c => cats.set(c, (cats.get(c) || 0) + 1));
    if (l.serie) series.set(l.serie, (series.get(l.serie) || 0) + 1);
  });
  opcions($('#filtre-categoria'), cats, 'Totes les categories', filtre.categoria);
  opcions($('#filtre-serie'), series, 'Totes les sèries', filtre.serie);
}

on('#btn-filtres', 'click', () => { omplirFiltres(); $('#panell-filtres').hidden = false; });
on('#btn-filtres-aplicar', 'click', () => {
  filtre.categoria = $('#filtre-categoria').value; filtre.serie = $('#filtre-serie').value;
  $('#panell-filtres').hidden = true; pintarLlista(); window.scrollTo(0, 0);
});
on('#btn-filtres-netejar', 'click', () => {
  filtre.categoria = ''; filtre.serie = ''; $('#panell-filtres').hidden = true; pintarLlista();
});
on('#panell-filtres', 'click', e => { if (e.target === e.currentTarget) $('#panell-filtres').hidden = true; });

/* ===================== Fitxa ===================== */

async function pintarFitxa() {
  const ll = actual;
  const url = await urlPortada(ll.id);
  const vull = esVull(ll), meu = lec(ll), seu = lec(ll, altra());
  const files = [
    ['Estat', estatText(ll)],
    ['Ho vol', vull ? nomDe(ll.afegitPer) : ''],
    ['Tipus', ll.tipus + (ll.format === 'Ebook' ? ' (ebook)' : '')],
    ['Sèrie', ll.serie ? ll.serie + (ll.numSerie != null ? ' #' + ll.numSerie : '') : ''],
    ['Començat', vull ? '' : dataCurta(meu.dataInici)],
    ['Acabat', vull ? '' : dataCurta(meu.dataFinal)],
    ['Editorial', ll.editorial],
    ['Publicat', ll.dataPublicacio],
    ['Pàgines', ll.pagines],
    ['ISBN', ll.isbn],
    ['Afegit', dataCurta(ll.dataAlta)],
    ['On l\'he vist', ll.recomanacio],
  ].filter(f => f[1] !== '' && f[1] != null);

  $('#fitxa').innerHTML = `
    ${url ? `<img class="portada-gran" src="${url}" alt="">` : ''}
    ${vull ? '<button id="btn-ja-el-tinc" class="btn-principal ja-el-tinc">Ja el tinc</button>' : ''}
    <h2>${esc(ll.titol)}</h2>
    <div class="autors">${esc((ll.autors || []).join(', '))}</div>
    ${!vull && meu.nota != null ? `<div class="estrelles">${estrelles(meu.nota)}</div>` : ''}
    <div>${(ll.categories || []).map(c => `<span class="etiqueta">${esc(c)}</span>`).join('')}</div>
    <button id="btn-recomanar" class="btn-secundari recomanar">Recomanar aquest llibre</button>
    <dl>${files.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    ${vull ? '' : `<div class="bloc"><b>${esc(nomDe(altra()))}</b>: ${esc(seu.estat.toLowerCase())}${seu.nota != null ? ' · ' + estrelles(seu.nota) : ''}${seu.dataFinal ? ' · acabat el ' + dataCurta(seu.dataFinal) : ''}</div>`}
    ${ll.comentari ? `<div class="bloc"><b>Comentari</b><br>${esc(ll.comentari).replace(/\n/g, '<br>')}</div>` : ''}
    ${ll.sinopsi ? `<div class="bloc">${esc(ll.sinopsi).replace(/\n/g, '<br>')}</div>` : ''}`;
}

on('#btn-editar', 'click', () => obrirFormulari(actual, { desDeFitxa: true }));
on('#fitxa', 'click', e => {
  if (e.target.id === 'btn-recomanar') { recomanar(actual); return; }
  if (e.target.id !== 'btn-ja-el-tinc') return;
  conversio = { vull: actual };
  obrirFullAfegir();
});

/* ===================== Afegir: com? ===================== */

function obrirFullAfegir() {
  const conv = !!conversio;
  $('#afegir-titol').textContent = conv ? 'Com l\'has aconseguit?' : 'Afegir';
  $('#afegir-nota').hidden = !conv;
  $('#afegir-nota').textContent = conv ? `Si és una altra edició o un ebook, afegeix-lo de nou: anirà a Pendents i «${conversio.vull.titol}» es traurà de la llista Vull.` : '';
  $('[data-afegir="mateix"]').hidden = !conv;
  $('[data-afegir="escaner"]').className = conv ? 'btn-secundari' : 'btn-principal';
  $('#full-afegir').hidden = false;
}

// Dades que hereta un llibre nou: les del llibre de "Vull" (si n'estem passant un) i l'estat segons la pestanya.
function presetNou() {
  if (conversio) {
    const v = conversio.vull;
    return { baix: { tipus: v.tipus, titol: v.titol, autors: v.autors, categories: v.categories, serie: v.serie,
      numSerie: v.numSerie, comentari: v.comentari, recomanacio: v.recomanacio }, alt: { propietat: 'Tinc' } };
  }
  return { baix: {}, alt: { propietat: filtre.estat === 'Vull' ? 'Vull' : 'Tinc' } };
}

async function mateixaEdicio() {
  const v = conversio.vull; conversio = null;
  v.propietat = 'Tinc';
  v.dataAlta = new Date().toISOString().slice(0, 10);
  await desarLlibre(v);
  pintarLlista(); pintarFitxa();
  avis('Passat a Pendents');
}

on('#btn-afegir', 'click', () => { conversio = null; obrirFullAfegir(); });
on('#full-afegir', 'click', e => {
  if (e.target === e.currentTarget) { tancarModals(); return; }
  const b = e.target.closest('button'); if (!b) return;
  tancarModals();
  const opcio = b.dataset.afegir;
  if (opcio === 'mateix') return mateixaEdicio();
  if (!opcio) conversio = null;
  if (opcio === 'escaner') anarA('escaner');
  if (opcio === 'cerca') obrirCercaWeb(false);
  if (opcio === 'ebook') obrirCercaWeb(true);
  if (opcio === 'ma') obrirFormulari(null, { nou: {} });
});

/* ===================== Escàner de codis de barres ===================== */

let corrent = null, buclEscaner = null;

async function iniciarCamera() {
  const text = $('#escaner-text');
  $('#isbn-manual').value = '';
  if (!('BarcodeDetector' in window)) {
    text.textContent = 'Aquest navegador no pot llegir codis de barres. Escriu l\'ISBN a mà.';
    return;
  }
  try {
    const formats = await BarcodeDetector.getSupportedFormats();
    if (!formats.includes('ean_13')) { text.textContent = 'Aquest mòbil no pot llegir codis EAN. Escriu l\'ISBN a mà.'; return; }
    corrent = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } } });
    if ($('#vista-escaner').hidden) { aturarCamera(); return; }
    const video = $('#video');
    video.srcObject = corrent;
    await video.play();
    text.textContent = 'Apunta al codi de barres de la contraportada.';
    const detector = new BarcodeDetector({ formats: ['ean_13'] });
    const llegir = async () => {
      if (!corrent) return;
      try {
        const codis = await detector.detect(video);
        const bo = codis.map(c => c.rawValue).find(v => /^97[89]\d{10}$/.test(v));
        if (bo) { aturarCamera(); if (navigator.vibrate) navigator.vibrate(80); return afegirPerISBN(bo, true); }
      } catch { /* tornem-hi */ }
      buclEscaner = setTimeout(llegir, 250);
    };
    llegir();
  } catch (err) {
    text.textContent = 'No es pot obrir la càmera (' + err.message + '). Revisa que l\'app tingui permís de càmera, o escriu l\'ISBN a mà.';
  }
}

function aturarCamera() {
  clearTimeout(buclEscaner);
  if (corrent) { corrent.getTracks().forEach(t => t.stop()); corrent = null; }
  const v = $('#video'); if (v) v.srcObject = null;
}

on('#btn-isbn-manual', 'click', () => {
  const valor = $('#isbn-manual').value;
  if (!semblaISBN(valor)) { avis('Això no sembla un ISBN (han de ser 10 o 13 xifres)'); return; }
  aturarCamera();
  afegirPerISBN(valor, true);
});

// Busca un ISBN a internet i obre el formulari amb les dades omplertes.
async function afegirPerISBN(isbn, substituir, preset = {}) {
  const i13 = isbn13(isbn);
  const repetit = llibreAmbISBN(i13);
  if (repetit && repetit.id !== conversio?.vull.id && !confirm(`Ja tens aquest llibre: «${repetit.titol}» (${estatText(repetit)}). Vols afegir-lo igualment?`)) {
    anarA('fitxa', { id: repetit.id }, true);
    return;
  }
  carregant('Buscant l\'ISBN ' + i13 + '...');
  const d = await buscarPerISBN(i13);
  let portada = null;
  if (d?.portadaUrl) { try { portada = await descarregarImatge(d.portadaUrl); } catch { /* sense portada */ } }
  if (!portada) { try { portada = await descarregarImatge(`https://covers.openlibrary.org/b/isbn/${i13}-L.jpg?default=false`); } catch { /* res */ } }
  carregant(false);
  const avisText = !d ? `He llegit l'ISBN ${i13}, però no surt a les bases de dades de llibres${clauGoogle() ? '' : ' (Google Books no està activat: mira-ho al menú ⋮)'}. Escriu el títol i l'autor i fes una foto de la portada amb «Foto o galeria».`
    : !portada ? 'He trobat les dades però no la portada. Pots buscar-la, fer-hi una foto o generar-ne una.' : '';
  obrirFormulari(null, { nou: { ...(d || {}), isbn: i13, ...preset }, portada, avis: avisText, substituir });
}

/* ===================== Buscar a internet per títol ===================== */

let cercaEbook = false;

function obrirCercaWeb(esEbook) {
  cercaEbook = esEbook;
  $('#cercaweb-titol').textContent = esEbook ? 'Afegir un ebook' : 'Buscar llibre';
  const v = conversio?.vull;
  $('#cercaweb-text').value = v ? (v.titol + ' ' + ((v.autors || [])[0] || '')).trim() : '';
  $('#cercaweb-resultats').innerHTML = '';
  $('#cercaweb-estat').textContent = esEbook
    ? 'Escriu el títol i, si vols, l\'autor. Si no el trobes, el podràs afegir a mà i generar-li una portada.'
    : 'Escriu el títol i l\'autor, o l\'ISBN.';
  $('#btn-cercaweb-ma').hidden = !esEbook;
  anarA('cercaweb');
  setTimeout(() => $('#cercaweb-text').focus(), 100);
}

async function ferCercaWeb() {
  const text = $('#cercaweb-text').value.trim();
  if (!text) return;
  const preset = cercaEbook ? { format: 'Ebook' } : {};
  if (semblaISBN(text)) return afegirPerISBN(text, false, preset);
  const estat = $('#cercaweb-estat'), cont = $('#cercaweb-resultats');
  estat.textContent = 'Buscant...'; cont.innerHTML = '';
  $('#btn-cercaweb-ma').hidden = false;
  let docs = [];
  const [ol, gg] = await Promise.allSettled([
    buscarPerText(text),
    clauGoogle() ? demanarJSON(urlGoogle(text, 15), 15) : Promise.resolve({ items: [] }),
  ]);
  const deGoogle = gg.status === 'fulfilled' ? (gg.value.items || []).map(it => ({ google: dadesGoogle(it.volumeInfo) })) : [];
  // Primer Google (té més llibres en castellà i català), després Open Library
  docs = [...deGoogle.map(x => ({ ...x, title: x.google.titol, author_name: x.google.autors,
    first_publish_year: (x.google.dataPublicacio || '').slice(0, 4) })),
    ...(ol.status === 'fulfilled' ? ol.value : [])];
  if (ol.status === 'rejected' && gg.status === 'rejected') { estat.textContent = 'No s\'ha pogut connectar. Comprova que tens internet.'; return; }
  estat.textContent = docs.length ? 'Toca el llibre que busques:' : 'No he trobat res. Prova amb menys paraules o afegeix-lo a mà.';
  docs.forEach(doc => {
    const b = document.createElement('button');
    b.className = 'resultat';
    const mini = doc.google ? doc.google.miniatura : (doc.cover_i ? portadaOL(doc.cover_i, 'S') : null);
    b.innerHTML = `${mini ? `<img src="${esc(mini)}" alt="">` : '<div class="buida"></div>'}
      <div><div class="t">${esc(doc.title)}</div>
      <div class="a">${esc((doc.author_name || []).slice(0, 3).join(', '))}${doc.first_publish_year ? ' · ' + doc.first_publish_year : ''}</div></div>`;
    b.addEventListener('click', () => triarResultat(doc, preset));
    cont.appendChild(b);
  });
}

async function triarResultat(doc, preset) {
  if (doc.google) return triarResultatGoogle(doc.google, preset);
  carregant('Carregant les dades...');
  const nou = {
    titol: doc.title, autors: (doc.author_name || []).slice(0, 4),
    dataPublicacio: doc.first_publish_year ? String(doc.first_publish_year) : null,
    pagines: preset.format === 'Ebook' ? null : (doc.number_of_pages_median || null),
    ...preset,
  };
  // La sinopsi és a la fitxa de l'obra
  try {
    const obra = await demanarJSON(`https://openlibrary.org${doc.key}.json`, 8);
    const desc = typeof obra.description === 'string' ? obra.description : obra.description?.value;
    if (desc) nou.sinopsi = desc;
  } catch { /* sense sinopsi */ }
  let portada = null;
  if (doc.cover_i) { try { portada = await descarregarImatge(portadaOL(doc.cover_i, 'L')); } catch { /* res */ } }
  carregant(false);
  obrirFormulari(null, { nou, portada,
    avis: 'Revisa les dades abans de desar. Si és d\'una altra edició, pots canviar el que calgui.' });
}

async function triarResultatGoogle(g, preset) {
  carregant('Carregant les dades...');
  const nou = { titol: g.titol, autors: g.autors.slice(0, 4), editorial: g.editorial, dataPublicacio: g.dataPublicacio,
    pagines: preset.format === 'Ebook' ? null : g.pagines, sinopsi: g.sinopsi, ...preset };
  if (preset.format !== 'Ebook' && g.isbn) nou.isbn = isbn13(g.isbn) || g.isbn;
  // Les imatges de Google no es poden desar; provem la portada d'Open Library per ISBN
  let portada = null;
  const i13 = isbn13(g.isbn);
  if (i13) { try { portada = await descarregarImatge(`https://covers.openlibrary.org/b/isbn/${i13}-L.jpg?default=false`); } catch { /* res */ } }
  carregant(false);
  obrirFormulari(null, { nou, portada, avis: portada ? 'Revisa les dades abans de desar.'
    : 'Revisa les dades abans de desar. No he trobat la portada: prova «Buscar portada» o fes-ne una foto.' });
}

on('#btn-cercaweb', 'click', ferCercaWeb);
on('#cercaweb-text', 'keydown', e => { if (e.key === 'Enter') ferCercaWeb(); });
on('#btn-cercaweb-ma', 'click', () => {
  const text = $('#cercaweb-text').value.trim();
  const nou = { format: cercaEbook ? 'Ebook' : 'Paper' };
  if (text && !semblaISBN(text) && !conversio) nou.titol = text;
  obrirFormulari(null, { nou });
});

/* ===================== Formulari (editar i afegir) ===================== */

// opcions: { nou: {...dades per omplir}, portada: Blob, avis: text, desDeFitxa, substituir, buscarPortada }
function obrirFormulari(ll, opcions = {}) {
  const nou = !ll;
  editant = ll ? JSON.parse(JSON.stringify(ll)) : {
    id: 'n' + Date.now(), tipus: filtre.tipus, propietat: 'Tinc', afegitPer: usuari, lectors: {},
    titol: '', autors: [], serie: null, numSerie: null,
    categories: [], format: 'Paper', dataPublicacio: null, editorial: null, pagines: null, isbn: null, sinopsi: null,
    comentari: '', portada: null,
    dataAlta: new Date().toISOString().slice(0, 10), ocult: {}, recomanacio: null,
    ...presetNou().baix, ...(opcions.nou || {}), ...presetNou().alt, nou: true
  };
  delete editant.portadaUrl;
  // Mentre s'edita, les dades de lectura de la persona actual es treballen a part
  editant.meu = lec(editant);
  novaPortada = opcions.portada || null;
  const f = $('#form');
  f.reset();
  $('#form-titol').textContent = nou ? 'Afegir' : 'Editar';
  $('#btn-esborrar').hidden = nou;
  $('#form-avis').hidden = !opcions.avis; $('#form-avis').textContent = opcions.avis || '';
  const e = editant;
  f.titol.value = e.titol || '';
  // Autors: si ja n'hi ha un d'escrit d'una altra manera a la biblioteca, es fa servir el de la biblioteca
  const canvis = [];
  e.autors = [...new Set((e.autors || []).map(x => {
    const ex = autorExistent(x, e.id);
    if (ex && ex !== x) canvis.push(`«${x}» → «${ex}»`);
    return ex || x;
  }))];
  $('#autors-pista').hidden = !canvis.length;
  $('#autors-pista').textContent = canvis.length ? 'He fet servir el nom com el tens a la resta de llibres: ' + canvis.join(', ') + '.' : '';
  $('#nou-autor').value = '';
  $('#llista-autors').innerHTML = totsElsAutors().map(x => `<option value="${esc(x)}">`).join('');
  pintarAutorsEdit();
  f.tipus.value = e.tipus; f.format.value = e.format || 'Paper'; f.estat.value = esVull(e) ? 'Vull aconseguir-lo' : e.meu.estat;
  f.dataInici.value = e.meu.dataInici || ''; f.dataFinal.value = e.meu.dataFinal || '';
  document.querySelectorAll('.nom-usuari').forEach(s => { s.textContent = nomDe(usuari); });
  f.comentari.value = e.comentari || '';
  f.recomanacio.value = e.recomanacio || '';
  f.serie.value = e.serie || ''; f.numSerie.value = e.numSerie ?? '';
  f.editorial.value = e.editorial || ''; f.dataPublicacio.value = e.dataPublicacio || '';
  f.pagines.value = e.pagines ?? ''; f.isbn.value = e.isbn || ''; f.sinopsi.value = e.sinopsi || '';
  e.categories = [...(e.categories || [])];
  pintarCategoriesEdit();
  // Sèries ja existents per autocompletar (primer les del mateix tipus)
  const series = [...new Set(llibres.filter(l => l.serie && l.tipus === e.tipus).map(l => l.serie))].sort(colla.compare);
  $('#llista-series').innerHTML = series.map(x => `<option value="${esc(x)}">`).join('');
  $('#serie-pista').hidden = true;
  pintarEstrellesEdit();
  const img = $('#form-img');
  img.removeAttribute('src');
  if (novaPortada) img.src = URL.createObjectURL(novaPortada);
  else if (ll) urlPortada(ll.id).then(u => { if (u) img.src = u; });
  anarA('form', { desDeFitxa: !!opcions.desDeFitxa }, !!opcions.substituir);
  if (opcions.buscarPortada) obrirPanellPortades();
}

// Quan tries una sèrie que ja existeix, diu quins números tens i proposa el següent
on('#form [name=serie]', 'change', () => {
  const f = $('#form'), nom = f.serie.value.trim(), pista = $('#serie-pista');
  const de = llibres.filter(l => l.serie && normalitzar(l.serie) === normalitzar(nom) && l.id !== editant.id);
  if (!nom || !de.length) { pista.hidden = true; return; }
  f.serie.value = de[0].serie;   // mateixa grafia que la resta
  const nums = [...new Set(de.map(l => l.numSerie).filter(n => n != null))].sort((x, y) => x - y);
  pista.textContent = `Ja en tens ${de.length} d'aquesta sèrie` + (nums.length ? ` (números ${nums.join(', ')}).` : '.');
  pista.hidden = false;
  if (!f.numSerie.value && nums.length) f.numSerie.value = Math.floor(nums[nums.length - 1]) + 1;
});

/* ----- Autors ----- */

// Clau per comparar noms: sense accents, majúscules, punts ni espais ("J.R.R. Tolkien" = "J. R. R. Tolkien")
const clauNom = (s) => normalitzar(s).replace(/[^a-z0-9]/g, '');

function totsElsAutors(excepteId) {
  return [...new Set(llibres.filter(l => l.id !== excepteId).flatMap(l => l.autors || []))].sort(colla.compare);
}

// Busca si l'autor ja és a la biblioteca escrit d'una altra manera
function autorExistent(nom, excepteId) {
  const tots = totsElsAutors(excepteId);
  const k = clauNom(nom);
  const igual = tots.find(x => clauNom(x) === k);
  if (igual) return igual;
  // Mateix cognom i mateixa inicial (p. ex. "J. R. R. Tolkien" i "John Ronald Reuel Tolkien")
  const parts = normalitzar(nom).replace(/[.]/g, ' ').split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  const cognom = parts[parts.length - 1], inicial = parts[0][0];
  const semblants = tots.filter(x => {
    const p = normalitzar(x).replace(/[.]/g, ' ').split(/\s+/).filter(Boolean);
    return p.length >= 2 && p[p.length - 1] === cognom && p[0][0] === inicial;
  });
  return semblants.length === 1 ? semblants[0] : null;
}

function pintarAutorsEdit() {
  $('#form-autors').innerHTML = editant.autors.length
    ? editant.autors.map((x, i) => `<button type="button" class="triada" data-i="${i}">${esc(x)} <span aria-hidden="true">✕</span></button>`).join('')
    : '<span class="nota">Cap autor</span>';
}

function afegirAutorNou() {
  const input = $('#nou-autor');
  const nom = input.value.trim().replace(/\s+/g, ' ');
  if (!nom) return;
  const ex = autorExistent(nom, editant.id);
  const final = ex || nom;
  if (!editant.autors.includes(final)) editant.autors.push(final);
  const pista = $('#autors-pista');
  if (ex && ex !== nom) { pista.textContent = `He fet servir «${ex}», com a la resta dels teus llibres.`; pista.hidden = false; }
  input.value = '';
  pintarAutorsEdit();
}

on('#form-autors', 'click', e => {
  const b = e.target.closest('button'); if (!b) return;
  editant.autors.splice(Number(b.dataset.i), 1);
  pintarAutorsEdit();
});
on('#btn-nou-autor', 'click', afegirAutorNou);
on('#nou-autor', 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); afegirAutorNou(); } });
// Quan es tria un suggeriment de la llista, s'afegeix directament
on('#nou-autor', 'input', e => {
  if (e.inputType === 'insertReplacementText' || !e.inputType) {
    const v = e.target.value.trim();
    if (totsElsAutors().includes(v)) afegirAutorNou();
  }
});

function pintarCategoriesEdit() {
  const triades = editant.categories;
  const totes = [...new Set([...llibres.flatMap(l => l.categories || []), ...triades])].sort(colla.compare);
  $('#form-categories').innerHTML = totes.map(c =>
    `<button type="button" class="${triades.includes(c) ? 'triada' : ''}" data-cat="${esc(c)}">${esc(c)}</button>`).join('');
}

on('#form-categories', 'click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const c = b.dataset.cat, llista = editant.categories;
  const i = llista.indexOf(c);
  if (i >= 0) llista.splice(i, 1); else llista.push(c);
  pintarCategoriesEdit();
});

function afegirCategoriaNova() {
  const input = $('#nova-categoria');
  let c = input.value.trim();
  if (!c) return;
  c = c.charAt(0).toUpperCase() + c.slice(1);
  // Si ja existeix (sense tenir en compte majúscules ni accents), fem servir la que hi ha
  const existent = [...new Set(llibres.flatMap(l => l.categories || []))].find(x => normalitzar(x) === normalitzar(c));
  c = existent || c;
  if (!editant.categories.includes(c)) editant.categories.push(c);
  input.value = '';
  pintarCategoriesEdit();
}
on('#btn-nova-categoria', 'click', afegirCategoriaNova);
on('#nova-categoria', 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); afegirCategoriaNova(); } });

function pintarEstrellesEdit() {
  const cont = $('#form-estrelles');
  const n = editant.meu.nota || 0;
  // Una estrella = un botó. Tocar-la posa la nota sencera; tornar-la a tocar posa la mitja (4 → 3,5 → 4...).
  cont.innerHTML = [1, 2, 3, 4, 5].map(i => {
    const ple = Math.max(0, Math.min(1, n - (i - 1))) * 100;
    return `<button type="button" class="estrella" data-v="${i}" aria-label="${i} estrelles"><span class="g">☆<span class="ple" style="width:${ple}%">★</span></span></button>`;
  }).join('') + `<span class="valor-nota">${editant.meu.nota != null ? String(editant.meu.nota).replace('.', ',') : ''}</span>`
    + `<button type="button" class="treure">${editant.meu.nota != null ? 'Sense nota' : ''}</button>`;
}

on('#form-estrelles', 'click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.classList.contains('treure')) editant.meu.nota = null;
  else {
    const i = Number(b.dataset.v), ara = editant.meu.nota;
    editant.meu.nota = ara === i ? i - 0.5 : i;
  }
  pintarEstrellesEdit();
});

function reduirImatge(fitxer) {
  return new Promise((ok, ko) => {
    const img = new Image();
    img.onload = () => {
      const alt = Math.min(800, img.naturalHeight);
      const ample = Math.round(img.naturalWidth * alt / img.naturalHeight);
      const c = document.createElement('canvas'); c.width = ample; c.height = alt;
      c.getContext('2d').drawImage(img, 0, 0, ample, alt);
      URL.revokeObjectURL(img.src);
      c.toBlob(b => b ? ok(b) : ko(new Error('No s\'ha pogut llegir la imatge')), 'image/jpeg', 0.82);
    };
    img.onerror = () => ko(new Error('No s\'ha pogut llegir la imatge'));
    img.src = URL.createObjectURL(fitxer);
  });
}

function posarNovaPortada(blob) {
  novaPortada = blob;
  $('#form-img').src = URL.createObjectURL(blob);
}

on('#form-fitxer', 'change', async e => {
  const fitxer = e.target.files[0]; if (!fitxer) return;
  try { posarNovaPortada(await reduirImatge(fitxer)); } catch (err) { avis(err.message); }
  e.target.value = '';
});

/* ----- Portada generada (per a ebooks o llibres sense portada) ----- */

const COLORS = ['#2f3e46', '#7a3b2e', '#264653', '#5b3758', '#3d5a40', '#6b4f2a', '#1d3557', '#5c374c', '#4a4e69', '#7f5539'];

function partirText(ctx, text, ample) {
  const paraules = String(text).split(/\s+/); const linies = []; let linia = '';
  for (const p of paraules) {
    const prova = linia ? linia + ' ' + p : p;
    if (ctx.measureText(prova).width > ample && linia) { linies.push(linia); linia = p; } else linia = prova;
  }
  if (linia) linies.push(linia);
  return linies;
}

function generarPortada(titol, autors) {
  const W = 533, H = 800;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  let h = 0; for (const ch of titol) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  ctx.fillStyle = COLORS[h % COLORS.length]; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = 'rgba(255,255,255,.5)'; ctx.lineWidth = 3; ctx.strokeRect(24, 24, W - 48, H - 48);
  ctx.fillStyle = '#f4f1ea'; ctx.textAlign = 'center';
  let mida = 64, linies;
  do { ctx.font = `bold ${mida}px Georgia, serif`; linies = partirText(ctx, titol, W - 100); mida -= 4; }
  while ((linies.length * mida * 1.2 > 380 || linies.some(l => ctx.measureText(l).width > W - 90)) && mida > 24);
  const alc = mida * 1.25; let y = 300 - (linies.length * alc) / 2 + alc / 2;
  linies.forEach(l => { ctx.fillText(l, W / 2, y); y += alc; });
  ctx.fillRect(W / 2 - 40, y + 10, 80, 3);
  if (autors) {
    ctx.font = '30px Georgia, serif';
    partirText(ctx, autors, W - 100).slice(0, 3).forEach((l, i) => ctx.fillText(l, W / 2, 680 + i * 38));
  }
  return new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.85));
}

on('#btn-generar-portada', 'click', async () => {
  const f = $('#form');
  const titol = f.titol.value.trim();
  if (!titol) { avis('Primer posa-hi el títol'); return; }
  posarNovaPortada(await generarPortada(titol, editant.autors.join(', ')));
});

/* ----- Buscar portada a internet ----- */

function obrirPanellPortades() {
  const f = $('#form');
  const autor = editant.autors[0] || '';
  $('#portades-text').value = (f.titol.value.trim() + ' ' + autor).trim();
  $('#panell-portades').hidden = false;
  buscarPortades(true);
}

async function buscarPortades(ambISBN) {
  const graella = $('#portades-graella'), estat = $('#portades-estat');
  graella.innerHTML = ''; estat.textContent = 'Buscant...';
  const candidats = [];
  const isbn = isbn13($('#form').isbn.value);
  if (ambISBN && isbn) candidats.push(`https://covers.openlibrary.org/b/isbn/${isbn}`);
  try {
    const text = $('#portades-text').value.trim();
    if (text) {
      const docs = await buscarPerText(text);
      docs.filter(d => d.cover_i).forEach(d => candidats.push(`https://covers.openlibrary.org/b/id/${d.cover_i}`));
    }
  } catch { estat.textContent = 'No s\'ha pogut connectar. Comprova que tens internet.'; }
  const unics = [...new Set(candidats)];
  let mostrades = 0;
  unics.forEach(base => {
    const b = document.createElement('button');
    b.hidden = true;
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth < 10) return;   // Open Library torna una imatge buida si no en té
      b.hidden = false; mostrades++;
      estat.textContent = 'Toca la portada que vulguis:';
    };
    img.src = base + '-M.jpg' + (base.includes('/isbn/') ? '?default=false' : '');
    b.appendChild(img);
    b.addEventListener('click', async () => {
      carregant('Descarregant la portada...');
      try {
        posarNovaPortada(await descarregarImatge(base + '-L.jpg' + (base.includes('/isbn/') ? '?default=false' : '')));
        $('#panell-portades').hidden = true;
      } catch { avis('No s\'ha pogut descarregar aquesta portada'); }
      carregant(false);
    });
    graella.appendChild(b);
  });
  setTimeout(() => {
    if (!mostrades && estat.textContent === 'Buscant...' || (!mostrades && unics.length === 0))
      estat.textContent = 'No he trobat cap portada. Prova a canviar el text, fes una foto o genera\'n una.';
  }, 4000);
  if (!unics.length) estat.textContent = 'No he trobat cap portada. Prova a canviar el text, fes una foto o genera\'n una.';
}

on('#btn-buscar-portada', 'click', obrirPanellPortades);
on('#btn-portades-cerca', 'click', () => buscarPortades(false));
on('#portades-text', 'keydown', e => { if (e.key === 'Enter') buscarPortades(false); });
on('#btn-portades-tancar', 'click', () => { $('#panell-portades').hidden = true; });

/* ----- Desar i esborrar ----- */

const llistaDeText = (s) => s.split(',').map(x => x.trim()).filter(Boolean);
const textONull = (s) => s.trim() || null;

on('#btn-desar', 'click', async () => {
  const f = $('#form');
  if (!f.titol.value.trim()) { avis('Cal posar-hi un títol'); f.titol.focus(); return; }
  const e = editant;
  e.titol = f.titol.value.trim();
  if ($('#nou-autor').value.trim()) afegirAutorNou();   // per si s'ha escrit i no s'ha tocat Afegir
  e.tipus = f.tipus.value; e.format = f.format.value;
  e.propietat = f.estat.value === 'Vull aconseguir-lo' ? 'Vull' : 'Tinc';
  // Dades de lectura: només les de la persona actual (les de l'altra no es toquen)
  const meu = e.meu; delete e.meu;
  e.lectors = { ...(e.lectors || {}) };
  if (e.propietat === 'Tinc') {
    e.lectors[usuari] = { ...(e.lectors[usuari] || {}), estat: f.estat.value, dataInici: f.dataInici.value || null, dataFinal: f.dataFinal.value || null,
      nota: meu.nota ?? null, modificat: new Date().toISOString() };
  }
  e.comentari = f.comentari.value.trim();
  e.recomanacio = textONull(f.recomanacio.value);
  e.serie = textONull(f.serie.value);
  const num = f.numSerie.value.trim().replace(',', '.');
  e.numSerie = num === '' || isNaN(num) ? null : Number(num);
  e.editorial = textONull(f.editorial.value); e.dataPublicacio = textONull(f.dataPublicacio.value);
  const pag = parseInt(f.pagines.value, 10); e.pagines = isNaN(pag) || pag <= 0 ? null : pag;
  e.isbn = textONull(f.isbn.value); e.sinopsi = textONull(f.sinopsi.value);
  const eraNou = !!e.nou; delete e.nou;
  try {
    if (novaPortada) {
      await desarPortada(e.id, novaPortada);
      e.portadaModificada = new Date().toISOString();
      const stamps = llegirJSONPref('sincPortades', {}); stamps[e.id] = e.portadaModificada; desarJSONPref('sincPortades', stamps);
      e.portada = 'portades/' + e.id + '.jpg';
      oblidarPortada(e.id);
      ambPortada.add(e.id);
    }
    await desarLlibre(e);
  } catch (err) { avis('No s\'ha pogut desar: ' + err.message); return; }
  const i = llibres.findIndex(l => l.id === e.id);
  if (i >= 0) llibres[i] = e; else llibres.push(e);
  editant = null; novaPortada = null;
  let missatge = eraNou ? 'Llibre afegit' : 'Canvis desats';
  if (eraNou && conversio) {
    const vell = conversio.vull; conversio = null;
    try {
      await esborrarLlibreBD(vell.id);
      llibres = llibres.filter(l => l.id !== vell.id);
      oblidarPortada(vell.id); ambPortada.delete(vell.id);
      missatge = 'Afegit a Pendents i tret de la llista Vull';
    } catch { missatge = 'Afegit, però no s\'ha pogut treure de la llista Vull'; }
  }
  pintarLlista();
  avis(missatge);
  if (eraNou) {
    // Tornem a la llista i obrim la fitxa del llibre nou (així "enrere" porta a la llista)
    const n = history.state?.n || 0;
    if (n > 0) { enTornar = () => anarA('fitxa', { id: e.id }); history.go(-n); }
    else { history.replaceState({ v: 'fitxa', id: e.id, n: 0 }, ''); pintarVista({ v: 'fitxa', id: e.id }); }
  }
  else history.back();
});

on('#btn-esborrar', 'click', async () => {
  if (!confirm(`Segur que vols esborrar «${editant.titol}»? No es pot desfer.`)) return;
  const id = editant.id;
  await esborrarLlibreBD(id);
  llibres = llibres.filter(l => l.id !== id);
  oblidarPortada(id); ambPortada.delete(id);
  editant = null;
  pintarLlista();
  history.go(history.state?.desDeFitxa ? -2 : -1);
  avis('Llibre esborrat');
});

/* ===================== Llibres sense portada ===================== */

function pintarSensePortada() {
  const cont = $('#senseportada-llista');
  const sense = llibres.filter(l => !ambPortada.has(l.id)).sort((a, b) => colla.compare(a.titol, b.titol));
  cont.innerHTML = sense.length ? '' : '<p class="nota">Tots els llibres tenen portada.</p>';
  sense.forEach(ll => {
    const b = document.createElement('button');
    b.className = 'resultat';
    b.innerHTML = `<div class="buida"></div><div><div class="t">${esc(ll.titol)}</div>
      <div class="a">${esc((ll.autors || []).join(', '))}${ll.isbn ? ' · ISBN ' + esc(ll.isbn) : ''}</div></div>`;
    b.addEventListener('click', () => obrirFormulari(ll, { buscarPortada: true }));
    cont.appendChild(b);
  });
}

on('#btn-senseportada', 'click', () => anarA('senseportada'));

on('#btn-desar-clau', 'click', async () => {
  const clau = $('#clau-google').value.trim();
  desarPreferencia('clauGoogle', clau);
  if (!clau) { avis('Clau esborrada'); pintarMenu(); return; }
  try {
    await demanarJSON(urlGoogle('isbn:9788401474637'));
    avis('Clau desada. Google Books funciona.');
  } catch (err) { avis('He desat la clau, però Google respon amb error (' + err.message + '). Revisa-la.'); }
  pintarMenu();
});


/* ===================== Estadístiques ===================== */

let estTipus = null;   // null = el de la llista on som

function barres(files, opcions = {}) {
  // files: [{etiqueta, valor, text, id}] -> barres horitzontals amb el valor escrit al costat
  const max = Math.max(1, ...files.map(f => f.valor));
  return `<div class="barres">${files.map(f => `
    <div class="barra-fila"${f.id ? ` data-id="${esc(f.id)}"` : ''}>
      <span class="barra-etiqueta">${esc(f.etiqueta)}</span>
      <span class="barra-pista"><span class="barra-ple" style="width:${(f.valor / max * 100).toFixed(1)}%"></span></span>
      <span class="barra-valor">${esc(f.text ?? f.valor)}</span>
    </div>`).join('')}</div>`;
}

const fmt = (n) => Number(n).toLocaleString('ca-ES');
const mitjana = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const notaText = (n) => n == null ? '–' : n.toLocaleString('ca-ES', { maximumFractionDigits: 1 });

function pintarEstadistiques() {
  if (estTipus === null) estTipus = filtre.tipus;
  document.querySelectorAll('#est-tipus button').forEach(b => b.classList.toggle('actiu', b.dataset.tipus === estTipus));
  // Les dades de lectura són les de la persona actual: es fa una còpia de cada llibre amb les seves dades
  const delTipus = llibres.filter(l => l.tipus === estTipus);
  const tots = delTipus.filter(l => !esVull(l)).map(l => ({ ...l, ...lec(l) }));
  const llegits = tots.filter(l => l.estat === 'Llegit');
  const n = (e) => tots.filter(l => l.estat === e).length;
  const ambPag = llegits.filter(l => l.pagines);
  const pagines = ambPag.reduce((s, l) => s + l.pagines, 0);
  const notes = llegits.filter(l => l.nota != null).map(l => l.nota);
  let html = `<p class="nota">Dades de lectura de ${esc(nomDe(usuari))}.</p>`;

  // ---- Resum
  html += `<h3>Resum</h3><div class="xifres">
    <div><b>${fmt(llegits.length)}</b><span>llegits</span></div>
    <div><b>${fmt(n('Pendent'))}</b><span>pendents</span></div>
    <div><b>${fmt(delTipus.filter(esVull).length)}</b><span>per aconseguir</span></div>
    <div><b>${fmt(pagines)}</b><span>pàgines llegides</span></div>
    <div><b>${notaText(mitjana(notes))}</b><span>nota mitjana</span></div>
    <div><b>${fmt(tots.filter(l => l.format === 'Ebook').length)}</b><span>ebooks</span></div>
  </div>`;
  const notesResum = [];
  if (ambPag.length < llegits.length) notesResum.push(`Les pàgines compten ${fmt(ambPag.length)} dels ${fmt(llegits.length)} llegits; la resta no en tenen.`);
  if (notesResum.length) html += `<p class="nota">${notesResum.join(' ')}</p>`;

  // ---- Per any (segons la data d'acabat)
  const ambData = llegits.filter(l => l.dataFinal);
  html += `<h3>Per any</h3>`;
  if (!ambData.length) html += `<p class="nota">Cap llibre llegit té data d'acabat.</p>`;
  else {
    const perAny = new Map();
    ambData.forEach(l => {
      const a = l.dataFinal.slice(0, 4);
      const x = perAny.get(a) || { n: 0, p: 0 }; x.n++; x.p += l.pagines || 0; perAny.set(a, x);
    });
    const avui = new Date();
    const anyActual = String(avui.getFullYear()), anyPassat = String(avui.getFullYear() - 1);
    const mesDia = avui.toISOString().slice(5, 10);
    const aquest = perAny.get(anyActual)?.n || 0;
    const passatFinsAvui = ambData.filter(l => l.dataFinal.startsWith(anyPassat) && l.dataFinal.slice(5, 10) <= mesDia).length;
    html += `<p class="destacat">Aquest any portes <b>${fmt(aquest)}</b> ${aquest === 1 ? 'llibre' : 'llibres'}.
      L'any passat, a aquestes alçades, en portaves <b>${fmt(passatFinsAvui)}</b>.</p>`;
    const anys = [...perAny.keys()].sort().reverse();
    html += barres(anys.map(a => ({ etiqueta: a, valor: perAny.get(a).n,
      text: `${perAny.get(a).n} · ${fmt(perAny.get(a).p)} pàg.` })));
    html += `<p class="nota">Només compten els ${fmt(ambData.length)} llegits que tenen data d'acabat. ${fmt(llegits.length - ambData.length)} llegits no en tenen.</p>`;
  }

  // ---- Autors
  const perAutor = new Map();
  llegits.forEach(l => (l.autors || []).forEach(a => {
    const x = perAutor.get(a) || { n: 0, notes: [] }; x.n++; if (l.nota != null) x.notes.push(l.nota); perAutor.set(a, x);
  }));
  const autors = [...perAutor.entries()].sort((a, b) => b[1].n - a[1].n || colla.compare(a[0], b[0])).slice(0, 10);
  html += `<h3>Autors més llegits</h3>`;
  html += autors.length ? barres(autors.map(([a, x]) => ({ etiqueta: a, valor: x.n,
    text: `${x.n}${x.notes.length ? ' · ★ ' + notaText(mitjana(x.notes)) : ''}` }))) : '<p class="nota">Encara no hi ha llegits.</p>';

  // ---- Categories
  const perCat = new Map();
  llegits.forEach(l => (l.categories || []).forEach(c => perCat.set(c, (perCat.get(c) || 0) + 1)));
  const cats = [...perCat.entries()].sort((a, b) => b[1] - a[1] || colla.compare(a[0], b[0])).slice(0, 10);
  html += `<h3>Categories més llegides</h3>`;
  html += cats.length ? barres(cats.map(([c, v]) => ({ etiqueta: c, valor: v }))) : '<p class="nota">Cap llegit té categoria.</p>';

  // ---- Notes
  html += `<h3>Notes</h3>`;
  const valors = [5, 4.5, 4, 3.5, 3, 2.5, 2, 1.5, 1, 0.5];
  const files = valors.map(v => ({ etiqueta: estrelles(v), valor: llegits.filter(l => l.nota === v).length }))
    .filter(f => f.valor > 0);
  const sense = llegits.filter(l => l.nota == null).length;
  if (sense) files.push({ etiqueta: 'Sense nota', valor: sense });
  html += files.length ? barres(files) : '<p class="nota">Encara no hi ha llegits.</p>';

  const millors = llegits.filter(l => l.nota === 5).sort((a, b) => colla.compare(a.titol, b.titol));
  if (millors.length) {
    html += `<h3>Els teus 5 estrelles (${millors.length})</h3><div class="resultats">${millors.map(l => `
      <button class="resultat" data-id="${esc(l.id)}"><div><div class="t">${esc(l.titol)}</div>
      <div class="a">${esc((l.autors || []).join(', '))}</div></div></button>`).join('')}</div>`;
  }

  $('#est-contingut').innerHTML = html;
  $('#est-contingut').querySelectorAll('.resultat[data-id]').forEach(b =>
    b.addEventListener('click', () => anarA('fitxa', { id: b.dataset.id })));
}

on('#est-tipus', 'click', e => {
  const b = e.target.closest('button'); if (!b) return;
  estTipus = b.dataset.tipus; pintarEstadistiques();
});
on('#btn-estadistiques', 'click', () => { estTipus = null; anarA('estadistiques'); });

/* ===================== Classificar els meus pendents ===================== */
// Mostra un per un els pendents de la persona actual que encara no ha revisat.
// "Pendent" el deixa com a pendent i apunta que ja està revisat (lectors[u].revisat),
// "No és per mi" i "Ja l'he llegit" canvien l'estat. Tot és només de qui fa servir l'app.

const classif = { desfer: [] };

const perClassificar = () => llibres
  .filter(l => !esVull(l) && lec(l).estat === 'Pendent' && !lec(l).revisat)
  .sort((a, b) => colla.compare(a.tipus, b.tipus) || colla.compare(cognom(a), cognom(b)) || colla.compare(a.titol, b.titol));

// Desa un canvi de les dades de lectura sense marcar el llibre com a modificat
// (així, en sincronitzar, no trepitja canvis de l'altra persona al títol, l'autor...)
function desarLectura(ll) {
  return tx('llibres', 'readwrite', t => { t.objectStore('llibres').put(ll); }).then(() => marcarPendent(ll.id));
}

async function pintarClassificar() {
  const cua = perClassificar();
  const el = $('#classificar-contingut');
  $('#btn-classif-desfer').hidden = !classif.desfer.length;
  if (!cua.length) {
    el.innerHTML = `<p class="avis-buit">Ja has revisat tots els teus pendents.</p>
      <p class="nota">Els llibres nous que s'afegeixin sortiran aquí com a pendents per revisar.</p>`;
    return;
  }
  const ll = cua[0];
  const url = ambPortada.has(ll.id) ? await urlPortada(ll.id) : null;
  el.innerHTML = `
    <p class="nota">${esc(nomDe(usuari))}: en queden ${fmt(cua.length)} per revisar.</p>
    ${url ? `<img class="portada-gran" src="${url}" alt="">` : '<div class="portada-gran sense-portada">Sense portada</div>'}
    <h2>${esc(ll.titol)}</h2>
    <div class="autors">${esc((ll.autors || []).join(', '))}</div>
    <div class="nota">${esc([ll.tipus, ll.serie ? ll.serie + (ll.numSerie != null ? ' #' + ll.numSerie : '') : '', (ll.categories || []).join(', ')].filter(Boolean).join(' · '))}</div>
    <div class="botons-classif">
      <button class="btn-principal" data-classif="Pendent">Pendent</button>
      <button class="btn-secundari" data-classif="No és per mi">No és per mi</button>
      <button class="btn-text" data-classif="Llegit">Ja l'he llegit</button>
    </div>`;
  el.dataset.id = ll.id;
}

on('#classificar-contingut', 'click', async e => {
  const b = e.target.closest('[data-classif]'); if (!b) return;
  const ll = llibres.find(l => l.id === $('#classificar-contingut').dataset.id); if (!ll) return;
  const abans = ll.lectors?.[usuari] ? { ...ll.lectors[usuari] } : null;
  ll.lectors = { ...(ll.lectors || {}) };
  ll.lectors[usuari] = { ...lec(ll), estat: b.dataset.classif, revisat: true, modificat: new Date().toISOString() };
  classif.desfer.push({ id: ll.id, abans });
  await desarLectura(ll);
  pintarLlista();
  pintarClassificar();
});

on('#btn-classif-desfer', 'click', async () => {
  const u = classif.desfer.pop(); if (!u) return;
  const ll = llibres.find(l => l.id === u.id); if (!ll) return pintarClassificar();
  ll.lectors = { ...(ll.lectors || {}) };
  if (u.abans) ll.lectors[usuari] = { ...u.abans, modificat: new Date().toISOString() };
  else ll.lectors[usuari] = { estat: 'Pendent', modificat: new Date().toISOString() };
  await desarLectura(ll);
  pintarLlista();
  pintarClassificar();
});

on('#btn-classificar', 'click', () => anarA('classificar'));


/* ===================== Unificar autors repetits ===================== */

function llegirIgnorats() { try { return JSON.parse(llegirPreferencia('autorsIgnorats', '[]')); } catch { return []; } }

// Grups d'autors que semblen la mateixa persona
function grupsAutors() {
  const tots = [...new Set(llibres.flatMap(l => l.autors || []))];
  const pare = new Map(tots.map(a => [a, a]));
  const arrel = (x) => { while (pare.get(x) !== x) x = pare.get(x); return x; };
  const unir = (x, y) => { const rx = arrel(x), ry = arrel(y); if (rx !== ry) pare.set(ry, rx); };
  const perClau = new Map(), perCognom = new Map();
  for (const a of tots) {
    const k = clauNom(a);
    if (perClau.has(k)) unir(perClau.get(k), a); else perClau.set(k, a);
    const p = normalitzar(a).replace(/[.\-]/g, ' ').split(/\s+/).filter(Boolean);
    if (p.length >= 2) {
      const kc = p[p.length - 1] + '|' + p[0][0];
      if (perCognom.has(kc)) unir(perCognom.get(kc), a); else perCognom.set(kc, a);
    }
  }
  const grups = new Map();
  for (const a of tots) { const r = arrel(a); if (!grups.has(r)) grups.set(r, []); grups.get(r).push(a); }
  const ignorats = new Set(llegirIgnorats());
  return [...grups.values()].filter(g => g.length > 1)
    .map(g => g.sort(colla.compare))
    .filter(g => !ignorats.has(g.join('|')))
    .sort((x, y) => colla.compare(x[0], y[0]));
}

function llibresDe(autor) { return llibres.filter(l => (l.autors || []).includes(autor)); }

function pintarAutorsRepetits() {
  const cont = $('#autors-grups');
  const grups = grupsAutors();
  if (!grups.length) { cont.innerHTML = '<p class="destacat">No hi ha cap autor repetit.</p>'; return; }
  cont.innerHTML = grups.map((g, i) => {
    // Per defecte: el que té més llibres; si empaten, el que té accents
    const millor = [...g].sort((x, y) => llibresDe(y).length - llibresDe(x).length
      || (/[^\x00-\x7f]/.test(y) ? 1 : 0) - (/[^\x00-\x7f]/.test(x) ? 1 : 0))[0];
    return `<div class="grup-autor" data-i="${i}">
      ${g.map(a => `<label class="opcio-autor"><input type="radio" name="g${i}" value="${esc(a)}"${a === millor ? ' checked' : ''}>
        <span>${esc(a)} <small>(${llibresDe(a).length} ${llibresDe(a).length === 1 ? 'llibre' : 'llibres'})</small></span></label>`).join('')}
      <div class="dues"><button class="btn-principal" data-accio="unificar">Unificar</button>
      <button class="btn-secundari" data-accio="ignorar">No són el mateix</button></div></div>`;
  }).join('');
  cont.dataset.grups = JSON.stringify(grups);
}

on('#autors-grups', 'click', async e => {
  const b = e.target.closest('button[data-accio]'); if (!b) return;
  const caixa = b.closest('.grup-autor');
  const grup = JSON.parse($('#autors-grups').dataset.grups)[Number(caixa.dataset.i)];
  if (b.dataset.accio === 'ignorar') {
    desarPreferencia('autorsIgnorats', JSON.stringify([...llegirIgnorats(), grup.join('|')]));
    pintarAutorsRepetits(); return;
  }
  const triat = caixa.querySelector('input:checked')?.value;
  if (!triat) return;
  const afectats = llibres.filter(l => (l.autors || []).some(a => grup.includes(a) && a !== triat));
  try {
    await tx('llibres', 'readwrite', t => {
      const m = t.objectStore('llibres');
      afectats.forEach(l => {
        l.autors = [...new Set(l.autors.map(a => grup.includes(a) ? triat : a))];
        l.modificat = new Date().toISOString();
        m.put(l);
        marcarPendent(l.id);
      });
    });
  } catch (err) { avis('No s\'ha pogut desar: ' + err.message); return; }
  avis(`«${triat}»: ${afectats.length} ${afectats.length === 1 ? 'llibre canviat' : 'llibres canviats'}`);
  pintarAutorsRepetits(); pintarLlista();
});

on('#btn-autors', 'click', () => anarA('autors'));

/* ===================== Menú: còpia de seguretat ===================== */

function pintarMenu() {
  const n = llibres.length;
  const sense = llibres.filter(l => !ambPortada.has(l.id)).length;
  $('#menu-resum').textContent = `Tens ${n} llibres i còmics, ${n - sense} amb portada.`;
  $('#btn-classificar').textContent = `Classificar els meus pendents (${fmt(perClassificar().length)})`;
  $('#menu-usuari').textContent = `Ets ${nomDe(usuari)}. Les teves dades de lectura (llegit, dates i nota) són només teves.`;
  $('#btn-canviar-usuari').textContent = `No sóc ${nomDe(usuari)}: canviar a ${nomDe(altra())}`;
  $('#btn-senseportada').textContent = `Llibres sense portada (${sense})`;
  $('#btn-autors').textContent = `Autors repetits (${grupsAutors().length})`;
  $('#clau-google').value = clauGoogle();
  $('#sinc-url').value = urlSinc(); $('#sinc-clau').value = clauSinc();
  estatSinc();
  $('#estat-clau').textContent = clauGoogle() ? 'Google Books: activat.' : 'Google Books: no activat. Sense clau, molts llibres nous no es troben.';
}

on('#btn-exportar', 'click', () => ferCopia('biblioteca_copia'));

async function ferCopia(nom) {
  try {
    carregant('Preparant la còpia...');
    const zip = new JSZip();
    const dades = [];
    for (const ll of llibres) {
      const blob = await llegirPortada(ll.id);
      const copia = { ...ll, portada: blob ? 'portades/' + ll.id + '.jpg' : null };
      if (blob) zip.file(copia.portada, blob);
      dades.push(copia);
    }
    zip.file('dades.json', JSON.stringify(dades, null, 1));
    const contingut = await zip.generateAsync({ type: 'blob' });
    const avui = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(contingut);
    a.download = `${nom}_${avui}.zip`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    carregant(false);
    avis('Còpia desada a Baixades');
    return true;
  } catch (err) { carregant(false); avis('Error en fer la còpia: ' + err.message); return false; }
}

on('#fitxer-importar', 'change', async e => {
  const fitxer = e.target.files[0]; e.target.value = '';
  if (!fitxer) return;
  if (llibres.length && !confirm(`Ara tens ${llibres.length} llibres a l'app. Si importes aquesta còpia, se substituiran tots. Continuar?`)) return;
  try {
    carregant('Llegint el fitxer...');
    const zip = await JSZip.loadAsync(fitxer);
    const fitxerDades = zip.file('dades.json');
    if (!fitxerDades) throw new Error('Aquest fitxer no és una còpia de la biblioteca (no té dades.json)');
    const dades = JSON.parse(await fitxerDades.async('string'));
    if (!Array.isArray(dades) || !dades.every(d => d && d.id && 'titol' in d)) throw new Error('El fitxer dades.json no té el format esperat');
    dades.forEach(migrar);   // les còpies antigues passen al format nou (dades de lectura d'en Néstor)

    carregant('Esborrant les dades anteriors...');
    await tx(['llibres', 'portades'], 'readwrite', t => { t.objectStore('llibres').clear(); t.objectStore('portades').clear(); });
    urlsPortades.forEach(u => u && URL.revokeObjectURL(u)); urlsPortades.clear();

    await tx('llibres', 'readwrite', t => { const m = t.objectStore('llibres'); dades.forEach(d => m.put(d)); });

    let fetes = 0;
    const llista = dades.filter(d => d.portada && zip.file(d.portada));
    for (let i = 0; i < llista.length; i += 50) {
      const tros = llista.slice(i, i + 50);
      const blobs = await Promise.all(tros.map(d => zip.file(d.portada).async('blob')));
      await tx('portades', 'readwrite', t => {
        const m = t.objectStore('portades');
        tros.forEach((d, j) => m.put(new Blob([blobs[j]], { type: 'image/jpeg' }), d.id));
      });
      fetes += tros.length;
      carregant(`Carregant portades: ${fetes} de ${llista.length}`);
    }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    llibres = dades;
    ambPortada = new Set(await idsAmbPortada());
    // Per a la sincronització: tot el que s'ha importat s'ha d'enviar, i les portades no tenen data
    const pendents = {}; dades.forEach(d => { pendents[d.id] = Date.now(); });
    desarJSONPref('sincPendents', pendents); desarJSONPref('sincPortades', {});
    programarSinc();
    carregant(false);
    pintarLlista();
    alert(`Importació feta: ${dades.length} llibres i còmics, ${fetes} portades.`);
    history.back();
  } catch (err) {
    carregant(false);
    alert('No s\'ha pogut importar: ' + err.message);
    llibres = await totsElsLlibres(); ambPortada = new Set(await idsAmbPortada()); pintarLlista();
  }
});

/* ===================== Sincronització amb Google Drive ===================== */
// Un programa al Drive d'en Néstor (Google Apps Script) guarda els llibres i les portades.
// Cada mòbil li envia el que ha canviat i rep el que han canviat els altres.
// Al mòbil es guarda (localStorage):
//   sincUrl, sincClau: adreça i contrasenya del programa
//   sincRev: fins a quin canvi del servidor tenim
//   sincPendents: llibres canviats aquí que encara no s'han enviat
//   sincEsborrats: llibres esborrats aquí que encara no s'han enviat
//   sincPortades: data de la portada que hi ha a cada llibre en aquest mòbil

const sinc = { enMarxa: false, altraVegada: false, temporitzador: null, text: '' };
const urlSinc = () => llegirPreferencia('sincUrl', '').trim();
const clauSinc = () => llegirPreferencia('sincClau', '').trim();
function llegirJSONPref(clau, perDefecte) {
  try { return JSON.parse(localStorage.getItem(clau)) ?? perDefecte; } catch { return perDefecte; }
}
const desarJSONPref = (clau, valor) => desarPreferencia(clau, JSON.stringify(valor));

function marcarPendent(id) {
  const p = llegirJSONPref('sincPendents', {}); p[id] = Date.now() + Math.random(); desarJSONPref('sincPendents', p);
  programarSinc();
}
function marcarEsborrat(id) {
  const e = llegirJSONPref('sincEsborrats', {}); e[id] = new Date().toISOString(); desarJSONPref('sincEsborrats', e);
  const p = llegirJSONPref('sincPendents', {}); delete p[id]; desarJSONPref('sincPendents', p);
  programarSinc();
}
function programarSinc(ms = 3000) {
  if (!urlSinc() || !clauSinc()) return;
  clearTimeout(sinc.temporitzador); sinc.temporitzador = setTimeout(() => sincronitzar(false), ms);
}

function estatSinc(text) {
  if (text !== undefined) sinc.text = text;
  const el = $('#estat-sinc'); if (!el) return;
  if (!urlSinc() || !clauSinc()) { el.textContent = 'No activada. Cada mòbil té la seva còpia de la biblioteca.'; return; }
  const darrera = llegirPreferencia('sincDarrera', '');
  el.textContent = sinc.text || (darrera ? 'Última sincronització: ' + new Date(darrera).toLocaleString('ca') : 'Encara no s\'ha sincronitzat.');
}

async function cridarServidor(accio, dades) {
  let r;
  try {
    r = await fetch(urlSinc(), { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ clau: clauSinc(), accio, ...dades }) });
  } catch { throw new Error('No s\'ha pogut connectar amb el Drive (revisa l\'adreça i la connexió)'); }
  if (!r.ok) throw new Error('El Drive respon amb error ' + r.status);
  let j;
  try { j = await r.json(); } catch { throw new Error('Resposta estranya del Drive: revisa l\'adreça i que la implementació sigui per a «Qualsevol usuari»'); }
  if (j.error) throw new Error(j.error);
  return j;
}

const blobABase64 = (blob) => new Promise((ok, ko) => {
  const f = new FileReader(); f.onload = () => ok(String(f.result).split(',')[1]); f.onerror = () => ko(f.error); f.readAsDataURL(blob);
});
function base64ABlob(b64, tipus) {
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: tipus || 'image/jpeg' });
}

async function sincronitzar(manual) {
  if (!urlSinc() || !clauSinc()) { if (manual) avis('Primer cal posar l\'adreça i la contrasenya'); return; }
  if (sinc.enMarxa) { sinc.altraVegada = true; return; }
  if (!navigator.onLine) { estatSinc('Sense connexió: se sincronitzarà més tard.'); if (manual) avis('No hi ha connexió'); return; }
  sinc.enMarxa = true; sinc.altraVegada = false;
  estatSinc('Sincronitzant...');
  let canvisAqui = 0, pujades = 0, baixades = 0;
  try {
    // 1. Llibres
    const rev = Number(llegirPreferencia('sincRev', '0')) || 0;
    const pendents = llegirJSONPref('sincPendents', {});
    const esborrats = llegirJSONPref('sincEsborrats', {});
    const enviar = rev === 0 ? llibres : llibres.filter(l => pendents[l.id] !== undefined);
    const r = await cridarServidor('sincronitzar', { des: rev, llibres: enviar, esborrats });

    const ara = llegirJSONPref('sincPendents', {});
    // Si un llibre s'ha tornat a canviar aquí mentre s'enviava, no el trepitgem: s'enviarà la propera vegada
    const nous = r.llibres.filter(l => ara[l.id] === undefined || ara[l.id] === pendents[l.id]);
    const treure = r.esborrats.filter(id => llibres.some(l => l.id === id));
    if (nous.length || treure.length) {
      await tx(['llibres', 'portades'], 'readwrite', t => {
        const m = t.objectStore('llibres'), mp = t.objectStore('portades');
        nous.forEach(l => m.put(l));
        treure.forEach(id => { m.delete(id); mp.delete(id); });
      });
      const perId = new Map(llibres.map(l => [l.id, l]));
      nous.forEach(l => perId.set(l.id, l));
      treure.forEach(id => { perId.delete(id); oblidarPortada(id); ambPortada.delete(id); });
      llibres = [...perId.values()];
      canvisAqui = nous.length + treure.length;
    }
    Object.keys(pendents).forEach(id => { if (ara[id] === pendents[id]) delete ara[id]; });
    desarJSONPref('sincPendents', ara);
    const esb = llegirJSONPref('sincEsborrats', {}); Object.keys(esborrats).forEach(id => delete esb[id]); desarJSONPref('sincEsborrats', esb);
    desarPreferencia('sincRev', String(r.rev));
    if (canvisAqui) pintarLlista();

    // 2. Portades
    const stamps = llegirJSONPref('sincPortades', {});
    const ids = new Set(llibres.map(l => l.id));
    const servidor = r.portades || {};
    const aPujar = [...ambPortada].filter(id => ids.has(id) && (!(id in servidor) || (stamps[id] || '') > servidor[id]));
    const aBaixar = Object.keys(servidor).filter(id => ids.has(id) && (!ambPortada.has(id) || servidor[id] > (stamps[id] || '')));
    const total = aPujar.length + aBaixar.length;
    for (let i = 0; i < aPujar.length; i += 8) {
      estatSinc(`Pujant portades al Drive: ${i} de ${aPujar.length}...`);
      const tros = [];
      for (const id of aPujar.slice(i, i + 8)) {
        const blob = await llegirPortada(id);
        if (blob) tros.push({ id, stamp: stamps[id] || '', tipus: blob.type || 'image/jpeg', b64: await blobABase64(blob) });
      }
      const res = await cridarServidor('pujarPortades', { portades: tros });
      pujades += res.desades.length;
    }
    for (let i = 0; i < aBaixar.length; i += 8) {
      estatSinc(`Baixant portades del Drive: ${i} de ${aBaixar.length}...`);
      const res = await cridarServidor('baixarPortades', { ids: aBaixar.slice(i, i + 8) });
      for (const x of res.portades) {
        await desarPortada(x.id, base64ABlob(x.b64, x.tipus));
        stamps[x.id] = x.stamp; oblidarPortada(x.id); ambPortada.add(x.id);
        baixades++;
      }
      desarJSONPref('sincPortades', stamps);
    }
    if (baixades) pintarLlista();
    desarPreferencia('sincDarrera', new Date().toISOString());
    estatSinc('');
    if (manual || total) avis(canvisAqui || total ? `Sincronitzat: ${canvisAqui} llibres actualitzats, ${pujades} portades pujades, ${baixades} baixades` : 'Sincronitzat: no hi havia canvis');
  } catch (err) {
    estatSinc('Error en sincronitzar: ' + err.message);
    if (manual) avis('Error en sincronitzar: ' + err.message);
  } finally {
    sinc.enMarxa = false;
    if (!$('#vista-menu').hidden) pintarMenu();
    if (sinc.altraVegada) programarSinc(500);
  }
}

on('#btn-desar-sinc', 'click', async () => {
  const url = $('#sinc-url').value.trim(), clau = $('#sinc-clau').value.trim();
  if (url && !/^https:\/\/script\.google\.com\/.+\/exec$/.test(url)) {
    avis('L\'adreça ha de començar per https://script.google.com/ i acabar en /exec'); return;
  }
  desarPreferencia('sincUrl', url); desarPreferencia('sincClau', clau);
  if (!url || !clau) { estatSinc(''); pintarMenu(); avis('Sincronització desactivada'); return; }
  try {
    carregant('Comprovant la connexió amb el Drive...');
    const r = await cridarServidor('prova', {});
    carregant(false);
    avis(`Connectat. Al Drive hi ha ${r.llibres} llibres.`);
    sincronitzar(true);
  } catch (err) { carregant(false); estatSinc(''); pintarMenu(); avis(err.message); }
});
on('#btn-sinc-ara', 'click', () => sincronitzar(true));
window.addEventListener('online', () => programarSinc(1000));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') programarSinc(1000); });

/* ===================== Qui ets? ===================== */

function triarUsuari(u) {
  usuari = u; desarPreferencia('usuari', u);
  $('#finestra-usuari').hidden = true;
  pintarLlista();
  if (!$('#vista-menu').hidden) pintarMenu();
  if (!$('#vista-fitxa').hidden && actual) pintarFitxa();
}

on('#finestra-usuari', 'click', e => {
  const b = e.target.closest('button[data-usuari]'); if (b) triarUsuari(b.dataset.usuari);
});
on('#btn-canviar-usuari', 'click', () => {
  if (confirm(`Vols canviar a ${nomDe(altra())}? Veuràs les seves dades de lectura.`)) triarUsuari(altra());
});

/* ===================== Canvi de format de les dades (versió 17) ===================== */

// Abans de la versió 17, l'estat, les dates i la nota eren del llibre. Ara són de cada persona.
function migracioPendent() { return llibres.some(l => !l.propietat); }

async function ferMigracio(ambCopia) {
  $('#finestra-migracio').hidden = true;
  if (ambCopia && !(await ferCopia('biblioteca_copia_abans_v17'))) {
    if (!confirm('No s\'ha pogut fer la còpia. Vols convertir les dades igualment?')) { $('#finestra-migracio').hidden = false; return; }
  }
  carregant('Convertint les dades...');
  try {
    const canviats = llibres.filter(migrar);
    await tx('llibres', 'readwrite', t => { const m = t.objectStore('llibres'); canviats.forEach(l => m.put(l)); });
    carregant(false);
    avis(`Fet: ${canviats.length} llibres convertits`);
  } catch (err) {
    carregant(false);
    alert('No s\'ha pogut convertir: ' + err.message);
    llibres = await totsElsLlibres();
  }
  pintarLlista();
  if (!usuari) $('#finestra-usuari').hidden = false;
  programarSinc(1500);
}

on('#btn-migrar-copia', 'click', () => ferMigracio(true));
on('#btn-migrar-sense', 'click', () => {
  if (confirm('Segur? Sense còpia no es pot tornar enrere.')) ferMigracio(false);
});

/* ===================== Inici ===================== */

(async function inici() {
  try {
    bd = await obrirBD();
    llibres = await totsElsLlibres();
    ambPortada = new Set(await idsAmbPortada());
  } catch (err) {
    alert('No s\'ha pogut obrir la base de dades del mòbil: ' + err.message);
  }
  history.replaceState({ v: 'llista', n: 0 }, '');
  if (migracioPendent()) $('#finestra-migracio').hidden = false;
  else {
    if (!usuari) $('#finestra-usuari').hidden = false;
    programarSinc(1500);
  }
  pintarLlista();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
