const PDF_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.5.136/pdf.min.mjs';
const $ = id => document.getElementById(id);
const { cleanText, chunksFor, openingChunksFor } = window.BookText;
const speech = window.speechSynthesis;
const chapterPlayers = [$('audio'), $('audio-next')];
let audio = chapterPlayers[0];
const bookText = $('book-text');
const readingScroll = $('reading-scroll');
const chapterList = $('chapter-list');
const voice = $('voice-select');
const listen = $('listen-btn');
const speed = $('speed-options');
const presets = [...speed.querySelectorAll('[data-rate]')];
const contents = $('contents');
const library = $('library');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
const state = {
  book: null, chapter: 0, passages: [], passage: 0, phase: 'idle', engine: null, generation: 0,
  voiceStatus: 'checking', statusRequest: null, statusTimer: null,
  pending: null, prefetched: null, words: [], utterance: null, browserOffset: 0, importing: false
};

function stored(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function store(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

function applyTheme(theme) {
  const dark = theme === 'dark';
  const label = dark ? 'Switch to light theme' : 'Switch to dark theme';
  document.documentElement.dataset.theme = theme;
  const button = $('theme-btn');
  button.setAttribute('aria-label', label);
  button.title = label;
  button.querySelector('use').setAttribute('href', dark ? '#icon-sun' : '#icon-moon');
}

function followSystemTheme() {
  applyTheme(stored('sonora.reader.theme') || (systemTheme.matches ? 'dark' : 'light'));
}

function paragraphs(text) {
  return text.split(/\n\s*\n/).map(p => p.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean);
}

function buildChapters(text) {
  const headings = [...text.matchAll(/^(?:chapter\s+[0-9ivxlcdm]+(?:\s*[:.\u2014-].*)?|book\s+[0-9ivxlcdm]+(?:\s+.*)?)$/gim)]
    .filter(match => match[0].length < 100);
  if (headings.length) {
    const chapters = headings.map((heading, index) => ({
      title: heading[0],
      text: text.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim()
    })).filter(chapter => chapter.text);
    const front = text.slice(0, headings[0].index).trim();
    if (front) chapters.unshift({ title: 'Front matter', text: front });
    if (chapters.length) return chapters;
  }
  const sections = [];
  let section = '';
  for (const paragraph of paragraphs(text)) {
    if (section && section.length + paragraph.length + 2 > 11000) {
      sections.push(section);
      section = '';
    }
    section += (section ? '\n\n' : '') + paragraph;
  }
  if (section) sections.push(section);
  return sections.map((body, index) => ({ title: sections.length === 1 ? 'The beginning' : `Section ${index + 1}`, text: body }));
}

async function parsePdf(file) {
  let pdfjs;
  try {
    pdfjs = await import(PDF_URL);
    pdfjs.GlobalWorkerOptions.workerSrc = PDF_URL.replace('pdf.min.mjs', 'pdf.worker.min.mjs');
  } catch {
    throw new Error('The PDF reader could not load. Connect to the internet, or import an EPUB or text copy.');
  }
  let pdf;
  try {
    pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    const pages = [];
    for (let index = 1; index <= pdf.numPages; index++) {
      const page = await pdf.getPage(index);
      const content = await page.getTextContent();
      pages.push(content.items.map(item => item.str).join(' '));
    }
    return pages.join('\n\n');
  } catch (error) {
    if (error.name === 'PasswordException') throw new Error('This PDF is password protected. Import an unlocked copy.');
    if (/worker|fetch|network/i.test(error.message)) {
      throw new Error('The PDF reader could not load. Connect to the internet, or import an EPUB or text copy.');
    }
    throw new Error('This PDF could not be read. Try a fresh copy or export its text and import it as TXT.');
  } finally {
    await pdf?.destroy();
  }
}

function epubPath(packagePath, href) {
  const parts = packagePath.split('/').slice(0, -1);
  for (const part of decodeURIComponent(href.split(/[?#]/)[0]).split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

function epubSection(markup, index) {
  const template = document.createElement('template');
  template.innerHTML = markup;
  const content = template.content;
  content.querySelectorAll('script, style, nav, link, meta, title, iframe, object, svg').forEach(node => node.remove());
  content.querySelectorAll('p, div, section, blockquote, h1, h2, h3, h4, h5, h6, li, br').forEach(node => node.after('\n\n'));
  const heading = content.querySelector('h1, h2, h3, h4, h5, h6');
  const title = heading ? cleanText(heading.textContent).replace(/\s+/g, ' ') : '';
  const text = cleanText(content.textContent);
  if (!text) return null;
  if (!title || !text.startsWith(title) || text === title) return { title: `Section ${index + 1}`, text };
  return { title, text: text.slice(title.length).trim(), hasHeading: true };
}

async function parseEpub(file) {
  let zip;
  try {
    await import('./vendor/jszip-3.10.1.min.js');
    zip = await globalThis.JSZip.loadAsync(await file.arrayBuffer());
  } catch {
    throw new Error('This EPUB could not be opened. Try a fresh, DRM-free copy of the .epub file.');
  }
  async function xml(path) {
    const source = await zip.file(path)?.async('text');
    const document = new DOMParser().parseFromString(source || '', 'application/xml');
    if (document.querySelector('parsererror')) throw new Error('This EPUB package is incomplete. Download or export a fresh copy.');
    return document;
  }
  const container = await xml('META-INF/container.xml');
  const packagePath = container.getElementsByTagNameNS('*', 'rootfile')[0]?.getAttribute('full-path');
  const packageDoc = await xml(packagePath);
  const meta = name => cleanText(packageDoc.getElementsByTagNameNS('http://purl.org/dc/elements/1.1/', name)[0]?.textContent || '');
  const items = new Map([...packageDoc.getElementsByTagNameNS('*', 'item')].map(item => [item.getAttribute('id'), item]));
  const chapters = [];
  for (const ref of packageDoc.getElementsByTagNameNS('*', 'itemref')) {
    if (ref.getAttribute('linear') === 'no') continue;
    const item = items.get(ref.getAttribute('idref'));
    const href = item?.getAttribute('href');
    if (item?.getAttribute('properties')?.split(/\s+/).includes('nav')) continue;
    if (item && !['application/xhtml+xml', 'text/html'].includes(item.getAttribute('media-type'))) continue;
    try {
      const entry = href && zip.file(epubPath(packagePath, href));
      if (!entry) throw new Error();
      const chapter = epubSection(await entry.async('text'), chapters.length);
      if (chapter) chapters.push(chapter);
    } catch {
      throw new Error('A section in this EPUB could not be read. Try downloading or exporting a fresh, DRM-free copy.');
    }
  }
  const text = chapters.map(chapter => chapter.hasHeading ? `${chapter.title}\n\n${chapter.text}` : chapter.text).join('\n\n');
  return { title: meta('title'), author: meta('creator'), chapters, text };
}

async function readBook(file, sample = {}) {
  const extension = file.name.split('.').at(-1).toLowerCase();
  const filename = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim();
  let book;
  if (extension === 'epub') {
    book = await parseEpub(file);
  } else {
    const text = cleanText(extension === 'pdf' ? await parsePdf(file) : await file.text());
    book = { text, chapters: buildChapters(text) };
  }
  if (!book.text || !book.chapters.length) {
    const advice = {
      pdf: 'If this is a scan, use OCR to add selectable text, then import it again.',
      epub: 'Import a DRM-free EPUB with readable text, or export the book as TXT.'
    };
    throw new Error(`No readable text was found. ${advice[extension] || 'Choose a TXT or Markdown file with text.'}`);
  }
  return { ...book, title: book.title || filename || 'Untitled book', ...sample };
}

function positionKey(book) {
  let hash = 2166136261;
  const source = book.title + '\n' + book.text;
  for (let index = 0; index < source.length; index++) hash = Math.imul(hash ^ source.charCodeAt(index), 16777619);
  return `sonora.reader.position.${source.length}.${hash >>> 0}`;
}

function savePosition() {
  const passage = state.passages[state.passage];
  if (passage) store(state.book.key, JSON.stringify({ chapter: state.chapter, offset: passage.offset }));
}

function readPosition(key) {
  try { return JSON.parse(stored(key)); } catch { return null; }
}

function displayTitle(title) {
  return title.replace(/^chapter\s+[0-9ivxlcdm]+\s*[:.\u2014-]\s*(?=\S)/i, '').replace(/(?<=\w)\.$/, '');
}

function renderContents() {
  const { book } = state;
  $('book-title').textContent = book.title;
  $('book-meta').textContent = `${book.chapters.length.toLocaleString()} ${book.chapters.length === 1 ? 'chapter' : 'chapters'}`;
  chapterList.replaceChildren(...book.chapters.map((chapter, index) => {
    const button = document.createElement('button');
    const number = document.createElement('span');
    number.className = 'chapter-index';
    number.setAttribute('aria-hidden', 'true');
    number.textContent = String(index + 1).padStart(2, '0');
    button.className = 'chapter-item';
    button.type = 'button';
    button.dataset.chapter = index;
    button.append(number, displayTitle(chapter.title));
    return button;
  }));
}

function renderChapter(index) {
  state.chapter = index;
  const chapter = state.book.chapters[index];
  $('chapter-title').textContent = displayTitle(chapter.title);
  $('chapter-position').textContent = `Chapter ${index + 1} of ${state.book.chapters.length}`;
  chapterList.querySelector('[aria-current]')?.removeAttribute('aria-current');
  chapterList.children[index].setAttribute('aria-current', 'true');

  let offset = 0;
  state.passages = [];
  bookText.replaceChildren(...paragraphs(chapter.text).map((paragraph, index) => {
    const node = document.createElement('p');
    node.textContent = paragraph;
    node.tabIndex = 0;
    node.dataset.passage = state.passages.length;
    const chunks = index === 0 ? openingChunksFor(paragraph) : chunksFor(paragraph);
    let from = 0;
    for (const text of chunks) {
      const start = paragraph.indexOf(text, from);
      state.passages.push({ text, node, start, offset: offset + start });
      from = start + text.length;
    }
    offset += paragraph.length + 2;
    return node;
  }));
  state.passage = 0;
  readingScroll.scrollTop = 0;
}

function showReader(book) {
  book.key = positionKey(book);
  const saved = readPosition(book.key);
  state.book = book;
  $('landing-view').hidden = true;
  $('reader-view').hidden = $('transport').hidden = $('contents-btn').hidden = $('conversion-actions').hidden = false;
  $('reader-book-title').textContent = book.title;
  $('reader-author').textContent = book.author || '';
  $('reader-author').hidden = !book.author;
  renderContents();
  const chapter = Number.isInteger(saved?.chapter) && book.chapters[saved.chapter] ? saved.chapter : 0;
  renderChapter(chapter);
  const index = Math.max(0, state.passages.findIndex(passage => passage.offset === saved?.offset));
  $('chapter-title').focus({ preventScroll: true });
  selectPassage(index, { reveal: index > 0, notice: index > 0 || chapter > 0 ? 'Saved passage' : '' });
}

function importStatus(message, error = false) {
  const status = $('import-status');
  status.dataset.error = String(error);
  status.textContent = message;
  status.hidden = !message;
}

async function importBook(load, label) {
  if (state.importing) return;
  state.importing = true;
  importStatus(`Opening ${label}…`);
  try {
    showReader(await load());
    importStatus('');
  } catch (error) {
    importStatus(`${label} · ${error.message}`, true);
  } finally {
    state.importing = false;
  }
}

async function loadSample() {
  const response = await fetch('moby-dick.txt');
  if (!response.ok) throw new Error('The sample could not be loaded. Reload the studio and try again.');
  const text = await response.text();
  const start = text.lastIndexOf('\nCHAPTER 1. Loomings.', text.indexOf('Call me Ishmael.'));
  const end = text.indexOf('*** END OF THE PROJECT GUTENBERG EBOOK', start);
  const file = new File([text.slice(Math.max(0, start), end < 0 ? undefined : end)], 'moby-dick.txt');
  return readBook(file, { title: 'Moby-Dick', author: 'Herman Melville' });
}

function passageRange(passage, start, length) {
  const range = new Range();
  range.setStart(passage.node.firstChild, passage.start + start);
  range.setEnd(passage.node.firstChild, passage.start + start + length);
  return range;
}

function highlight(name, range) {
  if (!globalThis.CSS?.highlights || !globalThis.Highlight) return;
  if (range) CSS.highlights.set(name, new Highlight(range));
  else CSS.highlights.delete(name);
}

function markPassage() {
  const passage = state.passages[state.passage];
  if (passage) highlight('sonora-passage', passageRange(passage, 0, passage.text.length));
}

function markWord(start, length) {
  const passage = state.passages[state.passage];
  const count = Math.min(length, passage.text.length - start);
  highlight('sonora-word', count > 0 && start >= 0 ? passageRange(passage, start, count) : null);
}

function revealPassage() {
  const passage = state.passages[state.passage];
  const position = passageRange(passage, 0, 1).getBoundingClientRect();
  const scrollport = readingScroll.getBoundingClientRect();
  if (position.top < scrollport.top + 15 || position.bottom > scrollport.bottom - 34) {
    readingScroll.scrollTop += position.top - scrollport.top - 26;
  }
}

function updateProgress() {
  const progress = $('passage-progress');
  if (state.phase === 'complete') progress.value = 1;
  else if (state.engine === 'local' && Number.isFinite(audio.duration) && audio.duration > 0) progress.value = audio.currentTime / audio.duration;
  else if (state.engine === 'browser') progress.value = state.browserOffset / state.passages[state.passage].text.length;
  else progress.value = 0;
}

function pauseLibraryPlayers(except) {
  for (const player of $('job-list').querySelectorAll('audio')) {
    if (player !== except && !player.paused) player.pause();
  }
}

function claimStudioPlayback(player) {
  pauseLibraryPlayers(player);
  window.dispatchEvent(new Event('sonora-studio-playback'));
}

function connectPlaybackOwnership() {
  window.addEventListener('sonora-studio-pause', () => {
    pausePlayback();
    pauseLibraryPlayers();
  });
  $('job-list').addEventListener('play', event => {
    const player = event.target;
    if (!(player instanceof HTMLAudioElement) || player.paused) return;
    pausePlayback();
    claimStudioPlayback(player);
  }, true);
}

function setPlayback(phase, message) {
  state.phase = phase;
  const status = $('voice-state');
  status.dataset.error = String(phase === 'error');
  const text = message || (phase === 'pending' ? preparingMessage() : {
    idle: 'Ready to read', playing: 'Playing', paused: 'Paused',
    complete: 'Chapter complete', error: 'Playback failed. Try again.'
  }[phase]);
  if (status.textContent !== text) status.textContent = text;
  const label = ({
    pending: 'Cancel', playing: 'Pause', paused: 'Resume', error: 'Retry'
  })[phase] || (text === 'Saved passage' ? 'Resume' : 'Play');
  listen.querySelector('span').textContent = label;
  listen.querySelector('use').setAttribute('href', phase === 'playing' ? '#icon-pause' : phase === 'pending' ? '#icon-close' : '#icon-play');
  listen.setAttribute('aria-label', phase === 'pending' ? 'Cancel preparation' : label);
  updateProgress();
}

function preparingMessage() {
  if (state.engine === 'browser') return 'Starting browser voice…';
  return ['ready', 'unavailable'].includes(state.voiceStatus) ? 'Preparing passage…' : 'Starting local voice…';
}

function checkVoice() {
  clearTimeout(state.statusTimer);
  state.statusRequest ||= (async () => {
    try {
      const response = await fetch('/api/narration/status', { signal: AbortSignal.timeout(6000) });
      const data = response.ok ? await response.json() : {};
      state.voiceStatus = data.ready ? 'ready' : data.state === 'loading' ? 'loading' : 'unavailable';
    } catch {
      state.voiceStatus = 'unavailable';
    }
    state.statusRequest = null;
    if (state.phase === 'pending' && state.engine === 'local') setPlayback('pending');
    if (state.voiceStatus === 'loading' || state.phase === 'pending' && state.engine === 'local') {
      state.statusTimer = setTimeout(checkVoice, 1500);
    }
  })();
}

function playbackError(error, generation) {
  if (generation !== state.generation) return;
  stopPlayback();
  setPlayback('error', error.message);
}

async function generatePassage(text, selectedVoice, priority, signal) {
  let response;
  try {
    response = await fetch('/api/narration/render', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, voice: selectedVoice, priority }), signal
    });
  } catch {
    throw new Error('Could not reach the local voice. Check that Sonora is running, then retry.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.audioUrl) throw new Error(data?.error || 'Could not prepare local audio. Try again.');
  return data;
}

async function preloadPassage(player, data, signal) {
  const response = await fetch(data.audioUrl, { signal });
  if (!response.ok) throw new Error('Could not load local audio. Retry this passage.');
  const wav = await response.blob();
  signal.throwIfAborted();
  await new Promise((resolve, reject) => {
    const finish = error => {
      player.removeEventListener('canplay', ready);
      player.removeEventListener('error', failed);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve();
    };
    const ready = () => finish();
    const failed = () => finish(new Error('Could not prepare local audio. Retry this passage.'));
    const aborted = () => finish(signal.reason);
    player.addEventListener('canplay', ready);
    player.addEventListener('error', failed);
    signal.addEventListener('abort', aborted);
    player.src = URL.createObjectURL(wav);
  });
  return data;
}

function renderRequest(index, priority, player) {
  const controller = new AbortController();
  const { signal } = controller;
  const result = generatePassage(state.passages[index].text, voice.value, priority, signal)
    .then(data => preloadPassage(player, data, signal))
    .then(data => ({ data }), error => ({ error }));
  return { index, player, controller, result };
}

function clearAudio(player) {
  player.pause();
  const source = player.getAttribute('src');
  if (!source) return;
  player.removeAttribute('src');
  player.load();
  URL.revokeObjectURL(source);
}

function stopPlayback(keepPrepared = false) {
  state.generation++;
  state.pending?.controller.abort();
  state.pending = null;
  if (!keepPrepared) {
    state.prefetched?.controller.abort();
    state.prefetched = null;
  }
  if (state.engine === 'browser') speech.cancel();
  state.utterance = null;
  state.engine = null;
  state.words = [];
  for (const player of chapterPlayers) {
    if (player !== state.prefetched?.player) clearAudio(player);
  }
  highlight('sonora-word');
  highlight('sonora-passage');
}

async function playLocal(generation, bufferOpening) {
  const prepared = state.prefetched;
  state.prefetched = null;
  const index = state.passage;
  let request = prepared;
  if (prepared && prepared.index !== index) {
    prepared.controller.abort();
    clearAudio(prepared.player);
    request = null;
  }
  request ||= renderRequest(index, 0, audio);
  state.pending = request;
  if (index + 1 < state.passages.length) {
    const standby = chapterPlayers.find(player => player !== request.player);
    state.prefetched = renderRequest(index + 1, 2, standby);
  }
  checkVoice();
  let result = await request.result;
  if (generation !== state.generation) return;
  if (result.error && request === prepared) {
    clearAudio(request.player);
    request = renderRequest(index, 0, request.player);
    state.pending = request;
    result = await request.result;
  }
  if (generation !== state.generation) return;
  if (result.error) return playbackError(result.error, generation);
  if (bufferOpening) await state.prefetched?.result;
  if (generation !== state.generation) return;
  try {
    audio = request.player;
    state.words = result.data.words || [];
    await audio.play();
    if (generation !== state.generation) return;
    state.pending = null;
    setPlayback('playing');
  } catch (error) {
    playbackError(error, generation);
  }
}

function playBrowser(generation) {
  if (!speech?.getVoices().length) {
    playbackError(new Error('No browser voices are installed. Select Heart or Bella and try again.'), generation);
    return;
  }
  const passage = state.passages[state.passage];
  const offset = state.browserOffset;
  const utterance = new SpeechSynthesisUtterance(passage.text.slice(offset));
  const current = () => generation === state.generation && utterance === state.utterance;
  utterance.rate = audio.defaultPlaybackRate;
  utterance.onstart = () => { if (current()) setPlayback('playing'); };
  utterance.onend = () => { if (current()) finishPassage(); };
  utterance.onerror = () => {
    if (current()) playbackError(new Error('The browser voice could not read this passage. Try Heart or Bella.'), generation);
  };
  utterance.onboundary = event => {
    if (!current() || state.phase !== 'playing') return;
    state.browserOffset = offset + event.charIndex;
    markWord(state.browserOffset, event.charLength || 1);
    updateProgress();
  };
  state.utterance = utterance;
  speech.resume();
  speech.speak(utterance);
}

async function startPlayback(joining = false) {
  if (!state.passages[state.passage]) return;
  if (!joining) claimStudioPlayback();
  const generation = state.generation;
  if (state.phase === 'paused' && state.engine) {
    try {
      if (state.engine === 'browser') speech.resume();
      else {
        setPlayback('pending', 'Resuming…');
        await audio.play();
      }
      if (generation === state.generation) setPlayback('playing');
    } catch (error) {
      playbackError(error, generation);
    }
    return;
  }
  state.engine = voice.value === 'browser' ? 'browser' : 'local';
  setPlayback('pending');
  markPassage();
  savePosition();
  if (state.engine === 'browser') playBrowser(generation);
  else await playLocal(generation, !joining);
}

function pausePlayback() {
  if (state.phase === 'pending') {
    stopPlayback();
    markPassage();
    setPlayback('idle', 'Preparation canceled');
    return;
  }
  if (state.phase !== 'playing') return;
  if (state.engine === 'browser') speech.pause();
  else audio.pause();
  setPlayback('paused');
}

function selectPassage(index, { reveal = false, play = false, keepPrepared = false, paused = false, notice = '' } = {}) {
  stopPlayback(keepPrepared);
  state.passage = index;
  state.browserOffset = 0;
  const count = state.passages.length;
  $('passage-copy').textContent = `Passage ${index + 1} of ${count}`;
  $('previous-btn').setAttribute('aria-disabled', String(!index && !state.chapter));
  $('next-btn').setAttribute('aria-disabled', String(index + 1 === count && state.chapter + 1 === state.book.chapters.length));
  if (!play) setPlayback(paused ? 'paused' : 'idle', notice);
  savePosition();
  if (index || notice || play) markPassage();
  if (reveal) revealPassage();
  if (play) startPlayback(keepPrepared);
}

function movePassage(direction) {
  const play = ['pending', 'playing'].includes(state.phase);
  const paused = state.phase === 'paused';
  const index = state.passage + direction;
  if (index >= 0 && index < state.passages.length) {
    selectPassage(index, { reveal: true, play, paused, keepPrepared: play && direction === 1 });
    return;
  }
  const chapter = state.chapter + direction;
  if (!state.book.chapters[chapter]) return;
  renderChapter(chapter);
  selectPassage(direction === 1 ? 0 : state.passages.length - 1, { reveal: direction === -1, play, paused });
}

function finishPassage() {
  if (state.phase !== 'playing') return;
  if (state.passage + 1 < state.passages.length) {
    selectPassage(state.passage + 1, { play: true, keepPrepared: true });
  } else {
    stopPlayback();
    setPlayback('complete');
  }
}

function toggleListening() {
  if (state.phase === 'playing' || state.phase === 'pending') {
    pausePlayback();
  } else if (state.phase === 'complete') {
    selectPassage(0, { reveal: true, play: true });
  } else {
    startPlayback();
  }
}

function setSpeed(rate) {
  if (!(rate >= 1 && rate <= 3)) return;
  const label = `${rate}×`;
  $('speed-range').value = rate;
  $('speed-value').textContent = label;
  $('speed-label').textContent = label;
  $('speed-label').setAttribute('aria-label', `Playback speed, ${label}`);
  for (const button of presets) button.setAttribute('aria-pressed', String(Number(button.dataset.rate) === rate));
  for (const player of chapterPlayers) player.defaultPlaybackRate = player.playbackRate = rate;
  store('sonora.reader.rate', rate);

  if (state.engine === 'browser') {
    const resume = state.phase !== 'paused';
    stopPlayback();
    markPassage();
    if (resume) startPlayback();
  }
}

function selectParagraph(event) {
  if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
  if (event.type === 'click' && !window.getSelection()?.isCollapsed) return;
  const paragraph = event.target.closest('[data-passage]');
  if (!paragraph) return;
  if (event.type === 'keydown') event.preventDefault();
  selectPassage(Number(paragraph.dataset.passage), { play: true });
}

function libraryStatus(message) {
  const status = $('library-status');
  status.textContent = message;
  status.hidden = !message;
}

async function fetchJson(url, options, failure) {
  const response = await fetch(url, options).catch(() => { throw new Error(failure); });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || failure);
  return result;
}

async function exportBook(preview) {
  const button = $(preview ? 'preview-btn' : 'export-btn');
  button.disabled = true;
  libraryStatus('Saving conversion…');
  try {
    const text = preview ? state.book.chapters[state.chapter].text : state.book.text;
    const title = state.book.title + (preview ? ' — Preview' : '');
    const job = await fetchJson('/api/books', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, title, voice: voice.value === 'browser' ? 'af_heart' : voice.value, preview })
    }, 'Could not start conversion. Try again.');
    libraryStatus(job.state === 'complete' ? 'Your MP3 is ready.' : 'Conversion saved.');
    await refreshJobs();
    $('library-status').scrollIntoView({ block: 'nearest' });
  } catch (error) {
    libraryStatus(error.message);
  } finally {
    button.disabled = false;
  }
}

async function refreshJobs() {
  try {
    const { jobs } = await fetchJson('/api/books', {}, 'Could not load conversions.');
    const list = $('job-list');
    for (const job of jobs) {
      let row = list.querySelector(`[data-job="${job.id}"]`);
      if (row && row.dataset.state === job.state && row.dataset.completed === String(job.completed)) continue;
      if (!row) {
        row = document.createElement('div');
        row.className = 'job-row';
        row.dataset.job = job.id;
        list.append(row);
      }
      row.dataset.state = job.state;
      row.dataset.completed = job.completed;
      const info = document.createElement('div');
      const title = document.createElement('strong');
      const status = document.createElement('p');
      title.textContent = job.title;
      status.textContent = job.state === 'complete'
        ? `${job.duration < 60 ? Math.round(job.duration) + ' sec' : Math.round(job.duration / 60) + ' min'} · ${(job.length / 1048576).toFixed(1)} MB`
        : job.state === 'failed' ? job.error : `${job.state} · ${job.completed} / ${job.total} passages`;
      info.append(title, status);
      row.replaceChildren(info);
      if (job.state === 'complete') {
        const player = document.createElement('audio');
        player.controls = true;
        player.preload = 'none';
        player.src = job.audioUrl;
        const link = document.createElement('a');
        link.href = job.audioUrl;
        link.textContent = 'Download MP3';
        link.className = 'secondary-button';
        row.append(player, link);
      } else if (job.state === 'failed') {
        const retry = document.createElement('button');
        retry.className = 'secondary-button';
        retry.textContent = 'Retry saved job';
        retry.onclick = async () => {
          try {
            await fetchJson(`/api/books/${job.id}/retry`, { method: 'POST' }, 'Could not retry this job.');
            await refreshJobs();
          } catch (error) {
            libraryStatus(error.message);
          }
        };
        row.append(retry);
      } else {
        const progress = document.createElement('progress');
        progress.setAttribute('aria-label', `Conversion progress for ${job.title}`);
        progress.max = job.total;
        progress.value = job.completed;
        row.append(progress);
      }
    }
    $('empty-library').hidden = jobs.length > 0;
  } catch (error) {
    libraryStatus(error.message);
  }
}

function updateBrowserVoice() {
  const option = voice.querySelector('[value="browser"]');
  option.hidden = option.disabled = !speech?.getVoices().length;
}

document.querySelectorAll('[data-import]').forEach(button => button.addEventListener('click', () => $('book-input').click()));
$('book-input').addEventListener('change', event => {
  const input = event.currentTarget;
  const file = input.files[0];
  input.value = '';
  if (file) importBook(() => readBook(file), file.name);
});
$('sample-btn').addEventListener('click', () => importBook(loadSample, 'Moby-Dick'));
$('contents-btn').addEventListener('click', () => {
  contents.showModal();
  chapterList.querySelector('[aria-current="true"]')?.focus();
});
chapterList.addEventListener('click', event => {
  const button = event.target.closest('[data-chapter]');
  if (!button || Number(button.dataset.chapter) === state.chapter) return;
  renderChapter(Number(button.dataset.chapter));
  selectPassage(0);
});
$('library-btn').addEventListener('click', () => {
  library.showModal();
  refreshJobs();
});
$('preview-btn').addEventListener('click', () => exportBook(true));
$('export-btn').addEventListener('click', () => exportBook(false));
$('copy-feed').addEventListener('click', async () => {
  try {
    const { feedUrl } = await fetchJson('/api/feed', {}, 'Could not load your private feed.');
    const field = $('feed-url');
    field.value = feedUrl;
    field.hidden = false;
    try {
      await navigator.clipboard.writeText(feedUrl);
      libraryStatus('Private RSS URL copied.');
    } catch {
      field.focus();
      field.select();
      libraryStatus('Copy the private RSS URL from the selected field.');
    }
  } catch (error) {
    libraryStatus(error.message);
  }
});

listen.addEventListener('click', toggleListening);
$('previous-btn').addEventListener('click', () => movePassage(-1));
$('next-btn').addEventListener('click', () => movePassage(1));
bookText.addEventListener('click', selectParagraph);
bookText.addEventListener('keydown', selectParagraph);
voice.addEventListener('change', () => {
  const phase = state.phase;
  stopPlayback();
  state.browserOffset = 0;
  markPassage();
  if (phase === 'pending') startPlayback();
  else setPlayback(phase === 'idle' ? 'idle' : 'paused');
});
for (const player of chapterPlayers) {
  player.addEventListener('timeupdate', () => {
    if (player !== audio || state.engine !== 'local' || state.phase !== 'playing') return;
    updateProgress();
    const word = state.words.find(word => audio.currentTime >= word.start && audio.currentTime < word.end);
    markWord(word?.textOffset, word?.length);
  });
  player.addEventListener('ended', () => { if (player === audio && state.engine === 'local') finishPassage(); });
  player.addEventListener('error', () => {
    if (player === audio && state.engine === 'local' && state.phase === 'playing' && audio.error) {
      playbackError(new Error('Could not play local audio. Retry this passage.'), state.generation);
    }
  });
}
$('speed-range').addEventListener('input', event => setSpeed(Number(event.target.value)));
presets.forEach(button => button.addEventListener('click', () => {
  setSpeed(Number(button.dataset.rate));
  speed.open = false;
  $('speed-label').focus();
}));
document.addEventListener('click', event => { if (!speed.contains(event.target)) speed.open = false; });
speed.addEventListener('keydown', event => {
  if (event.key === 'Escape' && speed.open) {
    speed.open = false;
    $('speed-label').focus();
  }
});
$('theme-btn').addEventListener('click', () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(theme);
  store('sonora.reader.theme', theme);
});
window.addEventListener('pagehide', () => {
  stopPlayback();
  pauseLibraryPlayers();
  if (state.book) setPlayback('idle', 'Saved passage');
  clearTimeout(state.statusTimer);
});
speech?.addEventListener('voiceschanged', updateBrowserVoice);
systemTheme.addEventListener('change', followSystemTheme);
followSystemTheme();
setSpeed(Number(stored('sonora.reader.rate')) || 1);
updateBrowserVoice();
connectPlaybackOwnership();
checkVoice();
setInterval(() => { if (library.open) refreshJobs(); }, 3000);
