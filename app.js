'use strict';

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
const desarLlibre = (ll) => tx('llibres', 'readwrite', t => { t.objectStore('llibres').put(ll); });
const llegirPortada = (id) => tx('portades', 'readonly', t => req(t.objectStore('portades').get(id)));
const desarPortada = (id, blob) => tx('portades', 'readwrite', t => { t.objectStore('portades').put(blob, id); });
const esborrarLlibreBD = (id) => tx(['llibres', 'portades'], 'readwrite', t => {
  t.objectStore('llibres').delete(id); t.objectStore('portades').delete(id);
});

/* ===================== Estat de l'app ===================== */

let llibres = [];
const filtre = { estat: 'Llegit', tipus: '', text: '', ordre: 'titol' };
const urlsPortades = new Map();   // id -> URL de la imatge ja carregada
let actual = null;                // llibre que es mostra a la fitxa
let editant = null;               // còpia del llibre que s'edita
let novaPortada = null;           // imatge triada al formulari

const $ = (s) => document.querySelector(s);
const colla = new Intl.Collator('ca', { sensitivity: 'base', numeric: true });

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

/* ===================== Navegació ===================== */
// Cada pantalla queda a l'historial perquè el botó "enrere" del mòbil funcioni.

const vistes = ['llista', 'fitxa', 'form', 'menu'];

function mostrarVista(nom) {
  vistes.forEach(v => { $('#vista-' + v).hidden = (v !== nom); });
  window.scrollTo(0, nom === 'llista' ? (mostrarVista.scrollLlista || 0) : 0);
}

function anarA(nom, dades = {}) {
  if (!$('#vista-llista').hidden) mostrarVista.scrollLlista = window.scrollY;
  history.pushState({ v: nom, ...dades }, '');
  pintarVista({ v: nom, ...dades });
}

function pintarVista(estat) {
  const v = estat?.v || 'llista';
  if (v === 'fitxa') { actual = llibres.find(l => l.id === estat.id); if (!actual) return pintarVista({}); pintarFitxa(); }
  if (v === 'form') { if (!editant) return pintarVista({}); }
  if (v === 'menu') pintarMenu();
  mostrarVista(v);
}

window.addEventListener('popstate', e => {
  if (e.state?.v !== 'form') { editant = null; novaPortada = null; }
  pintarVista(e.state);
});

document.querySelectorAll('[data-tornar]').forEach(b => b.addEventListener('click', () => history.back()));

/* ===================== Llista ===================== */

function cognom(ll) {
  const a = (ll.autors && ll.autors[0]) || '';
  const parts = a.trim().split(/\s+/);
  return (parts[parts.length - 1] || '') + ' ' + a;
}

