(() => {
  'use strict';

  /* ---------- constantes e utilidades ---------- */
  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
  const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  const TESS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/tesseract.js/5.1.1/tesseract.min.js';
  const TESS_LANG = { 'pt-BR': 'por', 'en-US': 'eng', 'es-ES': 'spa' };
  const SUITS = [['♠', ''], ['♥', 'red'], ['♦', 'red'], ['♣', '']];
  const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;

  const state = {
    doc: null, bookId: null, numPages: 0,
    page: 1, idx: 0, view: 'text',
    playing: false, repeatPage: false,
    sents: {}, counts: {},
    lang: 'pt-BR', rate: 1, voice: null,
    sleepMode: 'off', sleepUntil: 0, sleepTimer: null,
    saveTimer: null, wake: null,
  };
  let speakId = 0;          // invalida falas antigas
  let renderTask = null;    // render da página atual
  let voices = [];

  /* ---------- IndexedDB (PDF, progresso e texto extraído ficam no aparelho) ---------- */
  let dbp = null;
  function db() {
    return dbp ||= new Promise((res, rej) => {
      const r = indexedDB.open('cartamarcada', 1);
      r.onupgradeneeded = () => ['meta', 'files', 'texts'].forEach((n) => r.result.createObjectStore(n));
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function tx(store, mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => res(out ? out.result : undefined);
      t.onerror = () => rej(t.error);
    });
  }
  const put = (s, k, v) => tx(s, 'readwrite', (os) => os.put(v, k));
  const get = (s, k) => tx(s, 'readonly', (os) => os.get(k));
  const del = (s, k) => tx(s, 'readwrite', (os) => os.delete(k));
  async function deleteTexts(id) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction('texts', 'readwrite');
      const os = t.objectStore('texts');
      const r = os.getAllKeys();
      r.onsuccess = () => r.result.filter((k) => String(k).startsWith(id + '|')).forEach((k) => os.delete(k));
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    });
  }

  /* ---------- utilidades de UI ---------- */
  let toastT;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastT);
    toastT = setTimeout(() => t.classList.remove('show'), 2600);
  }
  function flip(el) { el.classList.remove('turn'); void el.offsetWidth; el.classList.add('turn'); }
  function showOcr(msg) {
    const el = $('ocrStatus');
    el.textContent = msg ? 'OCR · ' + msg : '';
    el.classList.toggle('hidden', !msg);
  }
  const fmtSize = (b) => (b / 1048576).toFixed(1) + ' MB';

  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    $('btnTheme').textContent = t === 'dark' ? '☀' : '☾';
    document.querySelector('meta[name="theme-color"]').content = t === 'dark' ? '#090204' : '#f8f0ea';
    localStorage.setItem('cm.theme', t);
  }

  /* ---------- texto: normalização e frases ---------- */
  function normalize(t) {
    return t
      .replace(/-\s*\n\s*(?=\p{Ll})/gu, '')          // junta palavras partidas por hífen
      .replace(/\n{2,}/g, '\u0001').replace(/\s*\n\s*/g, ' ')
      .replace(/\u0001/g, '\n\n').replace(/[ \t]+/g, ' ').trim();
  }
  function splitSentences(t) {
    return t.split(/\n\n+|(?<=[.!?…])\s+/u).map((s) => s.trim()).filter((s) => s.length > 1);
  }

  /* ---------- OCR (Tesseract.js, carregado só quando preciso) ---------- */
  const loaded = {};
  function loadScript(src) {
    if (!loaded[src]) {
      loaded[src] = new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = res;
        s.onerror = () => { delete loaded[src]; rej(new Error('falha ao carregar ' + src)); };
        document.head.appendChild(s);
      });
    }
    return loaded[src];
  }
  let ocr = null, ocrLang = null;
  async function drawForOcr(p) {
    const page = await state.doc.getPage(p);
    const vp = page.getViewport({ scale: 2 });
    const c = document.createElement('canvas');
    c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    return c;
  }
  async function ocrPage(p) {
    const tess = TESS_LANG[state.lang];
    await loadScript(TESS_URL);
    if (!ocr || ocrLang !== tess) {
      if (ocr) await ocr.terminate();
      ocr = null;
      ocr = await Tesseract.createWorker(tess, 1, {
        logger: (m) => { if (m.status && m.progress != null) showOcr(`${m.status.replace(/_/g, ' ')} ${Math.round(m.progress * 100)}%`); },
      });
      ocrLang = tess;
    }
    const { data } = await ocr.recognize(await drawForOcr(p));
    return data.text;
  }

  /* ---------- texto de uma página (cache no aparelho) ---------- */
  async function pageText(p) {
    const key = state.bookId + '|' + p;
    const cached = await get('texts', key);
    if (cached !== undefined) return cached;

    const page = await state.doc.getPage(p);
    const tc = await page.getTextContent();
    let text = normalize(tc.items.map((it) => it.str + (it.hasEOL ? '\n' : ' ')).join(''));
    let ok = true;

    if (text.replace(/\s/g, '').length < 30) {          // sem camada de texto: é digitalizada
      showOcr(`página ${p}`);
      try { text = normalize(await ocrPage(p)); }
      catch (err) { ok = false; text = ''; toast('OCR precisa de internet na primeira vez'); }
      finally { showOcr(''); }
    }
    if (ok) await put('texts', key, text);
    return text;
  }
  function ensurePage(p) {
    if (!state.sents[p]) {
      state.sents[p] = pageText(p).then((t) => {
        const s = splitSentences(t);
        state.counts[p] = s.length;
        return s;
      });
    }
    return state.sents[p];
  }

  /* ---------- voz (Web Speech API: gratuita, sem chave) ---------- */
  function voiceScore(v) {
    let s = 0;
    if (/natural|neural|premium|enhanced/i.test(v.name)) s += 5;
    if (/google/i.test(v.name)) s += 3;
    if (/microsoft/i.test(v.name)) s += 2;
    if (v.localService) s += 1;                          // offline
    if (v.lang.toLowerCase() === state.lang.toLowerCase()) s += 1;
    return s;
  }
  function loadVoices() {
    voices = synth ? synth.getVoices() : [];
    fillVoices();
  }
  function fillVoices() {
    const sel = $('voiceSelect');
    const p = state.lang.slice(0, 2).toLowerCase();
    const list = voices.filter((v) => v.lang.toLowerCase().startsWith(p)).sort((a, b) => voiceScore(b) - voiceScore(a));
    sel.textContent = '';
    if (!list.length) {
      sel.add(new Option('Voz padrão do aparelho', ''));
      state.voice = null;
      return;
    }
    list.forEach((v) => sel.add(new Option(`${v.name} · ${v.localService ? 'offline' : 'online'}`, v.voiceURI)));
    const saved = localStorage.getItem('cm.voice');
    state.voice = list.find((v) => v.voiceURI === saved) || list[0];
    sel.value = state.voice.voiceURI;
  }

  function setPlayUI() {
    const b = $('btnPlay');
    b.textContent = state.playing ? '❚❚' : '▶';
    b.setAttribute('aria-label', state.playing ? 'Pausar' : 'Reproduzir');
    b.classList.toggle('is-playing', state.playing);
  }
  async function keepAwake(on) {
    try {
      if (on && 'wakeLock' in navigator) state.wake = await navigator.wakeLock.request('screen');
      else if (!on && state.wake) { await state.wake.release(); state.wake = null; }
    } catch (_) { /* sem suporte: segue normal */ }
  }

  function play() {
    if (!state.doc) return;
    if (!synth) { toast('Este navegador não tem leitura em voz.'); return; }
    state.playing = true;
    setPlayUI();
    keepAwake(true);
    speakCurrent();
  }
  function stop() {
    state.playing = false;
    speakId++;
    if (synth) synth.cancel();
    setPlayUI();
    keepAwake(false);
  }
  function togglePlay() { state.playing ? stop() : play(); }

  async function speakCurrent() {
    const my = ++speakId;
    if (!state.playing || !state.doc) return;
    const s = await ensurePage(state.page);
    if (my !== speakId) return;
    if (!s.length) return advance(my);
    state.idx = clamp(state.idx, 0, s.length - 1);
    highlight();
    const u = new SpeechSynthesisUtterance(s[state.idx]);
    u.lang = state.lang;
    if (state.voice) u.voice = state.voice;
    u.rate = state.rate;
    u.onend = () => { if (my === speakId) advance(my); };
    u.onerror = (e) => {
      if (my === speakId && !['interrupted', 'canceled'].includes(e.error)) { stop(); toast('Erro na voz: ' + e.error); }
    };
    synth.speak(u);
  }

  function sleepDue(endOfPage) {
    if (state.sleepMode === 'off') return false;
    if (state.sleepMode === 'page') return endOfPage;
    return Date.now() >= state.sleepUntil;
  }
  async function advance(my) {
    if (my !== speakId) return;
    const s = await ensurePage(state.page);
    if (my !== speakId) return;
    const atEnd = state.idx + 1 >= s.length;
    if (sleepDue(atEnd)) return sleep();
    if (!atEnd) { state.idx++; return speakCurrent(); }
    if (state.repeatPage && s.length) { state.idx = 0; return speakCurrent(); }
    if (state.page < state.numPages) { await seek(state.page + 1, 0); return speakCurrent(); }
    stop();
    toast('Fim do documento ♥');
  }

  /* ---------- navegação ---------- */
  // Move para (p, i). Frases negativas ou além do fim atravessam páginas.
  async function seek(p, i, force = false) {
    p = clamp(p, 1, state.numPages);
    const s = await ensurePage(p);
    if (i >= s.length && p < state.numPages) return seek(p + 1, i - s.length, force);
    if (i < 0 && p > 1) { const prev = await ensurePage(p - 1); return seek(p - 1, prev.length + i, force); }
    const changed = p !== state.page || force;
    state.page = p;
    state.idx = clamp(i, 0, Math.max(0, s.length - 1));
    if (changed) await buildPage(); else highlight();
    scheduleSave();
  }
  async function jumpTo(p, i, force = false) {
    const was = state.playing;
    speakId++;
    if (synth) synth.cancel();
    await seek(p, i, force);
    if (was) speakCurrent();
  }

  function updateProgress() {
    if (!state.numPages) return;
    const n = state.counts[state.page] || 0;
    const frac = n ? state.idx / n : 0;
    $('progressFill').style.width = (((state.page - 1 + frac) / state.numPages) * 100).toFixed(2) + '%';
    $('pageInfo').textContent = `${state.page} / ${state.numPages}`;
    $('btnPrevPage').disabled = state.page <= 1;
    $('btnNextPage').disabled = state.page >= state.numPages;
  }

  function highlight() {
    const art = $('textView');
    art.querySelectorAll('.cur').forEach((e) => e.classList.remove('cur'));
    const sp = art.children[state.idx];
    if (sp) {
      sp.classList.add('cur');
      if (state.playing) sp.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    updateProgress();
    scheduleSave();
  }

  async function renderCanvas() {
    const page = await state.doc.getPage(state.page);
    const wrap = $('pageView');
    const avail = Math.max(280, wrap.clientWidth - 32);
    const base = page.getViewport({ scale: 1 });
    const dpr = window.devicePixelRatio || 1;
    const vp = page.getViewport({ scale: (avail / base.width) * dpr });
    const canvas = $('pdfCanvas');
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    canvas.style.width = vp.width / dpr + 'px';
    canvas.style.height = vp.height / dpr + 'px';
    if (renderTask) renderTask.cancel();
    renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
    try { await renderTask.promise; } catch (_) { /* cancelado ao trocar de página */ }
  }

  async function buildPage() {
    if (!state.doc) return;
    const isText = state.view === 'text';
    $('textView').classList.toggle('hidden', !isText);
    $('pageView').classList.toggle('hidden', isText);
    $('viewText').classList.toggle('active', isText);
    $('viewPage').classList.toggle('active', !isText);

    if (isText) {
      const art = $('textView');
      const s = await ensurePage(state.page);
      art.textContent = '';
      if (!s.length) {
        art.textContent = 'Esta página não tem texto legível. Experimente o modo Página.';
      }
      s.forEach((t, i) => {
        const sp = document.createElement('span');
        sp.className = 'sent';
        sp.tabIndex = 0;
        sp.textContent = t + ' ';
        sp.addEventListener('click', () => jumpTo(state.page, i));
        art.appendChild(sp);
      });
      flip(art);
      highlight();
    } else {
      await renderCanvas();
      flip($('pageView'));
      updateProgress();
    }
  }

  /* ---------- livro: abrir, salvar, remover ---------- */
  async function openBook(id) {
    const meta = await get('meta', id);
    const blob = await get('files', id);
    if (!meta || !blob) { toast('Não encontrei esse arquivo.'); return; }
    stop();
    try {
      state.doc = await pdfjsLib.getDocument({ data: await blob.arrayBuffer() }).promise;
    } catch (_) {
      toast('Não consegui abrir este PDF.');
      return;
    }
    Object.assign(state, { bookId: id, numPages: state.doc.numPages, sents: {}, counts: {} });
    $('docTitle').textContent = meta.name;
    $('library').classList.add('hidden');
    $('reader').classList.remove('hidden');
    window.scrollTo(0, 0);
    await seek(clamp(meta.page || 1, 1, state.numPages), meta.idx || 0, true);
    await put('meta', id, { ...meta, pages: state.numPages, read: Date.now() });
  }

  async function saveNow() {
    clearTimeout(state.saveTimer);
    if (!state.bookId) return;
    const m = await get('meta', state.bookId);
    if (!m) return;
    await put('meta', state.bookId, { ...m, page: state.page, idx: state.idx, pages: state.numPages, read: Date.now() });
  }
  function scheduleSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(saveNow, 1200);
  }

  async function addFiles(list) {
    const files = [...list].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
    if (!files.length) { toast('Escolha um arquivo PDF.'); return; }
    for (const f of files) {
      const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await put('files', id, f);
      await put('meta', id, {
        id, name: f.name.replace(/\.pdf$/i, ''), size: f.size,
        added: Date.now(), read: Date.now(), page: 1, idx: 0, pages: 0,
      });
    }
    toast(files.length === 1 ? 'Carta na mesa ♥' : `${files.length} cartas na mesa ♥`);
    refreshLibrary();
  }

  async function removeBook(m) {
    if (!confirm(`Remover "${m.name}" da mesa?`)) return;
    await del('meta', m.id);
    await del('files', m.id);
    await deleteTexts(m.id);
    refreshLibrary();
    toast('Carta removida ♣');
  }

  async function refreshLibrary() {
    const metas = ((await tx('meta', 'readonly', (os) => os.getAll())) || []).sort((a, b) => b.read - a.read);
    const ul = $('bookList');
    ul.textContent = '';
    $('emptyMsg').classList.toggle('hidden', metas.length > 0);
    metas.forEach((m, i) => {
      const [suit, cls] = SUITS[i % SUITS.length];
      const pct = m.pages ? Math.round(((m.page - 1) / m.pages) * 100) : 0;
      const li = document.createElement('li');
      li.className = 'book-card';
      li.innerHTML =
        `<button class="book-open" type="button">` +
        `<span class="suit-big ${cls}" aria-hidden="true">${suit}</span>` +
        `<span class="bk-title"></span><span class="bk-meta"></span>` +
        `<span class="bk-bar"><i></i></span></button>` +
        `<button class="btn icon bk-del" type="button" aria-label="Remover">✕</button>`;
      li.querySelector('.bk-title').textContent = m.name;
      li.querySelector('.bk-meta').textContent =
        `pág. ${m.page}${m.pages ? ' de ' + m.pages : ''} · ${pct}% · ${fmtSize(m.size)}`;
      li.querySelector('.bk-bar i').style.width = pct + '%';
      li.querySelector('.book-open').onclick = () => openBook(m.id);
      li.querySelector('.bk-del').onclick = () => removeBook(m);
      ul.appendChild(li);
    });
  }

  /* ---------- modo sono ---------- */
  function sleep() {
    stop();
    clearInterval(state.sleepTimer);
    state.sleepMode = 'off';
    $('sleepSelect').value = 'off';
    $('sleepCount').textContent = '';
    saveNow();
    $('sleepOverlay').classList.remove('hidden');
  }
  function tick() {
    const left = state.sleepUntil - Date.now();
    if (left <= 0) {
      clearInterval(state.sleepTimer);
      if (!state.playing) return sleep();
      $('sleepCount').textContent = 'até o fim da frase';
      return;
    }
    const m = Math.floor(left / 60000), s = Math.floor(left / 1000) % 60;
    $('sleepCount').textContent = `☾ ${m}:${String(s).padStart(2, '0')}`;
  }
  function setSleep(v) {
    clearInterval(state.sleepTimer);
    state.sleepMode = v;
    if (v === 'off') { $('sleepCount').textContent = ''; return; }
    if (v === 'page') { $('sleepCount').textContent = 'fim da página'; return; }
    state.sleepUntil = Date.now() + (+v) * 60000;
    tick();
    state.sleepTimer = setInterval(tick, 1000);
  }

  /* ---------- eventos ---------- */
  $('btnPlay').onclick = togglePlay;
  $('btnPrev').onclick = () => jumpTo(state.page, state.idx - 1);
  $('btnNext').onclick = () => jumpTo(state.page, state.idx + 1);
  $('btnRew').onclick = () => jumpTo(state.page, state.idx - 10);
  $('btnFwd').onclick = () => jumpTo(state.page, state.idx + 10);
  $('btnPrevPage').onclick = () => jumpTo(state.page - 1, 0, true);
  $('btnNextPage').onclick = () => jumpTo(state.page + 1, 0, true);
  $('btnRepeat').onclick = () => {
    state.repeatPage = !state.repeatPage;
    $('btnRepeat').setAttribute('aria-pressed', String(state.repeatPage));
    toast(state.repeatPage ? 'Repetindo a página ⟲' : 'Repetição desligada');
  };
  $('btnGoto').onclick = () => {
    $('gotoInput').value = state.page;
    $('gotoInput').max = state.numPages;
    $('gotoDlg').showModal();
    $('gotoInput').select();
  };
  $('gotoDlg').addEventListener('close', () => {
    if ($('gotoDlg').returnValue !== 'ok') return;
    const n = parseInt($('gotoInput').value, 10);
    if (n >= 1 && n <= state.numPages) jumpTo(n, 0, true);
  });
  $('viewText').onclick = () => { state.view = 'text'; buildPage(); };
  $('viewPage').onclick = () => { state.view = 'page'; buildPage(); };

  $('voiceSelect').onchange = (e) => {
    state.voice = voices.find((v) => v.voiceURI === e.target.value) || null;
    localStorage.setItem('cm.voice', e.target.value);
    if (state.playing) jumpTo(state.page, state.idx);
  };
  $('langSelect').onchange = (e) => {
    state.lang = e.target.value;
    localStorage.setItem('cm.lang', state.lang);
    fillVoices();
    if (state.playing) jumpTo(state.page, state.idx);
  };
  $('rateSelect').onchange = (e) => {
    state.rate = +e.target.value;
    localStorage.setItem('cm.rate', e.target.value);
    if (state.playing) jumpTo(state.page, state.idx);
  };
  $('sleepSelect').onchange = (e) => setSleep(e.target.value);
  $('sleepWake').onclick = () => { $('sleepOverlay').classList.add('hidden'); toast('Bom dia ✦ Continue quando quiser.'); };

  $('btnBack').onclick = async () => {
    stop();
    await saveNow();
    $('reader').classList.add('hidden');
    $('library').classList.remove('hidden');
    refreshLibrary();
  };
  $('btnTheme').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');

  $('fileInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
  const dz = $('dropzone');
  dz.addEventListener('click', () => $('fileInput').click());
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('fileInput').click(); }
  });
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); }));
  dz.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));

  document.addEventListener('keydown', (e) => {
    if ($('reader').classList.contains('hidden') || $('gotoDlg').open) return;
    if (e.target.closest && e.target.closest('input, select, textarea')) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowRight') jumpTo(state.page, state.idx + 1);
    else if (e.key === 'ArrowLeft') jumpTo(state.page, state.idx - 1);
    else if (e.key === 'PageDown') jumpTo(state.page + 1, 0, true);
    else if (e.key === 'PageUp') jumpTo(state.page - 1, 0, true);
  });

  document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
  window.addEventListener('pagehide', () => saveNow());

  /* ---------- instalação (atalho no celular e no PC) ---------- */
  let deferredInstall = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstall = e;
    $('btnInstall').classList.add('pulse');
  });
  window.addEventListener('appinstalled', () => {
    deferredInstall = null;
    $('btnInstall').classList.add('hidden');
    toast('Atalho criado ♠');
  });
  $('btnInstall').onclick = async () => {
    if (deferredInstall) {
      deferredInstall.prompt();
      await deferredInstall.userChoice;
      deferredInstall = null;
      return;
    }
    toast('No Chrome: menu ⋮ → “Instalar app” ou “Adicionar à tela inicial”.');
  };

  /* ---------- inicialização ---------- */
  function boot() {
    if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    else toast('Abra uma vez com internet para carregar o leitor.');

    applyTheme(localStorage.getItem('cm.theme') ||
      (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));

    state.lang = localStorage.getItem('cm.lang') || 'pt-BR';
    $('langSelect').value = state.lang;
    state.rate = +(localStorage.getItem('cm.rate') || 1);
    $('rateSelect').value = String(state.rate);

    if (synth) {
      loadVoices();
      synth.onvoiceschanged = loadVoices;
    } else {
      $('voiceSelect').add(new Option('Leitura indisponível', ''));
    }

    if (matchMedia('(display-mode: standalone)').matches) $('btnInstall').classList.add('hidden');
    if (new URLSearchParams(location.search).get('acao') === 'abrir') $('dropzone').classList.add('glow');

    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    refreshLibrary();
  }
  boot();
})();