function normalitzar(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function llibresFiltrats(ambEstat = true) {
  const t = normalitzar(filtre.text.trim());
  return llibres.filter(ll =>
    (!ambEstat || !filtre.estat || ll.estat === filtre.estat) &&
    (!filtre.tipus || ll.tipus === filtre.tipus) &&
    (!t || normalitzar([ll.titol, (ll.autors || []).join(' '), ll.serie].join(' ')).includes(t))
  );
}

function ordenar(llista) {
  const o = filtre.ordre;
  return llista.sort((a, b) => {
    if (o === 'autor') return colla.compare(cognom(a), cognom(b)) || colla.compare(a.titol, b.titol);
    if (o === 'nota') return (b.nota ?? -1) - (a.nota ?? -1) || colla.compare(a.titol, b.titol);
    if (o === 'lectura') return (b.dataFinal || '').localeCompare(a.dataFinal || '') || colla.compare(a.titol, b.titol);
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

async function posarPortada(id, contenidor) {
  const url = await urlPortada(id);
  if (url) contenidor.innerHTML = `<img src="${url}" alt="" loading="lazy">`;
}

function pintarLlista() {
  // Comptadors de cada pestanya (tenint en compte la cerca i el tipus)
  const base = llibresFiltrats(false);
  document.querySelectorAll('#pestanyes button').forEach(b => {
    const e = b.dataset.estat;
    b.querySelector('span').textContent = base.filter(ll => !e || ll.estat === e).length;
    b.classList.toggle('actiu', e === filtre.estat);
  });

  $('#buit').hidden = llibres.length > 0;
  const graella = $('#graella');
  graella.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const ll of ordenar(llibresFiltrats())) {
    const b = document.createElement('button');
    b.className = 'targeta';
    b.innerHTML = `<div class="coberta" data-id="${esc(ll.id)}"><div class="sense">${esc(ll.titol)}</div></div>
      <div class="t">${esc(ll.titol)}</div>${ll.nota != null ? `<div class="e">${estrelles(ll.nota)}</div>` : ''}`;
    b.addEventListener('click', () => anarA('fitxa', { id: ll.id }));
    frag.appendChild(b);
    observador.observe(b.querySelector('.coberta'));
  }
  graella.appendChild(frag);
}

$('#pestanyes').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  filtre.estat = b.dataset.estat; pintarLlista(); window.scrollTo(0, 0);
});
$('#cerca').addEventListener('input', e => { filtre.text = e.target.value; pintarLlista(); });
$('#filtre-tipus').addEventListener('change', e => { filtre.tipus = e.target.value; pintarLlista(); });
$('#ordre').addEventListener('change', e => { filtre.ordre = e.target.value; pintarLlista(); });
$('#btn-menu').addEventListener('click', () => anarA('menu'));

/* ===================== Fitxa ===================== */

async function pintarFitxa() {
  const ll = actual;
  const url = await urlPortada(ll.id);
  const files = [
    ['Estat', ll.estat],
    ['Tipus', ll.tipus + (ll.format === 'Ebook' ? ' (ebook)' : '')],
    ['Sèrie', ll.serie ? ll.serie + (ll.numSerie != null ? ' #' + ll.numSerie : '') : ''],
    ['Començat', dataCurta(ll.dataInici)],
    ['Acabat', dataCurta(ll.dataFinal)],
    ['Editorial', ll.editorial],
    ['Publicat', ll.dataPublicacio],
    ['Pàgines', ll.pagines],
    ['ISBN', ll.isbn],
    ['Afegit', dataCurta(ll.dataAlta)],
  ].filter(f => f[1] !== '' && f[1] != null);

  $('#fitxa').innerHTML = `
    ${url ? `<img class="portada-gran" src="${url}" alt="">` : ''}
    <h2>${esc(ll.titol)}</h2>
    <div class="autors">${esc((ll.autors || []).join(', '))}</div>
    ${ll.nota != null ? `<div class="estrelles">${estrelles(ll.nota)}</div>` : ''}
    <div>${(ll.categories || []).map(c => `<span class="etiqueta">${esc(c)}</span>`).join('')}</div>
    <dl>${files.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    ${ll.comentari ? `<div class="bloc"><b>Comentari</b><br>${esc(ll.comentari).replace(/\n/g, '<br>')}</div>` : ''}
    ${ll.sinopsi ? `<div class="bloc">${esc(ll.sinopsi).replace(/\n/g, '<br>')}</div>` : ''}`;
}

$('#btn-editar').addEventListener('click', () => obrirFormulari(actual));

/* ===================== Formulari (editar i afegir) ===================== */

function obrirFormulari(ll) {
  editant = ll ? JSON.parse(JSON.stringify(ll)) : {
    id: 'n' + Date.now(), tipus: 'Llibre', estat: 'Pendent', titol: '', autors: [], serie: null, numSerie: null,
    categories: [], format: 'Paper', dataPublicacio: null, editorial: null, pagines: null, isbn: null, sinopsi: null,
    dataInici: null, dataFinal: null, nota: null, comentari: '', portada: null,
    dataAlta: new Date().toISOString().slice(0, 10), ocult: {}, nou: true
  };
  novaPortada = null;
  const f = $('#form');
  f.reset();
  $('#form-titol').textContent = ll ? 'Editar' : 'Afegir';
  $('#btn-esborrar').hidden = !ll;
  const e = editant;
  f.titol.value = e.titol || '';
  f.autors.value = (e.autors || []).join(', ');
  f.tipus.value = e.tipus; f.format.value = e.format || 'Paper'; f.estat.value = e.estat;
  f.dataInici.value = e.dataInici || ''; f.dataFinal.value = e.dataFinal || '';
  f.comentari.value = e.comentari || '';
  f.serie.value = e.serie || ''; f.numSerie.value = e.numSerie ?? '';
  f.categories.value = (e.categories || []).join(', ');
  f.editorial.value = e.editorial || ''; f.dataPublicacio.value = e.dataPublicacio || '';
  f.pagines.value = e.pagines ?? ''; f.isbn.value = e.isbn || ''; f.sinopsi.value = e.sinopsi || '';
  $('#llista-categories').innerHTML = [...new Set(llibres.flatMap(l => l.categories || []))]
    .sort(colla.compare).map(c => `<option value="${esc(c)}">`).join('');
  pintarEstrellesEdit();
  const img = $('#form-img');
  img.removeAttribute('src');
  if (ll) urlPortada(ll.id).then(u => { if (u) img.src = u; });
  anarA('form');
}

function pintarEstrellesEdit() {
  const cont = $('#form-estrelles');
  const n = editant.nota || 0;
  cont.innerHTML = [1, 2, 3, 4, 5].map(i => {
    const ple = Math.max(0, Math.min(1, n - (i - 1))) * 100;
    return `<span class="estrella">☆<span class="ple" style="width:${ple}%">★</span>
      <button type="button" data-v="${i - 0.5}" aria-label="${i - 0.5} estrelles"></button>
      <button type="button" data-v="${i}" aria-label="${i} estrelles"></button></span>`;
  }).join('') + `<button type="button" class="treure">${editant.nota != null ? 'Sense nota' : ''}</button>`;
}

$('#form-estrelles').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  editant.nota = b.classList.contains('treure') ? null : Number(b.dataset.v);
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

$('#form-fitxer').addEventListener('change', async e => {
  const fitxer = e.target.files[0]; if (!fitxer) return;
  try {
    novaPortada = await reduirImatge(fitxer);
    $('#form-img').src = URL.createObjectURL(novaPortada);
  } catch (err) { avis(err.message); }
  e.target.value = '';
});

const llistaDeText = (s) => s.split(',').map(x => x.trim()).filter(Boolean);
const textONull = (s) => s.trim() || null;

$('#btn-desar').addEventListener('click', async () => {
  const f = $('#form');
  if (!f.titol.value.trim()) { avis('Cal posar-hi un títol'); f.titol.focus(); return; }
  const e = editant;
  e.titol = f.titol.value.trim();
  e.autors = llistaDeText(f.autors.value);
  e.tipus = f.tipus.value; e.format = f.format.value; e.estat = f.estat.value;
  e.dataInici = f.dataInici.value || null; e.dataFinal = f.dataFinal.value || null;
  e.comentari = f.comentari.value.trim();
  e.serie = textONull(f.serie.value);
  const num = f.numSerie.value.trim().replace(',', '.');
  e.numSerie = num === '' || isNaN(num) ? null : Number(num);
  e.categories = llistaDeText(f.categories.value);
  e.editorial = textONull(f.editorial.value); e.dataPublicacio = textONull(f.dataPublicacio.value);
  const pag = parseInt(f.pagines.value, 10); e.pagines = isNaN(pag) || pag <= 0 ? null : pag;
  e.isbn = textONull(f.isbn.value); e.sinopsi = textONull(f.sinopsi.value);
  const eraNou = !!e.nou; delete e.nou;
  try {
    if (novaPortada) {
      await desarPortada(e.id, novaPortada);
      e.portada = 'portades/' + e.id + '.jpg';
      const vella = urlsPortades.get(e.id); if (vella) URL.revokeObjectURL(vella);
      urlsPortades.delete(e.id);
    }
    await desarLlibre(e);
  } catch (err) { avis('No s\'ha pogut desar: ' + err.message); return; }
  const i = llibres.findIndex(l => l.id === e.id);
  if (i >= 0) llibres[i] = e; else llibres.push(e);
  editant = null; novaPortada = null;
  pintarLlista();
  avis(eraNou ? 'Llibre afegit' : 'Canvis desats');
  if (eraNou) { history.replaceState({ v: 'fitxa', id: e.id }, ''); pintarVista({ v: 'fitxa', id: e.id }); }
  else history.back();
});

$('#btn-esborrar').addEventListener('click', async () => {
  if (!confirm(`Segur que vols esborrar «${editant.titol}»? No es pot desfer.`)) return;
  const id = editant.id;
  await esborrarLlibreBD(id);
  llibres = llibres.filter(l => l.id !== id);
  urlsPortades.delete(id);
  editant = null;
  pintarLlista();
  history.go(-2);
  avis('Llibre esborrat');
});

$('#btn-afegir').addEventListener('click', () => obrirFormulari(null));

/* ===================== Menú: còpia de seguretat ===================== */

async function pintarMenu() {
  const n = llibres.length;
  const portades = await tx('portades', 'readonly', t => req(t.objectStore('portades').count()));
  $('#menu-resum').textContent = `Tens ${n} llibres i còmics, ${portades} amb portada.`;
}

$('#btn-exportar').addEventListener('click', async () => {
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
    a.download = `biblioteca_copia_${avui}.zip`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    carregant(false);
    avis('Còpia desada a Baixades');
  } catch (err) { carregant(false); avis('Error en fer la còpia: ' + err.message); }
});

$('#fitxer-importar').addEventListener('change', async e => {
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

    carregant('Esborrant les dades anteriors...');
    await tx(['llibres', 'portades'], 'readwrite', t => { t.objectStore('llibres').clear(); t.objectStore('portades').clear(); });
    urlsPortades.forEach(u => u && URL.revokeObjectURL(u)); urlsPortades.clear();

    await tx('llibres', 'readwrite', t => { const m = t.objectStore('llibres'); dades.forEach(d => m.put(d)); });

    let fetes = 0;
    const ambPortada = dades.filter(d => d.portada && zip.file(d.portada));
    for (let i = 0; i < ambPortada.length; i += 50) {
      const tros = ambPortada.slice(i, i + 50);
      const blobs = await Promise.all(tros.map(d => zip.file(d.portada).async('blob')));
      await tx('portades', 'readwrite', t => {
        const m = t.objectStore('portades');
        tros.forEach((d, j) => m.put(new Blob([blobs[j]], { type: 'image/jpeg' }), d.id));
      });
      fetes += tros.length;
      carregant(`Carregant portades: ${fetes} de ${ambPortada.length}`);
    }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    llibres = dades;
    carregant(false);
    pintarLlista();
    alert(`Importació feta: ${dades.length} llibres i còmics, ${fetes} portades.`);
    history.back();
  } catch (err) {
    carregant(false);
    alert('No s\'ha pogut importar: ' + err.message);
    llibres = await totsElsLlibres(); pintarLlista();
  }
});

/* ===================== Inici ===================== */

(async function inici() {
  try {
    bd = await obrirBD();
    llibres = await totsElsLlibres();
  } catch (err) {
    alert('No s\'ha pogut obrir la base de dades del mòbil: ' + err.message);
  }
  history.replaceState({ v: 'llista' }, '');
  pintarLlista();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
