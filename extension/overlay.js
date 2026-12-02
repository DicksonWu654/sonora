(() => {
  const OVERLAY_VERSION = '0.4.20';
  if (window.__sonoraOverlay) {
    if (window.__sonoraOverlay.version === OVERLAY_VERSION) {
      window.__sonoraOverlay.toggle();
      return;
    }
    try { window.__sonoraOverlay.dispose?.(); } catch {}
    document.querySelector('#sonora-overlay-root')?.remove();
    delete window.__sonoraOverlay;
  }

  const pdfSource = window.__sonoraPdfUrl;
  delete window.__sonoraPdfUrl;
  let frameChoice = window.__sonoraFrameChoice || null;
  delete window.__sonoraFrameChoice;
  let frameNotice = window.__sonoraFrameNotice || (pdfSource ? 'PDF text is available in Sonora’s reader. Save this PDF, then choose it with Import file.' : '');
  delete window.__sonoraFrameNotice;
  let initialStatus = message({ type: 'sonora-status' });
  initialStatus.catch(() => {});
  let documentPort = null;
  let ownsPlayback = false;
  try { documentPort = chrome.runtime.connect?.({ name: 'sonora-reader' }); } catch {}
  let pageType = pageTypeFor(location.href);
  const CHATGPT_CONTAINMENT = 'coarse';
  const { cleanText, chunksFor } = window.BookText;
  const { contains: containsNode, parentOf, compare: compareNodes } = window.SonoraPassages;
  const speech = window.SonoraSpeech;
  const speed = window.SonoraSpeed;
  const MAX_PAGE_CHARS = 240000;
  const PAGE_CLASS = 'sonora-readable-block';
  const CURRENT_CLASS = 'sonora-current-block';
  let docsSurface = null;
  let docsEntries = [];
  let docsDocumentChanged = false;
  let reconcileEntries = window.SonoraPassages.createReconciler();
  let pageEntries = [];
  const entriesByKey = new Map();
  const entriesByNode = new WeakMap();
  const entriesByScope = new Map();
  let orderedEntriesDirty = false;
  let characterCount = 0;
  let entryCount = 0;
  let codeEntryCount = 0;
  let domRevision = 0;
  const extractionCache = new WeakMap();
  const dirtyTextNodes = new WeakSet();
  const insertedRoots = new WeakMap();
  let insertionEpoch = 0;
  function isTextDirty(node) {
    if (dirtyTextNodes.has(node)) return true;
    const epoch = extractionCache.get(node)?.epoch || 0;
    for (let parent = node; parent; parent = parent.parentElement) {
      if ((insertedRoots.get(parent) || 0) > epoch) return true;
      if (parent === source.root) break;
    }
    return false;
  }
  const textVersions = new WeakMap();
  const source = findReadableSource();
  const visibilityStyle = isChatGPTPage() && CHATGPT_CONTAINMENT !== 'none' ? document.createElement('style') : null;
  const skippedTurns = new WeakSet();
  if (visibilityStyle) {
    visibilityStyle.id = 'sonora-chatgpt-visibility';
  }
  function scrollportsFor(node) {
    const ports = [];
    const scrollingElement = document.scrollingElement;
    for (let parent = node?.parentElement; parent; parent = parent.parentElement) {
      if (parent === scrollingElement || parent === document.body) continue;
      if (/auto|scroll|overlay/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight) ports.push(parent);
    }
    if (scrollingElement?.scrollHeight > scrollingElement?.clientHeight) ports.push(scrollingElement);
    return ports;
  }
  function relevantScroll(event) {
    const target = event?.target;
    return !target || target === document || target === window || containsNode(source.root, target) || target.contains?.(source.root);
  }
  let containmentFrame = null, containedNode = null, containmentScan = null, containmentToken = 0;
  let finishContainment;
  const whenContained = new Promise(resolve => { finishContainment = resolve; });
  function unsafeContainmentNode(node) {
    return node.localName.includes('-') || Boolean(node.shadowRoot) || /^(fixed|sticky)$/.test(getComputedStyle(node).position);
  }
  function cancelContainmentScan() {
    if (containmentScan?.timer != null) clearTimeout(containmentScan.timer);
    containmentScan = null;
  }
  function safeContainmentChanges(roots) {
    const started = performance.now();
    let visited = 0;
    for (const root of roots) {
      if (!root.isConnected) continue;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = root; node; node = walker.nextNode()) {
        if (++visited > 256 || (visited > 16 && performance.now() - started > 3) || unsafeContainmentNode(node)) return false;
      }
    }
    return true;
  }
  function checkContainmentChanges(records) {
    const target = containedNode || containmentScan?.target;
    if (!target) return;
    if (!target.isConnected) { setTurnContainment(false); return; }
    const roots = new Set();
    for (const record of records) {
      const changed = record.type === 'attributes' ? [record.target] : record.addedNodes || [];
      for (const node of changed) if (node.nodeType === Node.ELEMENT_NODE && (target.contains(node) || (record.type === 'attributes' && node.contains(target)))) {
        roots.add(node);
        if (roots.size > 64) { setTurnContainment(false); return; }
      }
    }
    if (containmentScan) {
      roots.forEach(node => containmentScan.dirty.add(node));
      if (containmentScan.dirty.size > 64) setTurnContainment(false);
    } else if (!safeContainmentChanges(roots)) setTurnContainment(false);
  }
  function findContainmentTarget() {
    cancelContainmentScan();
    const turns = source.root?.querySelectorAll('[data-testid^="conversation-turn-"]');
    let target = turns?.[0]?.parentElement;
    while (target && !target.contains(turns[turns.length - 1])) target = target.parentElement;
    if (!target || !containsNode(source.root, target)) { setTurnContainment(false); return; }
    const scan = containmentScan = { target, node: target, walker: document.createTreeWalker(target, NodeFilter.SHOW_ELEMENT), dirty: new Set(), timer: null };
    function batch() {
      scan.timer = null;
      if (containmentScan !== scan) return;
      if (state.closed || !target.isConnected || !target.contains(scan.node)) { setTurnContainment(false); return; }
      if (performance.now() - lastPositionChange < 150) { scan.timer = setTimeout(batch, 150); return; }
      const started = performance.now();
      do {
        if (unsafeContainmentNode(scan.node)) { setTurnContainment(false); return; }
        scan.node = scan.walker.nextNode();
      } while (scan.node && performance.now() - started < 3);
      if (scan.node) { scan.timer = setTimeout(batch, 16); return; }
      containmentScan = null;
      if (!safeContainmentChanges(scan.dirty)) { setTurnContainment(false); return; }
      setTurnContainment(true, false, target);
    }
    scan.timer = setTimeout(batch, 0);
  }
  function setTurnContainment(enabled, remove = false, target = null) {
    if (!visibilityStyle) { finishContainment(false); return; }
    if (CHATGPT_CONTAINMENT === 'coarse' && enabled && !remove && !target) { findContainmentTarget(); return; }
    if (!enabled || remove) cancelContainmentScan();
    if (CHATGPT_CONTAINMENT === 'coarse' && !enabled && !containedNode) {
      visibilityStyle.disabled = true;
      if (remove) visibilityStyle.remove();
      finishContainment(false);
      return;
    }
    if (containmentFrame !== null) cancelAnimationFrame(containmentFrame);
    let anchor = null;
    for (const fraction of [.5, .25, .75]) {
      anchor = document.elementFromPoint(innerWidth / 2, innerHeight * fraction)?.closest('[data-testid^="conversation-turn-"]');
      if (anchor) break;
    }
    const top = anchor?.getBoundingClientRect().top;
    const scrollport = scrollportsFor(anchor)[0];
    if (CHATGPT_CONTAINMENT === 'coarse') {
      containedNode?.removeAttribute('data-sonora-containment');
      containedNode = enabled && !remove ? target : null;
      if (containedNode) {
        const token = ++containmentToken;
        containedNode.setAttribute('data-sonora-containment', token);
        visibilityStyle.textContent = `[data-sonora-containment="${token}"] { content-visibility: auto; contain-intrinsic-size: auto ${containedNode.scrollHeight}px; }`;
      }
    }
    if (remove) visibilityStyle.remove();
    else {
      visibilityStyle.disabled = !enabled;
      if (!visibilityStyle.isConnected) {
        if (CHATGPT_CONTAINMENT !== 'coarse') {
          const firstTurn = source.root?.querySelector('[data-testid^="conversation-turn-"]');
          const container = firstTurn?.parentElement;
          const average = container ? container.scrollHeight / Math.max(1, container.childElementCount) : 600;
          const style = firstTurn && getComputedStyle(firstTurn);
          const inset = style ? ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']
            .reduce((sum, property) => sum + parseFloat(style[property]), 0) : 0;
          const estimate = Math.round(Math.min(1200, Math.max(32, average - inset)));
          visibilityStyle.textContent = `[data-testid^="conversation-turn-"] { content-visibility: auto; contain-intrinsic-size: auto ${estimate}px; }`;
        }
        (document.head || document.documentElement).append(visibilityStyle);
      }
    }
    const restore = () => {
      containmentFrame = null;
      if (!anchor?.isConnected) return;
      const delta = anchor.getBoundingClientRect().top - top;
      if (scrollport && Math.abs(delta) > 1) scrollport.scrollTop += delta;
    };
    restore();
    containmentFrame = requestAnimationFrame(restore);
    finishContainment(enabled && !remove);
  }
  const visibilityListener = event => {
    if (event.skipped) {
      skippedTurns.add(event.target);
      if (event.target.contains(currentEntry()?.node)) {
        wordTracker.suspend();
        markCodePart(null, null, 'sonora-current-code');
      }
    } else skippedTurns.delete(event.target);
  };
  if (visibilityStyle) document.addEventListener('contentvisibilityautostatechange', visibilityListener, true);
  let pageText = '';
  let blockEntries = [];
  const root = document.createElement('div');
  root.id = 'sonora-overlay-root';
  const shadow = root.attachShadow({ mode: 'closed' });
  const panelMarkup = `
    <style>
      :host { all: initial; position: fixed; inset: 0 auto auto 0; width: 0; height: 0; z-index: 2147483647; color-scheme: light dark; pointer-events: none; }
      * { box-sizing: border-box; }
      [hidden] { display: none !important; }
      .surface { --paper: #fffaf1; --ink: #241e16; --muted: #655a49; --line: #ded2c1; --soft: #f1e8da; --accent: #e8b977; --accent-ink: #291a0c; --error: #8b2f26; position: fixed; inset: 14px 14px auto auto; color: var(--ink); background: var(--paper); border: 1px solid var(--line); box-shadow: 0 4px 24px #24150525; pointer-events: auto; font: 13px/1.35 system-ui, sans-serif; }
      @media (prefers-color-scheme: dark) {
        .surface { --paper: #211e19; --ink: #fff4e4; --muted: #d4c3aa; --line: #554737; --soft: #342c23; --accent: #efbf7c; --accent-ink: #291a0c; --error: #ffae9f; box-shadow: 0 5px 26px #0007; }
      }
      :host([data-dock="top-left"]) .surface { right: auto; left: 14px; }
      :host([data-dock="bottom-left"]) .surface, :host([data-dock="bottom-right"]) .surface { top: auto; bottom: 14px; }
      :host([data-dock="bottom-left"]) .surface { right: auto; left: 14px; }
      .panel { width: min(320px, calc(100vw - 28px)); border-radius: 14px; padding: 7px 9px 9px; max-height: calc(100dvh - 28px); overflow: auto; }
      .top, .transport, .mini, .presets { display: flex; align-items: center; gap: 4px; }
      .top { padding-left: 5px; }
      h2 { flex: 1; min-width: 0; margin: 0 4px 0 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 650 14px/1.35 system-ui, sans-serif; }
      .transport { margin-top: 2px; }
      button, select, input { font: inherit; accent-color: #ae712e; }
      button { min-height: 40px; min-width: 40px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 0 8px; border: 0; border-radius: 8px; background: transparent; color: inherit; cursor: pointer; }
      button:hover, button[aria-expanded="true"], button[aria-pressed="true"] { background: var(--soft); }
      button:disabled { opacity: .45; cursor: default; }
      button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid #ae712e; outline-offset: 2px; }
      .icon { padding: 0; }
      .icon svg, .play-icon svg { width: 17px; height: 17px; display: block; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
      .play { flex: 1; min-width: 0; font-weight: 650; color: var(--accent-ink); background: var(--accent); white-space: nowrap; }
      .play:hover { background: color-mix(in srgb, var(--accent), var(--accent-ink) 9%); }
      .play-label { overflow: hidden; text-overflow: ellipsis; }
      .speed-toggle, .mini-speed { font-weight: 670; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .status { min-height: 18px; margin: 5px 5px 0; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
      .status[data-mode="error"] { color: var(--error); }
      .time { font-variant-numeric: tabular-nums; white-space: nowrap; padding-left: 6px; }
      .track { display: block; width: calc(100% - 10px); height: 3px; margin: 5px 5px 0; appearance: none; accent-color: #a86c2c; border: 0; border-radius: 2px; background: var(--soft); }
      .track::-webkit-progress-bar { background: var(--soft); border-radius: 2px; }
      .track::-webkit-progress-value { background: #a86c2c; border-radius: 2px; }
      .drawer { border-top: 1px solid var(--line); padding: 8px 4px 0; margin-top: 8px; }
      .drawer label { display: flex; min-height: 36px; gap: 8px; align-items: center; justify-content: space-between; }
      .drawer label:has(input[type="checkbox"]) { justify-content: flex-start; }
      .drawer select { max-width: 60%; min-height: 32px; border: 1px solid var(--line); color: var(--ink); background: var(--paper); border-radius: 6px; padding: 0 5px; }
      .drawer input[type="range"] { width: 65%; }
      .presets { justify-content: space-between; }
      .meta, .diagnostic, .hint, .permission-copy { color: var(--muted); font-size: 12px; margin: 5px 0; }
      .diagnostic { overflow-wrap: anywhere; }
      .menu-actions { display: flex; flex-wrap: wrap; gap: 4px; }
      .menu-actions button, .aux button { text-decoration: underline; text-underline-offset: 3px; }
      .aux { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; padding: 0 4px; }
      .mini { border-radius: 999px; padding: 3px; gap: 2px; }
      .mini button { border-radius: 999px; }
      .mini-play { background: var(--accent); color: var(--accent-ink); }
      .word-mark { position: fixed; pointer-events: none; border-radius: 2px; background: #efc987a6; }
      @media (prefers-color-scheme: dark) { .word-mark { background: #85541fbf; } }
      @media (pointer: coarse) { button { min-width: 44px; min-height: 44px; } }
    </style>
    <aside class="surface panel" role="region" aria-label="Sonora page reader">
      <header class="top"><h2></h2>
        <button type="button" class="icon settings-toggle" aria-label="Settings" aria-expanded="false" aria-controls="sonora-settings"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2.5" fill="var(--paper)"/><circle cx="15" cy="17" r="2.5" fill="var(--paper)"/></svg></button>
        <button type="button" class="icon minimize" aria-label="Minimize Sonora"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12"/></svg></button>
        <button type="button" class="icon close" aria-label="Close Sonora"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
      </header>
      <div class="transport">
        <button type="button" class="icon previous" aria-label="Previous passage" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5v14m13-13-9 6 9 6z"/></svg></button>
        <button class="play" type="button"><span class="play-icon" aria-hidden="true">▶</span><span class="play-label">Play from top</span></button>
        <button type="button" class="icon next" aria-label="Next passage" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 5v14M6 6l9 6-9 6z"/></svg></button>
        <button type="button" class="speed-toggle" aria-label="Playback speed" aria-expanded="false" aria-controls="sonora-speeds">1×</button>
      </div>
      <div class="status"><span role="status" aria-live="polite" aria-atomic="true">Starting local voice…</span><time class="time" hidden></time></div>
      <progress class="track" aria-label="Current passage progress" max="1" value="0" hidden></progress>
      <div class="aux"><button type="button" class="startup-details" hidden>Startup details</button><button type="button" class="skip" hidden>Skip failed passage</button><button type="button" class="pdf-reader" hidden>Open PDF in reader</button><button type="button" class="permission" hidden>Allow access</button><button type="button" class="dismiss" hidden>Dismiss</button></div>
      <section class="drawer speed-options" id="sonora-speeds" aria-label="Playback speed" hidden>
        <div class="presets">${[1, 1.5, 2, 2.5, 3].map(rate => `<button type="button" data-speed="${rate}">${rate}×</button>`).join('')}</div>
        <label for="sonora-speed"><output class="speed-value">1×</output><input id="sonora-speed" class="speed" aria-label="Fine playback speed" type="range" min="1" max="3" step="0.1" value="1"></label>
      </section>
      <section class="drawer settings" id="sonora-settings" aria-label="Sonora settings" hidden>
        <label>Voice<select class="voice"><option value="af_heart">Heart</option><option value="af_bella">Bella</option></select></label>
        <label><input type="checkbox" class="click-mode" checked>Click text to read</label>
        <label><input type="checkbox" class="follow">Follow text</label>
        <label><input type="checkbox" class="word-marks" checked>Highlight spoken words</label>
        <label><input type="checkbox" class="passage-marks" checked>Outline current passage</label>
        <label>Dock<select class="dock"><option value="top-right">Top right</option><option value="top-left">Top left</option><option value="bottom-right">Bottom right</option><option value="bottom-left">Bottom left</option></select></label>
        <label class="seek-control" hidden>Seek<input class="seek" aria-label="Seek in current passage" type="range" min="0" max="1" step="0.01" value="0"></label>
        <div class="menu-actions"><button class="stop" type="button">Stop</button><button class="read-selection" type="button">Read selection</button><button class="frame-switch" type="button" hidden>Read embedded document</button></div>
        <p class="hint">Alt+Shift+R reads the focused passage.</p>
        <p class="meta"></p><p class="diagnostic" hidden></p>
      </section>
    </aside>
    <div class="surface mini" role="region" aria-label="Sonora mini player" hidden>
      <button type="button" class="mini-play" aria-label="Play from top">▶</button>
      <button type="button" class="mini-speed" aria-label="Playback speed">1×</button>
      <button type="button" class="icon expand" aria-label="Expand Sonora"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10V5h5m4 0h5v5m0 4v5h-5m-4 0H5v-5"/></svg></button>
    </div>
    <audio preload="auto"></audio>`;
  let trustedPanelMarkup = panelMarkup;
  try {
    const policyName = `sonora-extension-${Math.random().toString(36).slice(2)}`;
    const policy = globalThis.trustedTypes?.createPolicy?.(policyName, { createHTML: value => value });
    if (policy) trustedPanelMarkup = policy.createHTML(panelMarkup);
  } catch {}
  shadow.innerHTML = trustedPanelMarkup;

  const attachRoot = () => {
    const host = document.documentElement || document.body;
    if (!host) return false;
    host.append(root);
    return true;
  };
  if (!attachRoot()) document.addEventListener('DOMContentLoaded', attachRoot, { once: true });
  const control = name => shadow.querySelector('.' + name);
  const els = {
    panel: control('panel'), title: shadow.querySelector('h2'), meta: control('meta'), status: shadow.querySelector('.status span'),
    voice: control('voice'), speed: control('speed'), speedValue: control('speed-value'), play: control('play'), playIcon: control('play-icon'),
    playLabel: control('play-label'), stop: control('stop'), track: control('track'), time: control('time'), audio: shadow.querySelector('audio'),
    minimize: control('minimize'), close: control('close'), previous: control('previous'), next: control('next'), skip: control('skip'),
    mini: control('mini'), miniPlay: control('mini-play'), miniSpeed: control('mini-speed'), expand: control('expand'),
    settings: control('settings'), settingsToggle: control('settings-toggle'), speedToggle: control('speed-toggle'), speeds: control('speed-options'),
    click: control('click-mode'), follow: control('follow'), wordMarks: control('word-marks'), passageMarks: control('passage-marks'),
    dock: control('dock'), diagnostic: control('diagnostic'), allow: control('permission'), dismiss: control('dismiss')
  };
  let previousFocus = document.activeElement;
  let clickMode = true, showWordMarks = true, showPassageMarks = true, selectedText = '';
  const state = {
    index: -1,
    queue: [],
    queueIterator: null,
    queueOffset: 0,
    queueBlocks: null,
    queueWaiting: false,
    queueEnded: false,
    rendered: new Map(),
    renderErrors: new WeakMap(),
    renderRequests: new Map(),
    ready: false,
    playing: false,
    failure: null,
    words: [],
    activeVoice: null,
    resumeVoiceOffset: null,
    revision: 0,
    pendingStart: null,
    pendingRender: false,
    completed: false,
    audioRevision: 0,
    audioObjectUrl: null,
    audioContext: null,
    webAudioBuffer: null,
    webAudioSourceData: null,
    webAudioSource: null,
    webAudioStartedAt: 0,
    webAudioOffset: 0,
    webAudioTimer: null,
    webAudioRate: 1,
    webAudioRun: 0,
    voiceTimer: null,
    closed: false,
    status: 'Starting local voice…'
  };
  let savedPositions = [], resumeRecord = null, resumeEntry = null, mediaBound = false;
  const frameSwitch = shadow.querySelector('.frame-switch');
  function setFrameChoice(choice) {
    frameChoice = choice;
    els.allow.hidden = els.dismiss.hidden = !choice?.permission;
    frameSwitch.hidden = !choice?.embedded && !choice?.back;
    frameSwitch.textContent = choice?.back ? 'Read top page' : 'Read embedded document';
  }
  setFrameChoice(frameChoice);
  els.allow.addEventListener('click', () => frameSwitch.click());
  els.dismiss.addEventListener('click', () => {
    setFrameChoice({ embedded: true });
    frameNotice = '';
    message({ type: 'sonora-dismiss-frame-access' }).catch(() => {});
    setStatus(readyMessage(), 'ready');
  });
  frameSwitch.addEventListener('click', () => {
    frameSwitch.disabled = true;
    message({type: 'sonora-switch-document', document: frameChoice?.back ? 'top' : 'embedded'})
      .catch(error => setStatus(error.message, 'error')).finally(() => { frameSwitch.disabled = false; });
  });
  if (pdfSource) {
    const button = shadow.querySelector('.pdf-reader'); button.hidden = false;
    button.addEventListener('click', () => message({ type: 'sonora-open-pdf-reader' }).catch(error => setStatus(error.message, 'error')));
  }
  let refreshTimer = null, refreshIdle = null;
  const dirtyScopes = new Map();
  const scopeRefreshes = new Map();
  let scopeRefreshHandle = null;
  let fullRefreshPending = false;
  let sourceUrl = location.href;
  const navigationTimer = setInterval(() => {
    if (sourceUrl !== location.href) scheduleBlockRefresh();
  }, 1000);
  const knownBlocks = new Set();
  const wordTracker = window.SonoraWords.createTracker(document, shadow);
  const codeRange = window.SonoraWords.createRangeResolver(document);
  let wordFrame = null, geometryFrame = null;
  let activeHighlightEntry = null, activeHighlightTurn = null;
  const changedSettings = new Set();
  const pageClass = PAGE_CLASS;
  const currentClass = CURRENT_CLASS;
  let docsHover = null;
  let codeHoverPoint = null;
  let codeHoverFrame = null;
  let codeHoverTimer = null, codeScrollTimer = null, codeScrolling = false;
  let lastPositionChange = -Infinity, positionFrame = null;
  let followReading = false, autoScrollUntil = -Infinity;
  let clickRevision = 0;
  const priorityReaders = new Map();
  let playbackRate = 1;
  els.audio.preservesPitch = true;
  updateClickMode();
  applySpeed(els.speed.value);

  els.title.textContent = source.title || document.title || 'Untitled page';
  els.meta.textContent = `${blockEntries.length} clickable ${blockEntries.length === 1 ? 'block' : 'blocks'} · ${pageText.length.toLocaleString()} characters${source.truncated ? ' · first 240,000 shown' : ''}`;

  let panelWriteFrame = null;
  let pendingPanel = {}, panelDirty = false;
  function schedulePanelWrite() {
    if (!panelDirty || panelWriteFrame !== null || wordFrame !== null || state.closed) return;
    panelWriteFrame = requestAnimationFrame(flushPanelWrites);
  }
  function flushPanelWrites() {
    if (panelWriteFrame !== null) cancelAnimationFrame(panelWriteFrame);
    panelWriteFrame = null;
    if (state.closed || !panelDirty) return;
    panelDirty = false;
    const pending = pendingPanel;
    pendingPanel = {};
    if (pending.status) {
      const [message, mode] = pending.status;
      if (els.status.textContent !== message) els.status.textContent = message;
      els.status.parentElement.dataset.mode = mode;
    }
    if (pending.transport) {
      const [playing, label] = pending.transport;
      const icon = playing || label === 'Pause waiting' ? 'Ⅱ' : label === 'Cancel' ? '×' : '▶';
      if (els.playIcon.textContent !== icon) els.playIcon.textContent = icon;
      if (els.playLabel.textContent !== label) els.playLabel.textContent = label;
      els.miniPlay.textContent = icon;
      els.miniPlay.setAttribute('aria-label', label);
      els.previous.disabled = state.index < 1;
      els.next.disabled = !canAdvance();
      els.skip.hidden = !state.failure || !canAdvance();
      control('startup-details').hidden = !state.diagnostic || state.ready;
      els.diagnostic.hidden = !state.failure && !state.diagnostic;
      els.diagnostic.textContent = state.failure?.message || state.diagnostic || '';
    }
    if (pending.progress !== undefined) {
      els.track.value = pending.progress.position / (pending.progress.duration || 1);
      els.track.hidden = els.time.hidden = control('seek-control').hidden = !pending.progress.duration;
      if (shadow.activeElement !== control('seek')) control('seek').value = els.track.value;
      if (pending.progress.duration) els.time.textContent = `${clock(pending.progress.position)} / ${clock(pending.progress.duration)}`;
    }
  }
  function clock(seconds) {
    return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
  }
  function setPanelProgress(position, duration = 0) {
    pendingPanel.progress = { position, duration };
    panelDirty = true;
    schedulePanelWrite();
  }
  function setStatus(message, mode = '') {
    state.status = message;
    pendingPanel.status = [message, mode];
    panelDirty = true;
    schedulePanelWrite();
  }
  function readyMessage() {
    if (frameNotice) return frameNotice;
    if (resumeEntry && !state.queue.length) return 'Saved reading position';
    if (isGoogleDocsPage() && !blockEntries.length) return 'Refresh this Google Doc once to enable passage highlights.';
    return clickMode ? 'Ready to read · click page text' : 'Ready to read';
  }
  function saveSetting(key, value) {
    changedSettings.add(key);
    try {
      const result = chrome.storage?.local?.set({ [key]: value });
      result?.catch?.(() => {});
    } catch {}
  }
  function showSpeed(rate) {
    els.speed.value = String(rate);
    els.speedValue.textContent = els.speedToggle.textContent = els.miniSpeed.textContent = speed.formatSpeed(rate);
    els.speedToggle.setAttribute('aria-label', `Playback speed ${speed.formatSpeed(rate)}`);
    for (const button of els.speeds.querySelectorAll('[data-speed]')) button.setAttribute('aria-pressed', String(Number(button.dataset.speed) === rate));
  }
  function applySpeed(value, persist = false) {
    playbackRate = speed.normalizeSpeed(value);
    showSpeed(playbackRate);
    els.audio.playbackRate = playbackRate;
    if (persist) saveSetting('sonoraSpeed', playbackRate);
    return playbackRate;
  }
  function loadSettings() {
    try {
      const storage = chrome.storage?.local;
      if (!storage?.get) return;
      Promise.resolve(storage.get(['sonoraSpeed', 'sonoraVoice', 'sonoraPositions', 'sonoraClick', 'sonoraDock', 'sonoraWordMarks', 'sonoraPassageMarks', 'sonoraFollow'])).then(saved => {
        if (state.closed) return;
        if (!changedSettings.has('sonoraSpeed') && saved?.sonoraSpeed !== undefined) {
          const migrated = applySpeed(saved.sonoraSpeed);
          if (migrated !== Number(saved.sonoraSpeed)) saveSetting('sonoraSpeed', migrated);
        }
        if (!changedSettings.has('sonoraVoice') && saved?.sonoraVoice && [...els.voice.options].some(option => option.value === saved.sonoraVoice)) els.voice.value = saved.sonoraVoice;
        for (const [key, element] of [['sonoraClick', els.click], ['sonoraWordMarks', els.wordMarks], ['sonoraPassageMarks', els.passageMarks], ['sonoraFollow', els.follow]]) {
          if (changedSettings.has(key) || typeof saved[key] !== 'boolean') continue;
          element.checked = saved[key];
        }
        clickMode = els.click.checked;
        showWordMarks = els.wordMarks.checked;
        showPassageMarks = els.passageMarks.checked;
        followReading = els.follow.checked;
        updateClickMode();
        if (!changedSettings.has('sonoraDock') && [...els.dock.options].some(option => option.value === saved.sonoraDock)) root.dataset.dock = els.dock.value = saved.sonoraDock;
        savedPositions = (Array.isArray(saved?.sonoraPositions) ? saved.sonoraPositions : []).filter(validPosition).slice(0, 20);
        if (!state.queue.length) {
          resumeRecord = savedPositions.find(record => record.document === window.SonoraPassages.pageIdentity(location.href)) || null;
          if (resumeRecord) for (const entry of entriesByKey.values()) offerResume(entry);
        }
      }).catch(() => {});
    } catch {}
  }
  function validPosition(record) {
    return record && typeof record.document === 'string' && record.document.length <= 4096
      && typeof record.prefix === 'string' && record.prefix.length <= 160 && typeof record.text === 'string' && record.text.length > 0 && record.text.length <= window.BookText.PROSE_LIMIT
      && Number.isInteger(record.offset) && record.offset >= 0 && Number.isInteger(record.blockIndex) && record.blockIndex >= 0;
  }
  function savePosition() {
    const item = state.queue[state.index], entry = currentEntry();
    if (!item || !entry || state.completed) return;
    const record = { document: window.SonoraPassages.pageIdentity(location.href), prefix: entry.text.slice(0, 160), text: item.text,
      offset: item.blockOffset, blockIndex: entry.index, scope: entry.scope, updatedAt: Date.now() };
    if (!validPosition(record)) return;
    savedPositions = [record, ...savedPositions.filter(previous => previous.document !== record.document)].slice(0, 20);
    if (documentPort) message({ type: 'sonora-save-position', record }).catch(() => {});
    else saveSetting('sonoraPositions', savedPositions);
  }
  function matchesResume(entry) {
    return resumeRecord && entry?.node?.isConnected && resumeRecord.document === window.SonoraPassages.pageIdentity(location.href)
      && entry.text.startsWith(resumeRecord.prefix)
      && entry.text.slice(resumeRecord.offset, resumeRecord.offset + resumeRecord.text.length) === resumeRecord.text
      && (!/^(turn:|message:|block:)/.test(resumeRecord.scope || '') || resumeRecord.scope === entry.scope);
  }
  function offerResume(entry) {
    if (!isGoogleDocsPage() && !indexingDone && !/^(turn:|message:|block:)/.test(resumeRecord?.scope || '')) return;
    if (state.queue.length || !matchesResume(entry)) return;
    if (!resumeEntry || Math.abs(entry.index - resumeRecord.blockIndex) < Math.abs(resumeEntry.index - resumeRecord.blockIndex)) {
      resumeEntry = entry; updateTransport();
    }
  }
  function message(payload) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(payload, response => {
          const error = chrome.runtime.lastError;
          if (error) reject(Object.assign(new Error('Sonora restarted. Retry this passage.'), { code: 'bridge-restarted' }));
          else if (!response?.ok) reject(Object.assign(new Error(response?.error || 'Sonora could not complete the request.'), { status: response?.status }));
          else resolve(response.data);
        });
      } catch (error) {
        reject(error);
      }
    });
  }
  const markedNodes = new Set();
  const codeMarks = new Map();
  function clearCurrentBlock() {
    markedNodes.forEach(node => node.classList.remove(currentClass));
    markedNodes.clear();
    window.CSS?.highlights?.delete('sonora-current-code');
    codeMarks.get('sonora-current-code')?.forEach(node => node.remove()); codeMarks.delete('sonora-current-code');
  }
  function markCodePart(entry, part, name) {
    const previous = codeMarks.get(name) || [];
    previous.forEach(node => node.remove()); codeMarks.delete(name);
    const range = part && codeRange(entry, part.offset, part.text.length);
    if (!range) {
      if (part && codeRange.pending && name === 'sonora-hover-code') scheduleCodeHover(true);
      return;
    }
    const boxes = [];
    const clip = window.SonoraWords.clipFor(entry, document);
    for (const bounds of range.getClientRects()) {
      const rect = { left: Math.max(clip.left, bounds.left), top: Math.max(clip.top, bounds.top),
        right: Math.min(clip.right, bounds.right), bottom: Math.min(clip.bottom, bounds.bottom) };
      rect.width = rect.right - rect.left; rect.height = rect.bottom - rect.top;
      if (rect.height <= 0 || rect.width <= 0) continue;
      const box = document.createElement('div'); box.className = 'word-mark';
      Object.assign(box.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
        background: name === 'sonora-current-code' ? 'rgba(216,178,139,.32)' : 'rgba(216,178,139,.18)' });
      shadow.append(box); boxes.push(box);
    }
    codeMarks.set(name, boxes);
  }
  function codePartAt(entry, x, y) {
    const bounds = window.SonoraWords.clipFor(entry, document);
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
    const offset = codeRange.offsetAt(entry, x, y);
    if (offset === null) {
      if (codeRange.offsetPending) scheduleCodeHover(true);
      return null;
    }
    return codePartForOffset(entry, offset);
  }
  function codePartForOffset(entry, offset) {
    const line = Math.max(0, entry.text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1);
    let from = line;
    if (offset - line > 1200) {
      from = Math.max(line, offset - 600);
      const boundary = entry.text.slice(from, offset).search(/\s+\S*$/u);
      if (boundary >= 0) from += boundary + 1;
      if (/[\udc00-\udfff]/.test(entry.text[from])) from--;
    }
    const parts = window.SonoraPassages.codePassages(entry.text.slice(from, from + 2400), chunksFor);
    const part = parts.findLast(part => part.offset <= offset - from) || parts[0];
    return part ? { text: part.text, offset: from + part.offset } : null;
  }

  function updateCodeHover() {
    if (!codeEntryCount) return;
    const current = currentEntry(), item = state.queue[state.index];
    if (codeScrolling) {
      markCodePart(null, null, 'sonora-current-code');
      markCodePart(null, null, 'sonora-hover-code');
      return;
    }
    if (current?.kind === 'code' && !skippedTurns.has(current.node.closest('[data-testid^="conversation-turn-"]')) && item && !codeMarks.has('sonora-current-code')) markCodePart(current, { text: item.text, offset: item.blockOffset }, 'sonora-current-code');
    const point = codeHoverPoint;
    const block = point && (point.block === undefined ? document.elementFromPoint(point.x, point.y)?.closest('pre') : point.block);
    const entry = block && entriesByNode.get(block);
    markCodePart(entry, entry && codePartAt(entry, point.x, point.y), 'sonora-hover-code');
  }
  function scheduleCodeHover(immediate = false) {
    if (!clickMode || els.panel.hidden || !codeEntryCount) return;
    const schedule = () => {
      codeHoverTimer = null;
      if (codeHoverFrame !== null || state.closed || !clickMode || els.panel.hidden) return;
      codeHoverFrame = requestAnimationFrame(() => { codeHoverFrame = null; updateCodeHover(); });
    };
    if (immediate) schedule();
    else {
      if (codeHoverTimer !== null) clearTimeout(codeHoverTimer);
      codeHoverTimer = setTimeout(schedule, 80);
    }
  }
  function currentEntry() {
    const item = state.queue[state.index];
    return item && !item.detached && (item.blockKey ? entriesByKey.get(item.blockKey) : blockEntries[item.blockIndex]);
  }
  function invalidateGeometry(records) {
    if (!activeHighlightEntry || state.index < 0 || state.completed) return;
    const affected = records.some(record => {
      const target = record.target?.nodeType === Node.TEXT_NODE ? record.target.parentElement : record.target;
      return target && containsNode(source.root, target) && (target.contains(activeHighlightEntry.node) || activeHighlightTurn?.contains(target));
    });
    if (!affected) return;
    wordTracker.invalidate();
    if (codeScrolling || geometryFrame !== null) return;
    geometryFrame = requestAnimationFrame(() => {
      geometryFrame = null;
      if (state.closed || codeScrolling) return;
      paintCurrentWord();
      const item = state.queue[state.index];
      if (showPassageMarks && activeHighlightEntry?.kind === 'code' && item) markCodePart(activeHighlightEntry, {text: item.text, offset: item.blockOffset}, 'sonora-current-code');
    });
  }
  function paintCurrentWord() {
    syncAudioTracks();
    if (!showWordMarks || !activeHighlightEntry?.node?.isConnected || codeScrolling || skippedTurns.has(activeHighlightTurn)) return;
    const position = state.webAudioBuffer ? webAudioPosition() : els.audio.currentTime;
    wordTracker.update(activeHighlightEntry, position, isGoogleDocsPage() ? googleDocsSurface(source.root) : null);
  }
  function stopWordFrames() {
    if (wordFrame !== null) cancelAnimationFrame(wordFrame);
    wordFrame = null;
    if (panelDirty) schedulePanelWrite();
  }
  function startWordFrames() {
    if (wordFrame !== null || state.closed || codeScrolling || !state.playing) return;
    if (panelWriteFrame !== null) cancelAnimationFrame(panelWriteFrame);
    panelWriteFrame = null;
    const tick = () => {
      const frame = wordFrame;
      if (state.playing && !state.closed && !codeScrolling) {
        flushPanelWrites();
        paintCurrentWord();
      }
      if (wordFrame !== frame) return;
      if (state.playing && !state.closed && !codeScrolling) wordFrame = requestAnimationFrame(tick);
      else stopWordFrames();
    };
    wordFrame = requestAnimationFrame(tick);
  }
  function resetWords() { stopWordFrames(); wordTracker.reset(); }
  function revealPassage(entry, item) {
    if (!item || !entry?.node?.isConnected || !followReading) return;
    const turn = entry.node.closest('[data-testid^="conversation-turn-"]');
    autoScrollUntil = performance.now() + 300;
    if (skippedTurns.has(turn)) entry.node.scrollIntoView({ block: 'center', behavior: 'instant' });
    const range = codeRange(entry, item.blockOffset, 1);
    if (!range) return;
    let rect = range.getClientRects()[0];
    if (!rect) return;
    for (const port of scrollportsFor(range.startContainer)) {
      const viewport = port === document.scrollingElement;
      const bounds = viewport ? { top: 0, bottom: innerHeight } : port.getBoundingClientRect();
      const top = Math.max(60, bounds.top + (viewport ? 0 : port.clientTop));
      const bottom = Math.min(innerHeight - 80, viewport ? bounds.bottom : bounds.top + port.clientTop + port.clientHeight);
      if (rect && (rect.top < top || rect.bottom > bottom)) {
        port.scrollTop += rect.top - top - (bottom - top) / 3;
        rect = range.getClientRects()[0];
      }
    }
  }
  function markCurrentBlock(blockIndex, blockKey) {
    clearCurrentBlock();
    const entry = blockKey ? entriesByKey.get(blockKey) : blockEntries[blockIndex];
    activeHighlightEntry = entry;
    activeHighlightTurn = entry?.node?.closest('[data-testid^="conversation-turn-"]');
    if (entry?.node?.isConnected && showPassageMarks && !(isChatGPTPage() && entry.kind === 'code')) (entry.nodes || [entry.node]).forEach(node => { node.classList.add(currentClass); markedNodes.add(node); });
    const item = state.queue[state.index];
    if (showPassageMarks && entry?.kind === 'code' && item && !codeScrolling && !skippedTurns.has(entry.node.closest('[data-testid^="conversation-turn-"]'))) markCodePart(entry, { text: item.text, offset: item.blockOffset }, 'sonora-current-code');
  }
  function updateTransport() {
    const label = state.failure ? 'Retry' : state.playing ? 'Pause' : state.queueWaiting ? 'Pause waiting'
      : state.pendingRender || state.pendingStart !== null ? 'Cancel'
      : state.completed && canAdvance() ? 'Continue from here'
      : state.index >= 0 && !state.completed ? 'Resume'
      : resumeEntry && !state.queue.length ? 'Resume saved passage' : 'Play from top';
    pendingPanel.transport = [state.playing, label];
    panelDirty = true;
    schedulePanelWrite();
    updateMediaSession();
  }
  function updateMediaSession() {
    const media = navigator.mediaSession;
    if (!media) return;
    try {
      const active = !state.closed && (!documentPort || ownsPlayback) && state.index >= 0 && !state.completed;
      if (active && !mediaBound) {
        const handlers = { play: () => { if (!state.playing) els.play.click(); }, pause: () => { state.pendingStart = null; pausePlayback(); setStatus('Paused', 'ready'); },
          stop, nexttrack: () => movePassage(1), previoustrack: () => movePassage(-1) };
        for (const [name, handler] of Object.entries(handlers)) try { media.setActionHandler(name, handler); } catch {}
        mediaBound = true;
      } else if (!active && mediaBound) {
        for (const name of ['play','pause','stop','nexttrack','previoustrack']) try { media.setActionHandler(name, null); } catch {}
        mediaBound = false;
      }
      media.playbackState = active ? (state.playing ? 'playing' : 'paused') : 'none';
      if (active && typeof MediaMetadata !== 'undefined' && media.metadata?.title !== source.title) media.metadata = new MediaMetadata({ title: source.title || 'Sonora reading', artist: 'Sonora' });
      if (!active) media.metadata = null;
    } catch {}
  }
  function releaseAudioObjectUrl() {
    if (!state.audioObjectUrl) return;
    URL.revokeObjectURL(state.audioObjectUrl);
    state.audioObjectUrl = null;
  }
  function primeAudioContext() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    try {
      if (!state.audioContext) {
        try { state.audioContext = new AudioContextClass({ sampleRate: 24000 }); }
        catch { state.audioContext = new AudioContextClass(); }
      }
      state.audioContext.resume().catch(() => {});
      return state.audioContext;
    } catch {
      return null;
    }
  }
  function clearWebAudioTimer() {
    if (!state.webAudioTimer) return;
    clearInterval(state.webAudioTimer);
    state.webAudioTimer = null;
  }
  function webAudioPosition() {
    if (!state.webAudioSource || !state.webAudioBuffer || !state.audioContext) return state.webAudioOffset;
    const rate = state.webAudioRate;
    return Math.min(state.webAudioBuffer.duration, state.webAudioOffset + Math.max(0, state.audioContext.currentTime - state.webAudioStartedAt) * rate);
  }
  function updateProgress(position = state.webAudioOffset) {
    if (codeScrolling) return;
    const duration = state.webAudioBuffer?.duration || 0;
    setPanelProgress(Math.min(position, duration) / state.webAudioRate, duration / state.webAudioRate);
  }
  const audioTracks = [];
  const preparedAudio = new WeakMap();
  let audioPreparation = null;
  function pauseWebAudio() {
    state.webAudioRun++;
    audioPreparation = null;
    state.webAudioOffset = webAudioPosition();
    state.webAudioSource = null;
    clearWebAudioTimer();
    for (const { node } of audioTracks.splice(0)) {
      node.onended = null;
      try { node.stop(); } catch {}
      node.disconnect();
    }
  }
  function resetWebAudio() {
    pauseWebAudio();
    state.webAudioBuffer = null;
    state.webAudioSourceData = null;
    state.webAudioOffset = 0;
  }
  function bytesFromDataSource(source) {
    const comma = source.indexOf(',');
    if (comma < 0 || !source.slice(0, comma).includes(';base64')) throw new Error('Sonora returned an invalid audio source.');
    const encoded = source.slice(comma + 1);
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(encoded);
    return Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
  }
  function prepareWebAudio(result, index, rate) {
    const context = state.audioContext;
    let audio = preparedAudio.get(result);
    if (!audio) {
      const decoded = context.decodeAudioData(bytesFromDataSource(result.src).buffer);
      audio = { decoded };
      preparedAudio.set(result, audio);
    }
    const item = state.queue[index];
    const endsPassage = !item.continues;
    if (audio.rate !== rate || audio.endsPassage !== endsPassage) {
      audio.rate = rate;
      audio.endsPassage = endsPassage;
      audio.prepared = audio.decoded.then(buffer => {
        const sampleRate = buffer.sampleRate;
        const { start, end } = window.SonoraTempo.speechRange(buffer.getChannelData(0), sampleRate);
        const first = Math.max(0, start - Math.ceil(sampleRate * 0.006));
        const last = end + Math.ceil(sampleRate * 0.14);
        const channels = Array.from({ length: buffer.numberOfChannels }, (_, channel) => {
          const samples = buffer.getChannelData(channel).subarray(first, last);
          if (rate === 1 || last <= buffer.length) return samples;
          const padded = new Float32Array(last - first);
          padded.set(samples);
          return padded;
        });
        const stretched = window.SonoraTempo.stretch(channels, sampleRate, rate);
        const outputEnd = endsPassage ? stretched[0].length : Math.min(stretched[0].length,
          window.SonoraTempo.speechRange(stretched[0], sampleRate).end + Math.ceil(sampleRate * 0.009));
        const playable = context.createBuffer(stretched.length, outputEnd, sampleRate);
        stretched.forEach((channel, index) => playable.copyToChannel(channel.subarray(0, outputEnd), index));
        return { buffer, playable, leading: first / sampleRate, rate };
      });
    }
    return audio.prepared;
  }
  function activateAudioTrack(track, transition = false) {
    state.webAudioSource = track.node;
    state.webAudioSourceData = track.result;
    state.webAudioBuffer = track.audio.buffer;
    state.webAudioStartedAt = track.start;
    state.webAudioOffset = track.offset;
    state.webAudioRate = track.audio.rate;
    if (!transition) return;
    state.index = track.index;
    compactQueue(state.index);
    const item = state.queue[state.index];
    trimRendered(state.index);
    showPlayingPassage(item, track.result);
    prefetchAhead();
  }
  function syncAudioTracks() {
    const time = state.audioContext?.currentTime;
    let advanced = false;
    while (audioTracks.length > 1 && time >= audioTracks[1].start) {
      const { node } = audioTracks.shift();
      node.onended = null;
      node.disconnect();
      advanced = true;
    }
    if (advanced) activateAudioTrack(audioTracks[0], true);
  }
  function scheduleAudioTrack(index, result, audio, when, revision, position = 0) {
    const context = state.audioContext;
    const node = context.createBufferSource();
    const offset = Math.max(audio.leading, Math.min(position, audio.leading + Math.max(0, audio.playable.duration - 0.001) * audio.rate));
    const startOffset = (offset - audio.leading) / audio.rate;
    const start = Math.max(when, context.currentTime + 0.008);
    const end = start + audio.playable.duration - startOffset;
    const track = { index, result, audio, node, offset, start, end };
    node.buffer = audio.playable;
    node.connect(context.destination);
    node.onended = () => {
      node.disconnect();
      if (audioTracks[0] !== track) return;
      audioTracks.shift();
      if (audioTracks.length) {
        activateAudioTrack(audioTracks[0], true);
        syncAudioTracks();
      } else {
        state.webAudioSource = null;
        state.webAudioOffset = 0;
        clearWebAudioTimer();
        advanceQueue(revision);
      }
    };
    try {
      node.start(start, startOffset);
      audioTracks.push(track);
    } catch (error) {
      node.onended = null;
      node.disconnect();
      throw error;
    }
    return track;
  }
  function nextReadableIndex(index) {
    do { index++; } while (index < state.queue.length && !canReadPassage(state.queue[index]));
    return index;
  }
  function scheduleAudioAhead() {
    const run = state.webAudioRun;
    const revision = state.revision;
    if (!audioTracks.length || audioPreparation) return;
    const preparation = audioPreparation = {};
    const isCurrent = () => audioPreparation === preparation && revision === state.revision && run === state.webAudioRun && audioTracks.length > 0;
    (async () => {
      while (isCurrent()) {
        const tail = audioTracks.at(-1);
        let index = nextReadableIndex(tail.index);
        const request = state.rendered.get(index);
        if (!request) break;
        const item = state.queue[index];
        if (requiresRefresh(item)) break;
        let result;
        try { result = await request; }
        catch {
          break;
        }
        if (!isCurrent()) break;
        index = state.queue.indexOf(item, tail.index + 1);
        if (index < 0 || !result.src?.startsWith('data:')) break;
        const audio = await prepareWebAudio(result, index, tail.audio.rate);
        if (!isCurrent()) break;
        index = state.queue.indexOf(item, tail.index + 1);
        if (index < 0 || audioTracks.at(-1) !== tail || requiresRefresh(item)) break;
        scheduleAudioTrack(index, result, audio, tail.end, revision);
      }
    })().catch(() => {}).finally(() => {
      if (audioPreparation === preparation) audioPreparation = null;
    });
  }
  async function playWebAudio(result, revision, offset = 0) {
    pauseWebAudio();
    const run = state.webAudioRun;
    const context = primeAudioContext();
    if (!context) throw new Error('This browser cannot play Sonora audio.');
    const rate = playbackRate;
    const isCurrent = () => revision === state.revision && run === state.webAudioRun;
    const audio = await Promise.all([context.resume(), prepareWebAudio(result, state.index, rate)])
      .then(([, prepared]) => prepared, error => { if (isCurrent()) throw error; });
    if (!isCurrent()) return false;
    let next;
    const highSpeed = rate >= 2.5;
    if (state.pendingRender && state.index === 0 && !state.queueOffset && audio.playable.duration < (highSpeed ? 3.5 : 2.5)) {
      prefetchAhead();
      const index = nextReadableIndex(state.index);
      const request = state.rendered.get(index);
      const item = state.queue[index];
      const stillQueued = () => state.queue[index] === item && state.rendered.get(index) === request;
      if (request) {
        let timer;
        try {
          next = await Promise.race([
            request.then(async result => {
              if (isCurrent() && stillQueued() && result.src?.startsWith('data:')) {
                const audio = await prepareWebAudio(result, index, rate);
                if (stillQueued()) return { index, item, request, result, audio };
              }
            }),
            new Promise(resolve => { timer = setTimeout(resolve, highSpeed ? 3500 : 1500); })
          ]);
        } catch {} finally { clearTimeout(timer); }
      }
    }
    if (!isCurrent()) return false;
    if (rate !== playbackRate) return playWebAudio(result, revision, offset);
    const track = scheduleAudioTrack(state.index, result, audio, 0, revision, offset);
    activateAudioTrack(track);
    if (next && state.queue[next.index] === next.item && state.rendered.get(next.index) === next.request && !requiresRefresh(next.item)) {
      scheduleAudioTrack(next.index, next.result, next.audio, track.end, revision);
    }
    state.webAudioTimer = setInterval(() => {
      syncAudioTracks();
      updateProgress(webAudioPosition());
    }, 250);
    return true;
  }
  function pausePlayback() {
    syncAudioTracks();
    savePosition();
    state.queueWaiting = false;
    stopWordFrames();
    pauseWebAudio();
    els.audio.pause();
    for (const index of state.renderRequests.keys()) { cancelRender(index); state.rendered.delete(index); }
    if (state.pendingRender) {
      state.revision++;
      state.pendingRender = false;
      cancelRendered();
    }
    state.playing = false;
    if (state.index >= 0 && !state.completed) paintCurrentWord();
    updateTransport();
  }
  function pageAudioSource(source) {
    if (typeof source !== 'string' || !source.startsWith('data:')) return source;
    const comma = source.indexOf(',');
    if (comma < 0 || !source.slice(0, comma).includes(';base64')) return source;
    const metadata = source.slice(5, comma).split(';');
    const mime = metadata[0] || 'audio/wav';
    const bytes = bytesFromDataSource(source);
    const objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    state.audioObjectUrl = objectUrl;
    return objectUrl;
  }
  function queuePart(text, cursor, code, opening, partial = false) {
    const max = window.BookText.PROSE_LIMIT;
    let limit = max;
    for (;;) {
      let part = window.SonoraPassages.nextPart(text, cursor, code, chunksFor, opening, limit);
      if (!speech || !part) return part;
      part = speech.completePart(text, part, partial);
      if (part.text.length <= max && /^[\x00-\x7f]*$/.test(part.text) && !/https?:\/\//i.test(part.text)) return part;
      const prepared = speech.prepare(part.text);
      if (prepared.text.length <= max) return part;
      const overflow = prepared.segments.find(segment => segment.spokenEnd > max);
      const sourceLimit = overflow.start + (overflow.replacement ? 0 : max - overflow.spokenStart);
      limit = Math.min(limit - 1, sourceLimit);
    }
  }
  function queueFrom(blockIndex = 0, limit = MAX_PAGE_CHARS, blockOffset = 0, shortOpening = false) {
    ensureOrderedEntries();
    const queue = [];
    let remaining = limit;
    for (let at = blockIndex; at < blockEntries.length && remaining > 0; at++) {
      const entry = blockEntries[at];
      const blockText = entry.text.slice(0, remaining);
      let cursor = at === blockIndex ? blockOffset : 0;
      while (cursor < blockText.length) {
        const part = queuePart(blockText, cursor, false, shortOpening && !queue.length);
        if (!part) break;
        queue.push({ text: part.text, blockIndex: entry.index, blockKey: entry.key, blockOffset: part.offset, continues: continuesProse(blockText, part) });
        cursor = part.offset + part.text.length;
      }
      remaining -= blockText.length;
    }
    return queue;
  }
  function* lazyQueue(entry, offset = 0) {
    const selected = { ...entry };
    const following = [...entriesByKey.values()].filter(other => other.node !== entry.node
      && (compareNodes(entry.node, other.node) & Node.DOCUMENT_POSITION_FOLLOWING));
    following.sort((a, b) => compareNodes(a.node, b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
    const snapshot = state.queueBlocks = [selected, ...following.map(block => ({ ...block }))];
    yield* queuedPassages(snapshot, offset);
  }
  function* queuedPassages(snapshot, offset = 0, start = 0, opening = true) {
    for (let at = start; at < snapshot.length || !indexingDone || scopeRefreshes.size || dirtyScopes.size; at++) {
      if (at >= snapshot.length) { yield null; at--; continue; }
      const block = snapshot[at];
      if (at && !indexingDone && (!discoveryFrontier
        || (compareNodes(block.node, discoveryFrontier) & Node.DOCUMENT_POSITION_PRECEDING))) { yield null; at--; continue; }
      let cursor = at === start ? offset : 0, unfinishedUrl = false;
      while (cursor < block.text.length || block.partial) {
        if (cursor >= block.text.length || !opening && block.partial && block.text.length - cursor <= window.BookText.PROSE_LIMIT) { yield null; continue; }
        if (unfinishedUrl) {
          const boundary = block.text.slice(cursor).search(/[\s<>]/u);
          if (boundary < 0) { cursor = block.text.length; if (!block.partial) break; yield null; continue; }
          cursor += boundary; unfinishedUrl = false;
        }
        while (/\s/u.test(block.text[cursor] || '') && cursor < block.text.length) cursor++;
        if (cursor >= block.text.length) break;
        const part = queuePart(block.text, cursor, block.kind === 'code', opening, block.partial);
        if (!part) break;
        if (isGrowingAnswer() && !opening && at === snapshot.length - 1 &&
            part.offset + part.text.length === block.text.length && !sentenceEnd.test(part.text)) {
          yield null;
          continue;
        }
        opening = false;
        yield { text: part.text, blockKey: block.key, blockIndex: block.index, blockOffset: part.offset,
          continues: block.kind !== 'code' && continuesProse(block.text, part) };
        cursor = part.offset + part.text.length;
        unfinishedUrl = Boolean(part.urlContinues);
      }
    }
  }
  let generatingCheck = null;
  const sentenceEnd = /[.!?…]["'”’)\]]*$/u;
  function continuesProse(text, part) {
    return part.offset + part.text.length < text.length && !sentenceEnd.test(part.text);
  }
  function isGrowingAnswer() {
    if (!isChatGPTPage()) return false;
    if (generatingCheck === null) {
      generatingCheck = Boolean(document.querySelector('button[data-testid="stop-button"],button[aria-label="Stop generating"]'));
      queueMicrotask(() => { generatingCheck = null; });
    }
    return generatingCheck;
  }
  const PREFETCH_AHEAD = 8;
  const hasReadableWords = text => /[\p{L}\p{N}]/u.test(text);
  const MAX_IN_FLIGHT = 4;
  const canReadPassage = item => hasReadableWords(item.text);
  function canAdvance() { return nextReadableIndex(state.index) < state.queue.length; }
  const MAX_QUEUE_RETRIES = 5;
  function prefetchAhead() {
    fillQueue();
    let words = 0;
    const rate = playbackRate;
    const budget = (rate >= 2.5 ? 210 : 150) * rate;
    const limit = rate >= 2.5 ? 5 : MAX_IN_FLIGHT;
    for (let at = state.index + 1; at <= state.index + PREFETCH_AHEAD && at < state.queue.length && words < budget; at++) {
      const text = state.queue[at].text;
      if (!canReadPassage(state.queue[at])) continue;
      words += text.split(/\s+/u).length;
      if (!state.rendered.has(at) && !state.renderErrors.has(state.queue[at])) {
        if (state.renderRequests.size >= limit) break;
        render(at).catch(() => {});
      }
    }
    scheduleAudioAhead();
  }
  function fillQueue() {
    if (!state.queueIterator) return;
    while (state.queue.length < state.index + PREFETCH_AHEAD + 1) {
      const next = state.queueIterator.next();
      if (next.done) { state.queueIterator = null; break; }
      if (!next.value) break;
      state.queue.push(next.value);
    }
  }
  function passageLabel(index = state.index) {
    const number = state.queueOffset + index + 1;
    return state.queueIterator ? String(number) : `${number} of ${state.queueOffset + state.queue.length}`;
  }
  function render(index) {
    const item = state.queue[index];
    if (!item) return Promise.reject(new Error('No readable passage is selected.'));
    if (state.rendered.has(index)) return state.rendered.get(index);
    const requestId = `${state.revision}:${index}:${Math.random().toString(36).slice(2)}`;
    const prepared = speech?.prepare(item.text);
    const voice = els.voice.value;
    const priority = Math.max(0, Math.min(8, index - state.index));
    const requested = () => [...state.renderRequests.values()].includes(requestId);
    const send = async () => {
      for (let attempt = 0; ; attempt++) {
        try { return await message({ type: 'sonora-render', requestId, text: prepared?.text || item.text, voice, priority }); }
        catch (error) {
          if (error.status !== 429 || attempt >= MAX_QUEUE_RETRIES || !requested()) throw error;
          if (state.renderRequests.get(state.index) === requestId && state.pendingRender) {
            setStatus(`Voice busy · retrying (${attempt + 1}/${MAX_QUEUE_RETRIES})`, 'busy');
          }
          await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
          if (!requested()) throw error;
        }
      }
    };
    const promise = send()
      .then(result => ({ ...result, voice, words: prepared ? speech.mapWords(prepared, result.words) : result.words }));
    state.rendered.set(index, promise);
    state.renderRequests.set(index, requestId);
    promise.then(() => true, error => {
      for (const [at, value] of state.rendered) if (value === promise) state.rendered.delete(at);
      const current = requested();
      if (current) state.renderErrors.set(item, error);
      return current;
    }).then(refill => {
      for (const [at, id] of state.renderRequests) if (id === requestId) state.renderRequests.delete(at);
      if (refill && !state.closed && (state.playing || state.pendingRender)) prefetchAhead();
    });
    return promise;
  }
  async function claimPlayback(revision = state.revision) {
    if (!documentPort || ownsPlayback) return revision === state.revision;
    const result = await message({ type: 'sonora-claim-playback' });
    if (revision !== state.revision || result?.owned === false) return false;
    ownsPlayback = true;
    return true;
  }
  const renderReadyListener = (payload, sender, respond) => {
    if (payload?.type === 'sonora-playback-active' && !payload.studio) {
      respond?.({ active: !state.closed && state.playing });
      return false;
    }
    if (payload?.type === 'sonora-dispose-reader' && !state.closed) {
      els.close.click();
      respond?.({ok: true});
      return false;
    }
    if (payload?.type === 'sonora-pause-playback' && !payload.studio && !state.closed) {
      ownsPlayback = false;
      state.revision++;
      state.pendingStart = null;
      pausePlayback();
      setStatus(payload.nextStudio ? 'Paused · studio is reading' : 'Paused · another tab is reading', 'ready');
      respond?.({ ok: true });
      return false;
    }
    if (state.closed || payload?.type !== 'sonora-render-ready') return;
    if (state.renderRequests.get(state.index) !== payload.requestId) return;
    prefetchAhead();
    if (!state.audioContext) primeAudioContext();
  };
  chrome.runtime.onMessage?.addListener(renderReadyListener);
  function cancelRender(index) {
    const requestId = state.renderRequests.get(index);
    if (!requestId) return;
    state.renderRequests.delete(index);
    message({ type: 'sonora-cancel-render', requestId }).catch(() => {});
  }
  function cancelRendered() {
    for (const index of state.renderRequests.keys()) cancelRender(index);
    state.rendered.clear();
  }
  function trimRendered(index) {
    for (const key of state.rendered.keys()) {
      if (key < index || key > index + PREFETCH_AHEAD) { cancelRender(key); state.rendered.delete(key); }
    }
  }
  async function play(index = state.index < 0 ? 0 : state.index) {
    fillQueue();
    const item = state.queue[index];
    if (!item || !state.ready) return;
    const revision = ++state.revision;
    state.index = index;
    state.failure = null;
    state.resumeVoiceOffset = null;
    state.queueWaiting = state.queueEnded = false;
    state.completed = false;
    state.playing = false;
    if (!canReadPassage(item)) {
      state.pendingRender = false;
      advanceQueue(revision);
      return;
    }
    state.pendingRender = true;
    resetWords();
    els.audio.pause();
    resetWebAudio();
    releaseAudioObjectUrl();
    els.audio.removeAttribute('src');
    els.audio.load();
    trimRendered(index);
    updateTransport();
    if (!codeScrolling) setPanelProgress(0);
    setStatus(`Preparing passage ${passageLabel(index)}…`, 'busy');
    try {
      const failure = state.renderErrors.get(item);
      if (failure) throw failure;
      if (documentPort && !ownsPlayback && !await claimPlayback(revision)) return;
      const request = render(index);
      if (playbackRate >= 2.5) prefetchAhead();
      const result = await request;
      if (revision !== state.revision) return;
      if (!result || typeof result.src !== 'string' || !result.src) {
        throw new Error('Sonora returned no playable audio.');
      }
      els.audio.pause();
      releaseAudioObjectUrl();
      resetWebAudio();
      const canUseWebAudio = typeof result.src === 'string' && result.src.startsWith('data:') && (window.AudioContext || window.webkitAudioContext);
      if (canUseWebAudio) {
        try {
          if (!await playWebAudio(result, revision)) return;
        } catch (webAudioError) {
          if (revision !== state.revision) return;
          resetWebAudio();
          state.audioRevision = revision;
          els.audio.src = pageAudioSource(result.src);
          els.audio.currentTime = 0;
          els.audio.playbackRate = playbackRate;
          await els.audio.play().catch(error => { throw error || webAudioError; });
        }
      } else {
        state.audioRevision = revision;
        els.audio.src = pageAudioSource(result.src);
        els.audio.currentTime = 0;
        els.audio.playbackRate = playbackRate;
        await els.audio.play();
      }
      if (revision !== state.revision) return;
      showPlayingPassage(item, result);
      prefetchAhead();
    } catch (error) {
      if (revision !== state.revision) return;
      state.playing = false;
      state.failure = error;
      const cause = error.status === 422 ? 'This passage cannot be narrated'
        : error.status === 429 ? 'Voice is busy'
        : error.name === 'NotAllowedError' ? 'Playback needs a click' : error.message;
      setStatus(cause || 'Could not play this passage', 'error');
    } finally {
      if (revision === state.revision && !state.playing) {
        state.pendingRender = false;
        if (!state.failure) setStatus('Paused', 'ready');
        updateTransport();
      }
    }
  }
  function showPlayingPassage(item, result) {
    state.pendingRender = false;
    state.playing = true;
    state.words = result.words || [];
    state.activeVoice = result.voice;
    const entry = currentEntry();
    wordTracker.prepare(entry, item, result.words);
    if (activeHighlightEntry !== entry || entry?.kind === 'code') markCurrentBlock(item.blockIndex, item.blockKey);
    revealPassage(entry, item);
    savePosition();
    startWordFrames();
    setStatus(state.skipped ? `Playing passage ${passageLabel()} · previous passage skipped` : `Playing passage ${passageLabel()}`, 'ready');
    state.skipped = false;
    updateTransport();
  }
  function startQueue(blockIndex = 0, blockOffset = 0, clickedEntry = null) {
    const selected = state.queue[state.index];
    if (state.pendingRender && selected && selected.blockKey === (clickedEntry || blockEntries[blockIndex])?.key && selected.blockOffset === blockOffset) return;
    state.failure = null;
    state.resumeVoiceOffset = null;
    state.skipped = false;
    resumeRecord = resumeEntry = null;
    if (!clickedEntry) ensureOrderedEntries();
    const entry = clickedEntry || blockEntries[blockIndex];
    state.queueIterator = !isGoogleDocsPage() && entry ? lazyQueue(entry, blockOffset) : null;
    state.queueOffset = 0;
    state.queueWaiting = state.queueEnded = false;
    state.queueBlocks = null;
    const queue = state.queueIterator ? [] : queueFrom(blockIndex, MAX_PAGE_CHARS, blockOffset, true);
    if (state.queueIterator) { const first = state.queueIterator.next(); if (!first.done && first.value) queue.push(first.value); }
    if (!queue.length) {
      setStatus(isGoogleDocsPage() ? readyMessage() : 'No readable text was found in that block.', 'error');
      return;
    }
    state.revision++;
    state.queue = queue;
    state.index = 0;
    fillQueue();
    const startIndex = 0;
    cancelRendered();
    state.index = -1;
    state.playing = false;
    state.pendingRender = false;
    state.completed = false;
    state.pendingStart = 0;
    resetWords();
    els.audio.pause();
    resetWebAudio();
    releaseAudioObjectUrl();
    els.audio.removeAttribute('src');
    els.audio.load();
    setPanelProgress(0);
    clearCurrentBlock();
    updateTransport();
    if (state.ready) {
      state.pendingStart = null;
      play(startIndex);
    } else {
      state.pendingStart = startIndex;
      updateTransport();
      checkVoice();
    }
  }
  function stop() {
    state.queueWaiting = state.queueEnded = false;
    state.queue = [];
    state.queueIterator = state.queueBlocks = null;
    state.queueOffset = 0;
    state.failure = null;
    state.resumeVoiceOffset = null;
    state.skipped = false;
    resumeRecord = resumeEntry = null;
    clickRevision++;
    resetWords();
    state.revision++;
    cancelRendered();
    state.pendingStart = null;
    state.pendingRender = false;
    state.playing = false;
    state.index = -1;
    state.completed = false;
    els.audio.pause();
    resetWebAudio();
    releaseAudioObjectUrl();
    els.audio.removeAttribute('src');
    els.audio.load();
    setPanelProgress(0);
    clearCurrentBlock();
    updateTransport();
    if (state.ready) setStatus(readyMessage(), blockEntries.length ? 'ready' : 'error');
  }
  let voiceProbe = false, warmupAt = performance.now();
  async function checkVoice() {
    if (state.closed || voiceProbe) return;
    voiceProbe = true;
    if (!state.ready && state.pendingStart !== null) setStatus('Starting local voice…', 'busy');
    if (state.voiceTimer) { clearTimeout(state.voiceTimer); state.voiceTimer = null; }
    try {
      const request = initialStatus || message({ type: 'sonora-status' });
      initialStatus = null;
      const data = await request;
      if (state.closed) return;
      state.ready = Boolean(data.ready);
      if (data.ready) {
        state.diagnostic = '';
        updateTransport();
        if (!state.playing && !state.pendingRender) setStatus(readyMessage(), isGoogleDocsPage() && !blockEntries.length ? 'error' : 'ready');
        if (state.pendingStart !== null && state.queue.length) {
          const pending = state.pendingStart;
          state.pendingStart = null;
          play(pending);
        }
      } else if (data.state === 'loading') {
        if (performance.now() - warmupAt >= 15000) {
          state.diagnostic = 'The local model is still warming up. Check the Sonora launcher if this persists.';
          updateTransport();
        }
        setStatus('Starting local voice…', 'busy');
        state.voiceTimer = setTimeout(() => { state.voiceTimer = null; checkVoice(); }, 200);
      } else {
        setStatus(data.message || 'Start the Sonora supervisor.', 'error');
        state.voiceTimer = setTimeout(() => { state.voiceTimer = null; checkVoice(); }, 5000);
      }
    } catch (error) {
      if (state.closed) return;
      state.ready = false;
      warmupAt = performance.now();
      state.diagnostic = error.status ? error.message : 'Open the Sonora launcher or inspect its terminal output.';
      if (state.pendingStart !== null && error.status) {
        state.index = state.pendingStart;
        state.pendingStart = null;
        state.failure = error;
        updateTransport();
      }
      setStatus(error.status ? error.message : 'Start the Sonora launcher', 'error');
      updateTransport();
      if (!state.failure) state.voiceTimer = setTimeout(() => { state.voiceTimer = null; checkVoice(); }, 3000);
    } finally { voiceProbe = false; }
  }
  function handlePageClick(event, block) {
    if (!readingGesture(event) || (event.defaultPrevented && !isGoogleDocsPage()) || event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('button,input,textarea,select,summary,[role="button"]')) return;
    if (dirtyScopes.has(window.SonoraPassages.scopeFor(block))) {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshBlocks();
    }
    const entry = entriesByNode.get(block);
    if (!entry) return;
    if (isTextDirty(block)) {
      const updated = makeIncomingEntries([block], 2400)[0];
      if (!updated) return;
      characterCount += updated.text.length - entry.text.length;
      Object.assign(entry, updated);
    }
    const token = ++clickRevision;
    if (entry.kind === 'code' && event.detail !== 0) {
      selectCodeLine(entry, event, token);
      return;
    }
    if (isGoogleDocsPage()) {
      event.preventDefault();
      event.stopPropagation();
    }
    const opening = entry.partial && entry.kind !== 'code' ? queuePart(entry.text, 0, false, true, true) : null;
    if (opening && opening.offset + opening.text.length === entry.text.length && !/[.!?…]["'”’)\]]*$/u.test(opening.text)) {
      completeClickedEntry(entry).then(() => {
        if (!state.closed && token === clickRevision && entry.node.isConnected) startQueue(entry.index, 0, entry);
      });
      return;
    }
    startQueue(entry.index, 0, entry);
  }
  function selectCodeLine(entry, event, token, position = null) {
    if (state.closed || token !== clickRevision || !entry.node.isConnected) return;
    const offset = codeRange.offsetAt(entry, event.clientX, event.clientY, position);
    const caret = position || codeRange.caret;
    if (offset === null) {
      if (codeRange.offsetPending) {
        const next = () => selectCodeLine(entry, event, token, caret);
        if (globalThis.scheduler?.postTask) scheduler.postTask(next, { priority: 'user-blocking' }).catch(() => {});
        else setTimeout(next, 0);
      }
      return;
    }
    if (entry.partial && offset >= entry.text.length - 1200) {
      completeClickedEntry(entry).then(() => selectCodeLine(entry, event, token, caret))
        .catch(error => { if (!state.closed && token === clickRevision) setStatus(error.message, 'error'); });
      return;
    }
    const part = codePartForOffset(entry, offset);
    if (part) startQueue(entry.index, part.offset, entry);
  }
  function completeClickedEntry(entry) {
    if (priorityReaders.has(entry.node)) return priorityReaders.get(entry.node);
    const reader = window.SonoraPassages.createTextReader(entry.contentNode || entry.node, cleanText);
    const task = new Promise(resolve => {
      function step() {
        if (state.closed || !entry.node.isConnected) { resolve(); return; }
        const result = reader.advance(3);
        if (result.done) {
          characterCount += result.text.length - entry.text.length;
          Object.assign(entry, { text: result.text, partial: false, domRevision: ++domRevision });
          extractionCache.set(entry.node, { epoch: insertionEpoch, text: result.text, revision: entry.domRevision });
          dirtyTextNodes.delete(entry.node);
          resolve(); return;
        }
        if (globalThis.scheduler?.postTask) scheduler.postTask(step, { priority: 'user-blocking' }).catch(() => resolve());
        else setTimeout(step, 0);
      }
      step();
    }).finally(() => priorityReaders.delete(entry.node));
    priorityReaders.set(entry.node, task);
    return task;
  }
  function updateBlocks(nextBlocks, navigated = false) {
    const nextEntries = makeBlockEntries(nextBlocks);
    entriesByKey.clear();
    entriesByScope.clear();
    characterCount = entryCount = codeEntryCount = 0;
    nextEntries.forEach(indexEntry);
    const activeIndex = state.index >= 0 ? state.index : (state.pendingStart ?? 0);
    const activeItem = state.queue[activeIndex];
    const activeEntry = activeItem && entriesByKey.get(activeItem.blockKey);
    const edited = activeEntry && !window.SonoraPassages.matchesPassage(activeEntry, activeItem);
    const changed = edited || (isGoogleDocsPage() ? docsDocumentChanged : navigated);
    if (changed && state.queue.length) {
      state.revision++;
      state.queueWaiting = state.queueEnded = false;
      state.pendingStart = null;
      state.pendingRender = false;
      state.playing = false;
      state.index = -1;
      state.completed = false;
      state.queue = [];
      resetWords();
      cancelRendered();
      els.audio.pause();
      resetWebAudio();
      releaseAudioObjectUrl();
      els.audio.removeAttribute('src');
      els.audio.load();
      setPanelProgress(0);
      clearCurrentBlock();
      updateTransport();
      if (state.ready) setStatus(edited ? 'This passage changed — click it to read the updated text.' : readyMessage(), 'ready');
    }
    const nextNodes = new Set(nextEntries.flatMap(entry => entry.nodes || [entry.node]));
    knownBlocks.forEach(node => {
      if (!nextNodes.has(node)) {
        node.classList.remove(pageClass, currentClass, 'sonora-docs-passage', 'sonora-hover-block', 'sonora-code-block');
        knownBlocks.delete(node);
      }
    });
    nextEntries.forEach(entry => (entry.nodes || [entry.node]).forEach(node => {
      if (!node?.isConnected) return;
      markReadable(node, entry);
      if (isGoogleDocsPage()) node.classList.add('sonora-docs-passage');
      knownBlocks.add(node);
    }));
    const docsQueueChanged = !changed && isGoogleDocsPage() && activeEntry &&
      (nextEntries.length !== blockEntries.length || nextEntries.some((entry, index) =>
        entry.key !== blockEntries[index].key || entry.text !== blockEntries[index].text));
    blockEntries = nextEntries;
    if (!isGoogleDocsPage()) scheduleCodeHover();
    if (docsQueueChanged) reconcileDocsQueue(activeIndex, activeEntry);
    if (!changed && state.index >= 0) {
      const item = state.queue[state.index];
      markCurrentBlock(item?.blockIndex, item?.blockKey);
      if (!state.completed) paintCurrentWord();
    }
    const updatedText = cleanText(nextEntries.map(entry => entry.text).join('\n\n'));
    pageText = updatedText.slice(0, MAX_PAGE_CHARS);
    updateMeta();
    if (isGoogleDocsPage() && state.ready && !state.queue.length) setStatus(readyMessage(), blockEntries.length ? 'ready' : 'error');
  }
  function reconcileDocsQueue(index, entry) {
    const current = state.queue[index];
    const offset = current.blockOffset + current.text.length;
    const used = state.queue.slice(0, index + 1).reduce((count, item) => count + item.text.length, 0);
    const continuation = queueFrom(entry.index, Math.max(0, MAX_PAGE_CHARS - used + offset), offset);
    let shared = 0;
    while (shared < continuation.length && index + 1 + shared < state.queue.length) {
      const old = state.queue[index + 1 + shared], next = continuation[shared];
      if (old.blockKey !== next.blockKey || old.blockOffset !== next.blockOffset || old.text !== next.text || old.continues !== next.continues) break;
      shared++;
    }
    const cut = index + 1 + shared;
    if (cut === state.queue.length && shared === continuation.length) return;
    discardFutureAudio(cut);
    state.queue = state.queue.slice(0, cut).concat(continuation.slice(shared));
    if (state.playing || state.pendingRender) prefetchAhead();
    updateTransport();
  }
  function markReadable(node, entry) {
    knownBlocks.add(node);
    if (!node?.isConnected || isChatGPTPage() && node.closest('[data-testid^="conversation-turn-"],[data-message-id]')) return;
    node.classList.add(pageClass);
    node.classList.toggle('sonora-code-block', entry.kind === 'code');
  }
  function indexEntry(entry) {
    entriesByKey.set(entry.key, entry);
    (entry.nodes || [entry.node]).forEach(node => { if (node) entriesByNode.set(node, entry); });
    if (!entriesByScope.has(entry.scope)) entriesByScope.set(entry.scope, []);
    entriesByScope.get(entry.scope).push(entry);
    offerResume(entry);
    characterCount += entry.text.length;
    entryCount++;
    if (entry.kind === 'code') codeEntryCount++;
    if (activeHighlightEntry?.key === entry.key && activeHighlightEntry.node !== entry.node) markCurrentBlock(entry.index, entry.key);
  }
  function ensureOrderedEntries() {
    if (!orderedEntriesDirty) return;
    blockEntries = [...entriesByKey.values()].sort((a, b) => a.node === b.node ? 0 : (compareNodes(a.node, b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    blockEntries.forEach((entry, index) => { entry.index = index; });
    pageEntries = blockEntries;
    orderedEntriesDirty = false;
  }
  function updateMeta() {
    if (resumeEntry && (!entriesByKey.has(resumeEntry.key) || !matchesResume(resumeEntry))) {
      resumeEntry = null;
      updateTransport();
      if (state.ready && !state.queue.length) setStatus(readyMessage(), 'ready');
    }
    if (frameNotice) { els.meta.textContent = frameNotice; return; }
    if (!codeEntryCount) { codeMarks.forEach(boxes => boxes.forEach(box => box.remove())); codeMarks.clear(); }
    const size = characterCount + Math.max(0, entryCount - 1) * 2;
    const text = `${entryCount} clickable ${entryCount === 1 ? 'block' : 'blocks'} · ${size.toLocaleString()} characters${isGoogleDocsPage() && size > MAX_PAGE_CHARS ? ' · queues up to 240,000' : ''}`;
    if (els.meta.textContent !== text) els.meta.textContent = text;
  }

  function refreshBlocks() {
    if (refreshIdle !== null) cancelIdleCallback(refreshIdle);
    refreshIdle = null;
    refreshTimer = null;
    const navigated = !isGoogleDocsPage() && window.SonoraPassages.pageIdentity(sourceUrl) !== window.SonoraPassages.pageIdentity(location.href);
    if (!isGoogleDocsPage() && dirtyScopes.size && !fullRefreshPending && !navigated && source.root?.isConnected) {
      for (const [scope, node] of dirtyScopes) {
        scopeRefreshes.set(scope, { node, candidates: window.SonoraPassages.blockCandidates(node, source.noiseSelector, observeShadow), incoming: [], reading: null });
      }
      dirtyScopes.clear();
      if (scopeRefreshHandle === null) scopeRefreshHandle = setTimeout(refreshScopedBatch, 0);
      return;
    }
    if (scopeRefreshHandle !== null) clearTimeout(scopeRefreshHandle);
    scopeRefreshHandle = null;
    scopeRefreshes.clear();
    dirtyScopes.clear();
    fullRefreshPending = false;
    if (navigated) { stop(); state.queue = []; state.queueIterator = state.queueBlocks = null; orderedEntriesDirty = false; pageEntries = []; reconcileEntries = window.SonoraPassages.createReconciler(); }
    if (sourceUrl !== location.href || !source.root?.isConnected) {
      const nextSource = findReadableSource();
      sourceUrl = location.href;
      source.root = nextSource.root;
      source.text = nextSource.text;
      source.title = nextSource.title;
      source.truncated = nextSource.truncated;
      source.noiseSelector = nextSource.noiseSelector;
      els.title.textContent = source.title || document.title || 'Untitled page';
      observeSource();
      if (CHATGPT_CONTAINMENT === 'coarse') setTurnContainment(true);
    }
    if (!isGoogleDocsPage()) { discoverPage(); return; }
    ensureOrderedEntries();
    knownBlocks.forEach(node => dirtyTextNodes.add(node));
    const nextBlocks = selectReadableBlocks(source.root, source.noiseSelector);
    updateBlocks(nextBlocks, navigated);
  }
  function refreshScopedBatch() {
    scopeRefreshHandle = null;
    if (state.closed) return;
    if ((performance.now() - lastPositionChange < 150 && !state.queueWaiting) || priorityReaders.size) {
      scopeRefreshHandle = setTimeout(refreshScopedBatch, 150); return;
    }
    const started = performance.now();
    do {
      const first = scopeRefreshes.entries().next();
      if (first.done) break;
      const [scope, job] = first.value;
      if (!job.node.isConnected) { job.incoming = []; job.reading = null; }
      if (job.reading) {
        const { node, reader, version } = job.reading;
        if (!node.isConnected) { job.reading = null; continue; }
        const result = reader.advance(2);
        if (!result.done) break;
        if (version !== (textVersions.get(node) || 0)) {
          job.reading = scopedReader(node); break;
        }
        extractionCache.set(node, { epoch: insertionEpoch, text: result.text, revision: ++domRevision });
        dirtyTextNodes.delete(node);
        job.incoming.push(...makeIncomingEntries([node]));
        job.reading = null;
      } else {
        const next = job.node.isConnected ? job.candidates.next() : { done: true };
        if (next.done) {
          scopeRefreshes.delete(scope);
          commitScopedEntries(scope, job.incoming, job.node.isConnected);
          resumeDiscoveredQueue();
          if (state.playing) scheduleAudioAhead();
          updateMeta();
          continue;
        }
        const node = next.value;
        if (!window.SonoraPassages.visibleBlock(node, isChatGPTPage())) continue;
        const cached = extractionCache.get(node);
        if (cached && !cached.partial && !isTextDirty(node)) job.incoming.push(...makeIncomingEntries([node]));
        else job.reading = scopedReader(node);
      }
    } while (performance.now() - started < 4);
    if (scopeRefreshes.size) scopeRefreshHandle = setTimeout(refreshScopedBatch, 16);
  }
  function scopedReader(node) {
    return { node, version: textVersions.get(node) || 0,
      reader: window.SonoraPassages.createTextReader(node.matches('pre') ? node.querySelector('code') || node : node, cleanText) };
  }
  function commitScopedEntries(scope, incoming, scopeMounted) {
    const previous = entriesByScope.get(scope) || [];
    const next = reconcileEntries(previous, incoming);
    const activeItem = state.queue[state.index >= 0 ? state.index : (state.pendingStart ?? 0)];
    previous.forEach(entry => {
      characterCount -= entry.text.length; entryCount--;
      if (entry.kind === 'code') codeEntryCount--;
      entriesByKey.delete(entry.key); entriesByNode.delete(entry.node); knownBlocks.delete(entry.node);
      entry.node.classList.remove(pageClass, currentClass, 'sonora-code-block');
    });
    entriesByScope.delete(scope);
    next.forEach(entry => {
      indexEntry(entry); markReadable(entry.node, entry);
    });
    if (previous.length) reconcileQueuedScope(previous, next, scopeMounted);
    else next.forEach(includeQueuedEntry);
    if (activeItem && (previous.some(entry => entry.key === activeItem.blockKey) || next.some(entry => entry.key === activeItem.blockKey))) {
      const activeEntry = entriesByKey.get(activeItem.blockKey);
      if (scopeMounted && !window.SonoraPassages.matchesPassage(activeEntry, activeItem)) {
        stop(); setStatus('This passage changed. Select the updated text.', 'ready');
      } else if (activeEntry && activeHighlightEntry?.node !== activeEntry.node) markCurrentBlock(activeEntry.index, activeEntry.key);
    }
    orderedEntriesDirty = true;
  }
  function requiresRefresh(item) {
    const entry = item && entriesByKey.get(item.blockKey);
    return Boolean(entry?.scope && (dirtyScopes.has(entry.scope) || scopeRefreshes.has(entry.scope)));
  }
  function scheduleBlockRefresh(records) {
    if (sourceUrl !== location.href) pageType = pageTypeFor(location.href);
    const mutations = records && typeof records[Symbol.iterator] === 'function';
    if (mutations) {
      checkContainmentChanges(records);
      invalidateGeometry(records);
      const siteClasses = value => String(value || '').split(/\s+/).filter(name => name && !name.startsWith('sonora-')).sort().join(' ');
      records = [...records].filter(record => record.type !== 'attributes' || record.attributeName !== 'class'
        || !isChatGPTPage() && siteClasses(record.oldValue) !== siteClasses(record.target.getAttribute('class')));
    }
    if (mutations && isChatGPTPage() && state.queueWaiting && !isGrowingAnswer()) resumeDiscoveredQueue();
    if (mutations && !isGoogleDocsPage()) {
      records = window.SonoraPassages.contentMutations(records, root, source.root);
      if (!records.length && sourceUrl === location.href) return;
    }
    if (!mutations || isGoogleDocsPage()) wordTracker.invalidate();
    if (isGoogleDocsPage() && mutations && records.some(record => {
      const target = record.target.nodeType === Node.TEXT_NODE ? record.target.parentElement : record.target;
      return target?.closest?.('svg g[role="paragraph"]') &&
        (record.type !== 'attributes' || record.attributeName === 'aria-label');
    })) {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshBlocks();
      return;
    }
    if (mutations) {
      for (const record of records) {
        let node = record.target?.nodeType === Node.TEXT_NODE ? record.target.parentElement : record.target;
        if (record.type === 'attributes' && node?.nodeType === Node.ELEMENT_NODE) insertedRoots.set(node, ++insertionEpoch);
        while (node && containsNode(source.root, node)) {
          dirtyTextNodes.add(node);
          textVersions.set(node, (textVersions.get(node) || 0) + 1);
          if (node === source.root) break;
          node = parentOf(node);
        }
        for (const added of record.addedNodes || []) {
          if (added.nodeType !== Node.ELEMENT_NODE) continue;
          insertedRoots.set(added, ++insertionEpoch);
        }
      }
    }
    if (mutations && !isGoogleDocsPage()) {
      const batch = window.SonoraPassages.mutationScopes(records, root, source.root);
      batch.scopes.forEach(scopeNode => {
        const key = window.SonoraPassages.scopeFor(scopeNode);
        const previous = dirtyScopes.get(key);
        if (!previous || !containsNode(source.root, previous) || containsNode(source.root, scopeNode)) dirtyScopes.set(key, scopeNode);
      });
      fullRefreshPending ||= batch.full;
      if (!dirtyScopes.size && !fullRefreshPending && sourceUrl === location.href) return;
    } else fullRefreshPending = true;
    const changedSource = mutations && !isGoogleDocsPage() && audioTracks.slice(1).find(track => {
      const entry = entriesByKey.get(state.queue[track.index]?.blockKey);
      if (!entry || !requiresRefresh(state.queue[track.index])) return false;
      if (!entry.node.isConnected) return true;
      return records.some(record => containsNode(entry.node, record.target));
    });
    if (changedSource) {
      unscheduleAudio(changedSource.index);
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshBlocks();
      return;
    }
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      if (globalThis.requestIdleCallback) refreshIdle = requestIdleCallback(refreshBlocks, { timeout: 500 });
      else refreshBlocks();
    }, 100);
  }
  let discoveryHandle = null, discoveryGeneration = 0, indexingDone = false, discoveryFrontier = null;
  let panelPainted = false;
  let panelPaintFrame = requestAnimationFrame(() => {
    panelPaintFrame = requestAnimationFrame(() => { panelPaintFrame = null; setTurnContainment(true); panelPainted = true; });
  });
  let finishDiscovery;
  const whenIndexed = new Promise(resolve => { finishDiscovery = resolve; });
  function removeEntries(predicate) {
    const scopes = new Set();
    for (const [key, entry] of entriesByKey) {
      if (!predicate(entry)) continue;
      entriesByKey.delete(key); entriesByNode.delete(entry.node); knownBlocks.delete(entry.node);
      entry.node.classList.remove(pageClass, currentClass, 'sonora-code-block');
      characterCount -= entry.text.length; entryCount--; if (entry.kind === 'code') codeEntryCount--; scopes.add(entry.scope);
    }
    for (const scope of scopes) {
      const remaining = entriesByScope.get(scope)?.filter(entry => entriesByKey.has(entry.key));
      if (remaining?.length) entriesByScope.set(scope, remaining); else entriesByScope.delete(scope);
    }
    blockEntries = blockEntries.filter(entry => entriesByKey.has(entry.key));
  }
  function discoverPage() {
    if (isGoogleDocsPage()) { updateBlocks(source.blocks); finishDiscovery(); return; }
    if (discoveryHandle !== null) clearTimeout(discoveryHandle);
    const generation = ++discoveryGeneration;
    indexingDone = false;
    discoveryFrontier = null;
    removeEntries(entry => !entry.node.isConnected || !containsNode(source.root, entry.node));
    const seenNodes = new Set();
    const existing = new Map([...entriesByKey.values()].map(entry => [entry.node, entry.domRevision]));
    const candidates = window.SonoraPassages.blockCandidates(source.root, source.noiseSelector, observeShadow);
    let reading = null;
    function batch() {
      discoveryHandle = null;
      if (state.closed || generation !== discoveryGeneration) return;
      if (!panelPainted && !document.hidden) { discoveryHandle = setTimeout(batch, 16); return; }
      if (performance.now() - lastPositionChange < 150 && !state.queueWaiting) { discoveryHandle = setTimeout(batch, 150); return; }
      if (priorityReaders.size) { discoveryHandle = setTimeout(batch, 16); return; }
      const started = performance.now();
      do {
        if (reading && !reading.node.isConnected) reading = null;
        if (reading && entriesByNode.has(reading.node) && !entriesByNode.get(reading.node).partial && !isTextDirty(reading.node)) reading = null;
        if (reading) {
          const result = reading.reader.advance(2);
          if (!result.done) break;
          const { node } = reading;
          if (reading.version !== (textVersions.get(node) || 0)) {
            reading = { node, version: textVersions.get(node) || 0, reader: window.SonoraPassages.createTextReader(node.matches('pre') ? node.querySelector('code') || node : node, cleanText) };
            break;
          }
          if (!node.isConnected) { reading = null; continue; }
          extractionCache.set(node, { epoch: insertionEpoch, text: result.text, revision: ++domRevision });
          dirtyTextNodes.delete(node);
          const old = entriesByNode.get(node);
          if (old) {
            const updated = makeIncomingEntries([node])[0];
            if (!updated) { removeEntries(entry => entry === old); reading = null; continue; }
            characterCount -= old.text.length;
            Object.assign(old, updated);
            characterCount += old.text.length;
            const active = state.queue[state.index >= 0 ? state.index : (state.pendingStart ?? 0)];
            if (active?.blockKey === old.key && !window.SonoraPassages.matchesPassage(old, active)) {
              stop(); setStatus('This passage changed. Select the updated text.', 'ready');
            }
            const snapshot = state.queueBlocks?.find(block => block.key === old.key);
            if (snapshot?.partial && old.text.startsWith(snapshot.text)) includeQueuedEntry(old);
            else if (snapshot && old.text !== snapshot.text) reconcileQueuedScope([snapshot], [old], true);
          } else addDiscovered(node);
          reading = null;
        } else {
          const next = candidates.next();
          if (next.done) { removeEntries(entry => !entry.node.isConnected || !containsNode(source.root, entry.node) || existing.get(entry.node) === entry.domRevision && !seenNodes.has(entry.node)); indexingDone = true; orderedEntriesDirty = true; if (resumeRecord) for (const entry of entriesByKey.values()) offerResume(entry); finishDiscovery(); resumeDiscoveredQueue(); updateMeta(); return; }
          const node = next.value;
          discoveryFrontier = node;
          if (!window.SonoraPassages.visibleBlock(node, isChatGPTPage())) continue;
          seenNodes.add(node);
          if (entriesByNode.has(node) && !entriesByNode.get(node).partial && !isTextDirty(node)) continue;
          reading = { node, version: textVersions.get(node) || 0, reader: window.SonoraPassages.createTextReader(node.matches('pre') ? node.querySelector('code') || node : node, cleanText) };
        }
      } while (performance.now() - started < 4);
      resumeDiscoveredQueue();
      updateMeta();
      discoveryHandle = setTimeout(batch, codeScrolling ? 150 : 16);
    }
    function addDiscovered(node) {
      for (const entry of reconcileEntries([], makeIncomingEntries([node]))) {
        entry.index = blockEntries.length;
        indexEntry(entry); blockEntries.push(entry);
        markReadable(node, entry);
        includeQueuedEntry(entry);
      }
    }
    discoveryHandle = setTimeout(batch, 50);
  }
  function rebuildQueueFrom(index) {
    const snapshot = state.queueBlocks;
    if (!snapshot || index < 1) return;
    const keep = state.queue[index - 1];
    const block = snapshot.findIndex(entry => entry.key === keep.blockKey);
    if (block < 0) return;
    const hadFuture = index < state.queue.length;
    if (hadFuture) {
      discardFutureAudio(index);
      state.queue.length = index;
    }
    state.queueIterator = queuedPassages(snapshot, keep.blockOffset + keep.text.length, block, false);
    fillQueue();
    if (state.playing || state.pendingRender) prefetchAhead();
    updateTransport();
  }
  function reconcileQueuedScope(previous, next, mounted) {
    const snapshot = state.queueBlocks;
    if (!snapshot?.length || !mounted) return;
    const keys = new Set(previous.map(entry => entry.key));
    const start = snapshot.findIndex(entry => keys.has(entry.key));
    if (start < 0) { next.forEach(includeQueuedEntry); return; }
    const snapshotKeys = new Set(snapshot.map(entry => entry.key));
    const replacements = next.filter(entry => !keys.has(entry.key) || snapshotKeys.has(entry.key));
    const anchor = state.queue[Math.max(0, state.index)];
    if (!anchor) return;
    const current = snapshot.find(entry => entry.key === anchor.blockKey);
    const currentIndex = previous.findIndex(entry => entry.key === current?.key);
    const candidate = replacements[currentIndex];
    const equivalent = currentIndex >= 0 && candidate && !snapshotKeys.has(candidate.key)
      && window.SonoraPassages.matchesPassage(candidate, anchor) ? candidate : null;
    if (equivalent) for (const item of state.queue) if (item.blockKey === current.key) item.blockKey = equivalent.key;
    const old = snapshot.filter(entry => keys.has(entry.key));
    if (old.length === replacements.length && old.every((entry, index) => entry.key === replacements[index].key && entry.text === replacements[index].text)) {
      old.forEach((entry, index) => { entry.node = replacements[index].node; entry.partial = replacements[index].partial; });
      return;
    }
    const unread = Math.max(1, state.index + 1);
    let cut = state.queue.length;
    const updated = new Map(replacements.map(entry => [entry.key, entry]));
    const changed = new Set();
    for (const entry of old) if (updated.get(entry.key)?.text !== entry.text) changed.add(entry.key);
    if (equivalent && equivalent.text !== current.text) changed.add(equivalent.key);
    for (let i = unread; i < state.queue.length; i++) {
      const item = state.queue[i];
      if (changed.has(item.blockKey) && !window.SonoraPassages.matchesPassage(updated.get(item.blockKey), item)) { cut = i; break; }
    }
    if (keys.has(anchor.blockKey) && !updated.has(anchor.blockKey)) return;
    const before = snapshot.slice(0, start);
    const after = snapshot.slice(start).filter(entry => !keys.has(entry.key));
    const inserts = replacements.map(entry => ({ ...entry }));
    snapshot.splice(0, snapshot.length, ...before, ...inserts, ...after);
    if (old.length !== inserts.length || inserts.some((entry, index) => old[index]?.key !== entry.key && !(entry.key === equivalent?.key && old[index]?.key === current.key))) cut = unread;
    else if (changed.size) {
      for (let i = unread; i < cut; i++) {
        const prior = state.queue[i - 1];
        const current = state.queue[i];
        const replacement = updated.get(prior.blockKey);
        if (replacement && changed.has(prior.blockKey) && prior.blockKey !== current.blockKey &&
            prior.blockOffset + prior.text.length < replacement.text.length) { cut = i; break; }
      }
    }
    rebuildQueueFrom(cut);
  }
  function includeQueuedEntry(entry) {
    const snapshot = state.queueBlocks;
    if (!snapshot) return;
    const existing = snapshot.find(block => block.key === entry.key);
    if (existing) {
      if (existing.text === entry.text) existing.node = entry.node;
      else if (entry.text.startsWith(existing.text)) {
        Object.assign(existing, entry);
        if (!state.queueIterator) rebuildQueueFrom(state.queue.length);
      }
      return;
    }
    if (!(compareNodes(snapshot[0].node, entry.node) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
    let low = 1, high = snapshot.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compareNodes(snapshot[middle].node, entry.node) & Node.DOCUMENT_POSITION_FOLLOWING) low = middle + 1;
      else high = middle;
    }
    const buffered = state.queue.at(-1);
    const tail = buffered && snapshot.find(block => block.key === buffered.blockKey);
    if (tail && (compareNodes(entry.node, tail.node) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
    snapshot.splice(low, 0, { ...entry });
    if (!state.queueIterator && state.index >= 0) {
      state.queueIterator = queuedPassages(snapshot, 0, low, false);
      fillQueue();
      updateTransport();
    }
  }
  discoverPage();
  source.blocks = [];
  let readPointer = null;
  const rememberPointer = event => {
    readPointer = readingGesture(event) && event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
  };
  document.addEventListener('pointerdown', rememberPointer, true);
  const pageClickListener = event => {
    if (!readingGesture(event) || readPointer && Math.hypot(event.clientX - readPointer.x, event.clientY - readPointer.y) > 5) return;
    const target = event.composedPath?.().find(node => node instanceof Element) || event.target;
    if (!(target instanceof Element)) return;
    if (event.target === root || root.contains(event.target) || target.closest('a,button,input,textarea,select,summary,[role="button"],[role="link"]') || !getSelection()?.isCollapsed) return;
    if (isGoogleDocsPage()) {
      const surface = googleDocsSurface(source.root);
      if (!surface?.closest('.kix-appview-editor')?.contains(event.target)) return;
      const entry = window.SonoraDocs.hitTest(blockEntries, event.clientX, event.clientY);
      if (entry?.node) handlePageClick(event, entry.node);
      return;
    }
    let block = target.closest(`.${pageClass}`) || target.closest(window.SonoraPassages.blockSelector);
    for (let parent = block?.parentElement; parent && containsNode(source.root, parent); parent = parent.parentElement) {
      if (entriesByNode.has(parent)) { block = parent; break; }
    }
    if (!block) {
      for (let node = target; node && containsNode(source.root, node); node = parentOf(node)) {
        if ((node.matches('div,section,span') || node === source.root) && !node.querySelector(window.SonoraPassages.blockSelector)
          && [...node.childNodes].some(child => child.nodeType === 3 && /\S/u.test(child.data))) block = node;
        if (node === source.root) break;
      }
    }
    if (!block || !containsNode(source.root, block) || block.closest(source.noiseSelector)
      || window.SonoraPassages.isCodeChrome(block, source.root)) return;
    if (!entriesByNode.has(block)) {
      for (const entry of reconcileEntries([], makeIncomingEntries([block], 2400))) {
        entry.index = blockEntries.length;
        indexEntry(entry); blockEntries.push(entry); knownBlocks.add(block);
        markReadable(block, entry);
      }
    }
    handlePageClick(event, block);
  };
  document.addEventListener('click', pageClickListener, true);
  function readingGesture(event) {
    const target = event.composedPath?.().find(node => node instanceof Element) || event.target;
    return clickMode && !els.panel.hidden && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      && !(target instanceof Element && window.SonoraPassages.closest(target, window.SonoraPassages.editableSelector));
  }
  const docsPointerListener = event => {
    if (!indexingDone || containmentScan) lastPositionChange = performance.now();
    if (!isGoogleDocsPage()) {
      if (!codeEntryCount) return;
      const target = event.target instanceof Element ? event.target : null;
      const block = target?.closest('pre');
      if (!block && !codeHoverPoint?.block) return;
      codeHoverPoint = { x: event.clientX, y: event.clientY, block };
      if (!codeScrolling) scheduleCodeHover(true);
      return;
    }
    const surface = googleDocsSurface(source.root);
    const next = surface?.closest('.kix-appview-editor')?.contains(event.target) ? window.SonoraDocs.hitTest(blockEntries, event.clientX, event.clientY) : null;
    if (docsHover === next) return;
    docsHover?.nodes.forEach(node => node.classList.remove('sonora-hover-block'));
    docsHover = next;
    docsHover?.nodes.forEach(node => node.classList.add('sonora-hover-block'));
  };
  document.addEventListener('pointermove', docsPointerListener, { capture: true, passive: true });
  const wheelActivityListener = event => {
    if (!relevantScroll(event)) return;
    if (!indexingDone || containmentScan || state.queue.length || codeHoverPoint?.block || codeMarks.size) wordPositionListener();
    if (state.queue.length) { followReading = false; els.follow.checked = false; }
  };
  document.addEventListener('wheel', wheelActivityListener, { capture: true, passive: true });
  const wordPositionListener = event => {
    if (!relevantScroll(event)) return;
    lastPositionChange = performance.now();
    if (!state.queue.length && !codeHoverPoint?.block && !codeMarks.size) return;
    if (lastPositionChange > autoScrollUntil) { followReading = false; els.follow.checked = false; }
    if (codeScrolling) return;
    codeScrolling = true;
    delete pendingPanel.progress;
    stopWordFrames();
    if (positionFrame === null) positionFrame = requestAnimationFrame(() => {
      positionFrame = null;
      wordTracker.suspend();
      markCodePart(null, null, 'sonora-current-code');
      markCodePart(null, null, 'sonora-hover-code');
    });
    function settled() {
      codeScrollTimer = null;
      if (performance.now() - lastPositionChange < 150) { codeScrollTimer = setTimeout(settled, 150); return; }
      codeScrolling = false;
      wordTracker.invalidate();
      if (state.playing) startWordFrames();
      else if (state.index >= 0 && !state.completed) paintCurrentWord();
      if (state.webAudioBuffer) updateProgress(webAudioPosition());
      if (codeHoverPoint) codeHoverPoint.block = undefined;
      scheduleCodeHover(true);
    }
    codeScrollTimer = setTimeout(settled, 150);
  };
  document.addEventListener('scroll', wordPositionListener, { capture: true, passive: true });
  window.addEventListener('resize', wordPositionListener, { passive: true });
  window.addEventListener('popstate', scheduleBlockRefresh);
  window.addEventListener('hashchange', scheduleBlockRefresh);
  const pageObserver = new MutationObserver(records => {
    if (source.root?.isConnected && records.some(record => !containsNode(source.root, record.target)
      && [...record.removedNodes].some(node => node.nodeType === 1 && node.contains(source.root)))) {
      observeSource();
      wordPositionListener();
    }
    scheduleBlockRefresh(records);
  });
  const shadowRoots = new Set();
  const observerOptions = { childList: true, subtree: true, characterData: true, attributes: true, attributeOldValue: true,
    attributeFilter: ['hidden', 'aria-hidden', 'style', 'open', ...(isGoogleDocsPage() ? ['aria-label'] : []), ...(!isChatGPTPage() || visibilityStyle && CHATGPT_CONTAINMENT === 'coarse' ? ['class'] : [])] };
  function observeShadow(shadow) {
    if (shadowRoots.has(shadow)) return;
    shadowRoots.add(shadow);
    pageObserver.observe(shadow, observerOptions);
  }
  const observeSource = () => {
    pageObserver.disconnect();
    const rootNode = source.root || document.body || document.documentElement;
    if (!rootNode) return false;
    pageObserver.observe(rootNode, observerOptions);
    for (const shadow of shadowRoots) {
      if (!shadow.host.isConnected || !containsNode(rootNode, shadow.host)) shadowRoots.delete(shadow);
      else pageObserver.observe(shadow, observerOptions);
    }
    for (let ancestor = rootNode.parentElement; ancestor; ancestor = ancestor.parentElement) pageObserver.observe(ancestor, { childList: true });
    return true;
  };
  if (!observeSource()) {
    document.addEventListener('DOMContentLoaded', () => {
      if (!observeSource()) return;
      if (!source.root?.isConnected) {
        const nextSource = findReadableSource();
        sourceUrl = location.href;
        source.root = nextSource.root;
        source.text = nextSource.text;
        source.title = nextSource.title;
        source.truncated = nextSource.truncated;
        source.noiseSelector = nextSource.noiseSelector;
        els.title.textContent = source.title || document.title || 'Untitled page';
      }
      updateBlocks(selectReadableBlocks(source.root, source.noiseSelector));
    }, { once: true });
  }
  els.play.addEventListener('click', async () => {
    if (resumeEntry && (!matchesResume(resumeEntry) || isTextDirty(resumeEntry.node))) resumeEntry = null;
    if (!state.queue.length && resumeEntry && resumeRecord) {
      const entry = resumeEntry, offset = resumeRecord.offset;
      primeAudioContext(); startQueue(entry.index, offset, entry); return;
    }
    if (documentPort && !ownsPlayback && !state.playing && !state.pendingRender && !await claimPlayback()) return;
    if (state.failure) {
      const index = Math.max(0, state.index);
      state.renderErrors.delete(state.queue[index]);
      state.failure = null;
      primeAudioContext();
      if (state.ready) play(index);
      else { state.pendingStart = index; updateTransport(); checkVoice(); }
      return;
    }
    if (state.playing || state.pendingRender || state.pendingStart !== null || state.queueWaiting) {
      const pendingIndex = state.pendingStart;
      state.pendingStart = null;
      if (state.index < 0 && pendingIndex !== null) state.index = pendingIndex;
      pausePlayback();
      setStatus('Paused', 'ready');
    } else if ((state.completed && canAdvance()) || state.queueEnded) {
      advanceQueue();
    } else if (!state.completed && state.resumeVoiceOffset !== null) {
      resumeWithVoice();
    } else if (!state.completed && state.webAudioBuffer && state.index >= 0) {
      const revision = state.revision;
      playWebAudio(state.webAudioSourceData, revision, state.webAudioOffset).then(started => {
        if (!started || revision !== state.revision || state.closed) return;
        state.playing = true;
        startWordFrames();
        updateTransport();
        setStatus(`Playing passage ${passageLabel()}`, 'ready');
        prefetchAhead();
      }).catch(error => {
        if (revision === state.revision && !state.closed) setStatus(error.message, 'error');
      });
    } else if (!state.completed && els.audio.src && state.index >= 0) {
      const revision = state.revision;
      els.audio.play().then(() => {
        if (revision !== state.revision || state.closed) return;
        state.playing = true;
        startWordFrames();
        updateTransport();
        setStatus(`Playing passage ${passageLabel()}`, 'ready');
        prefetchAhead();
      }).catch(error => {
        if (revision === state.revision && !state.closed) setStatus(error.message, 'error');
      });
    } else if (state.queue.length && state.index >= 0 && !state.completed) {
      if (state.ready) play(state.index);
      else { state.pendingStart = state.index; updateTransport(); checkVoice(); }
    } else if (!blockEntries.length && !indexingDone) {
      setStatus('Finding the first passage…', 'busy');
      primeAudioContext();
      whenIndexed.then(() => { if (!state.closed && !state.queue.length) startQueue(0); });
    } else { primeAudioContext(); startQueue(0); }
  });
  function unscheduleAudio(index) {
    audioPreparation = null;
    const cuts = audioTracks.findIndex(track => track.index >= index);
    if (cuts >= 0) for (const { node } of audioTracks.splice(cuts)) {
      node.onended = null;
      try { node.stop(); } catch {}
      node.disconnect();
    }
  }
  function discardFutureAudio(index) {
    unscheduleAudio(index);
    for (const key of state.rendered.keys()) if (key >= index) {
      cancelRender(key);
      state.rendered.delete(key);
    }
    for (const item of state.queue.slice(index)) state.renderErrors.delete(item);
  }
  function movePassage(direction, skip = false) {
    syncAudioTracks();
    let index = direction > 0 ? nextReadableIndex(state.index) : state.index - 1;
    if (direction < 0) while (index >= 0 && !canReadPassage(state.queue[index])) index--;
    if (index < 0 || index >= state.queue.length) return;
    const playing = state.playing || state.pendingRender || state.queueWaiting || skip;
    state.pendingStart = null;
    pausePlayback();
    state.failure = null;
    state.resumeVoiceOffset = null;
    state.completed = false;
    state.queueEnded = false;
    state.index = index;
    resetWebAudio();
    els.audio.removeAttribute('src');
    els.audio.load();
    const item = state.queue[index];
    markCurrentBlock(item.blockIndex, item.blockKey);
    if (playing) {
      if (skip) state.skipped = true;
      if (state.ready) { primeAudioContext(); play(index); }
      else { state.pendingStart = index; updateTransport(); checkVoice(); }
    } else {
      updateTransport();
      setStatus(`Paused · passage ${passageLabel()}`, 'ready');
    }
  }
  els.previous.addEventListener('click', () => movePassage(-1));
  els.next.addEventListener('click', () => movePassage(1));
  els.skip.addEventListener('click', () => movePassage(1, true));
  els.stop.addEventListener('click', () => { stop(); setDrawer(); els.play.focus(); });
  els.audio.addEventListener('timeupdate', () => {
    if (codeScrolling) return;
    if (Number.isFinite(els.audio.duration)) setPanelProgress(els.audio.currentTime / els.audio.playbackRate, els.audio.duration / els.audio.playbackRate);
  });
  els.audio.addEventListener('ended', () => {
    if (state.audioRevision === state.revision) advanceQueue(state.revision);
  });
  els.audio.addEventListener('error', () => {
    if (state.closed || !els.audio.src || state.audioRevision !== state.revision || state.webAudioSource) return;
    state.playing = false;
    updateTransport();
    setStatus('Sonora audio could not be decoded by this browser.', 'error');
  });
  function compactQueue(removed) {
    if (removed < 32 || isGoogleDocsPage()) return;
    trimRendered(removed);
    removed -= 8;
    state.queue.splice(0, removed);
    state.queueOffset += removed;
    state.rendered = new Map([...state.rendered].map(([index, value]) => [index - removed, value]));
    state.renderRequests = new Map([...state.renderRequests].map(([index, value]) => [index - removed, value]));
    state.index -= removed;
    for (const track of audioTracks) track.index -= removed;
  }
  function advanceQueue(revision = state.revision) {
    if (revision !== state.revision) return;
    state.playing = false;
    state.queueEnded = true;
    fillQueue();
    if (state.index + 1 < state.queue.length) {
      compactQueue(state.index + 1);
      play(state.index + 1);
    }
    else if (state.queueIterator || isGrowingAnswer() || !isGoogleDocsPage() && (scopeRefreshes.size || dirtyScopes.size || fullRefreshPending)) {
      state.queueWaiting = true;
      state.pendingRender = false;
      resetWords();
      updateTransport();
      setStatus(isGrowingAnswer() ? 'Waiting for the answer to finish…' : 'Finding the next passage…', 'busy');
    } else {
      state.queueWaiting = false;
      state.queueEnded = false;
      state.pendingRender = false;
      state.completed = true;
      savedPositions = savedPositions.filter(record => record.document !== window.SonoraPassages.pageIdentity(location.href));
      if (documentPort) message({ type: 'sonora-save-position', document: window.SonoraPassages.pageIdentity(location.href) }).catch(() => {});
      else saveSetting('sonoraPositions', savedPositions);
      resetWords();
      setPanelProgress(0);
      updateTransport();
      setStatus('Section complete', 'ready');
    }
  }
  function resumeDiscoveredQueue() {
    if (state.closed) return;
    if (!state.queueWaiting) {
      if (state.playing && state.queueIterator && state.queue.length <= state.index + PREFETCH_AHEAD) prefetchAhead();
      return;
    }
    fillQueue();
    if (state.index + 1 < state.queue.length || !state.queueIterator && !isGrowingAnswer()) {
      state.queueWaiting = false;
      advanceQueue();
    }
  }
  els.speed.addEventListener('input', () => showSpeed(speed.normalizeSpeed(els.speed.value)));
  function changeSpeed() {
    const previous = playbackRate;
    applySpeed(els.speed.value, true);
    if (playbackRate === previous) return;
    syncAudioTracks();
    if (state.webAudioSource || (state.playing && state.webAudioBuffer)) {
      const position = webAudioPosition();
      const revision = state.revision;
      playWebAudio(state.webAudioSourceData, revision, position).then(started => {
        if (started && revision === state.revision && !state.closed) {
          state.playing = true;
          startWordFrames();
          prefetchAhead();
        }
      }).catch(error => {
        if (revision !== state.revision || state.closed) return;
        state.playing = false;
        updateTransport();
        setStatus(error.message, 'error');
      });
    }
    updateTransport();
  }
  els.speed.addEventListener('change', changeSpeed);
  function resumeWithVoice() {
    const index = state.index;
    const item = state.queue[index];
    const offset = state.resumeVoiceOffset;
    state.resumeVoiceOffset = null;
    discardFutureAudio(index);
    if (offset >= item.text.length) { advanceQueue(); return; }
    if (offset > 0) state.queue[index] = { ...item, text: item.text.slice(offset), blockOffset: item.blockOffset + offset };
    primeAudioContext();
    play(index);
  }
  els.voice.addEventListener('change', () => {
    saveSetting('sonoraVoice', els.voice.value);
    if (state.index < 0 || state.completed) return;
    syncAudioTracks();
    if (state.playing) {
      discardFutureAudio(state.index + 1);
      prefetchAhead();
      setStatus(`Playing passage ${passageLabel()} · voice changes next`, 'ready');
      return;
    }
    if (state.pendingRender) {
      discardFutureAudio(state.index);
      play(state.index);
      return;
    }
    const position = state.webAudioBuffer ? webAudioPosition() : els.audio.currentTime;
    const item = state.queue[state.index];
    state.resumeVoiceOffset = state.activeVoice && state.activeVoice !== els.voice.value
      ? state.words.find(word => word.start >= position)?.textOffset ?? (state.words.length ? item.text.length : 0) : null;
    discardFutureAudio(state.index + (state.resumeVoiceOffset === null ? 1 : 0));
    updateTransport();
  });
  function updateClickMode() {
    document.documentElement.classList.toggle('sonora-click-reading', clickMode && !els.panel.hidden && !state.closed);
    if (!clickMode || els.panel.hidden) markCodePart(null, null, 'sonora-hover-code');
  }
  function setDrawer(settings = false, speed = false) {
    els.settings.hidden = !settings;
    els.speeds.hidden = !speed;
    els.settingsToggle.setAttribute('aria-expanded', String(settings));
    els.speedToggle.setAttribute('aria-expanded', String(speed));
  }
  function setMinimized(minimized, focusMini = false) {
    if (els.panel.hidden === minimized) return;
    if (!minimized && !root.contains(document.activeElement)) previousFocus = document.activeElement;
    els.panel.hidden = minimized;
    els.panel.classList.toggle('is-hidden', minimized);
    els.mini.hidden = !minimized;
    setDrawer();
    updateClickMode();
    if (!minimized) els.play.focus({ preventScroll: true });
    else if (focusMini) els.expand.focus({ preventScroll: true });
    else previousFocus?.focus?.({ preventScroll: true });
  }
  function togglePanel() { setMinimized(!els.panel.hidden); }
  function readSelection() {
    const text = cleanText(getSelection()?.toString() || selectedText).slice(0, MAX_PAGE_CHARS).toWellFormed();
    selectedText = '';
    if (!text) { setStatus('Select page text first.', 'ready'); return; }
    primeAudioContext();
    stop();
    let offset = 0;
    while (offset < text.length) {
      const part = queuePart(text, offset, false, offset === 0);
      if (!part) break;
      state.queue.push({ text: part.text, blockOffset: part.offset, detached: true, continues: continuesProse(text, part) });
      offset = part.offset + part.text.length;
    }
    if (state.ready) play(0);
    else { state.pendingStart = 0; updateTransport(); checkVoice(); }
  }
  const siteLayerSelector = 'dialog[open], [aria-modal="true"], :popover-open';
  function siteLayerOpen() {
    return [document, ...shadowRoots].some(tree => [...tree.querySelectorAll(siteLayerSelector)].some(node =>
      node.checkVisibility({ visibilityProperty: true, opacityProperty: true })));
  }
  const panelKey = event => {
    if (event.key === 'Escape' && !event.defaultPrevented && !els.panel.hidden &&
        (event.composedPath().includes(root) || !document.activeElement?.closest(window.SonoraPassages.editableSelector) && !siteLayerOpen())) {
      if (!els.settings.hidden || !els.speeds.hidden) {
        const trigger = els.settings.hidden ? els.speedToggle : els.settingsToggle;
        setDrawer();
        trigger.focus({ preventScroll: true });
      } else setMinimized(true);
      event.preventDefault();
      event.stopPropagation();
    } else if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyR') {
      const selection = getSelection();
      if (selection?.toString().trim()) { event.preventDefault(); selectedText = selection.toString(); readSelection(); return; }
      const target = document.activeElement;
      if (target?.closest(window.SonoraPassages.editableSelector)) return;
      const block = target?.closest(window.SonoraPassages.blockSelector);
      const entry = block && entriesByNode.get(block);
      if (entry) { event.preventDefault(); primeAudioContext(); startQueue(entry.index, 0, entry); }
    }
  };
  document.addEventListener('keydown', panelKey, true);
  els.settingsToggle.addEventListener('pointerdown', () => { selectedText = getSelection()?.toString() || ''; });
  els.settingsToggle.addEventListener('click', () => setDrawer(els.settings.hidden));
  control('startup-details').addEventListener('click', () => { setDrawer(true); els.settingsToggle.focus(); });
  els.speedToggle.addEventListener('click', () => setDrawer(false, els.speeds.hidden));
  els.speeds.addEventListener('click', event => {
    const rate = event.target.closest('[data-speed]')?.dataset.speed;
    if (rate) { els.speed.value = rate; changeSpeed(); }
  });
  els.minimize.addEventListener('click', () => setMinimized(true, true));
  els.expand.addEventListener('click', () => setMinimized(false));
  els.miniPlay.addEventListener('click', () => els.play.click());
  els.miniSpeed.addEventListener('click', () => { setMinimized(false); setDrawer(false, true); els.speedToggle.focus(); });
  control('read-selection').addEventListener('click', readSelection);
  control('seek').addEventListener('change', async event => {
    const ratio = Number(event.target.value);
    if (!state.webAudioBuffer) {
      if (Number.isFinite(els.audio.duration)) els.audio.currentTime = ratio * els.audio.duration;
      return;
    }
    syncAudioTracks();
    const position = ratio * state.webAudioBuffer.duration;
    state.resumeVoiceOffset = null;
    if (!state.playing) {
      state.webAudioOffset = position;
      updateProgress(position);
      paintCurrentWord();
      return;
    }
    const revision = state.revision;
    try {
      if (await playWebAudio(state.webAudioSourceData, revision, position)) prefetchAhead();
    } catch (error) {
      if (revision === state.revision) setStatus(error.message, 'error');
    }
  });

  for (const [key, element, apply] of [
    ['sonoraClick', els.click, value => { clickMode = value; updateClickMode(); }],
    ['sonoraFollow', els.follow, value => { followReading = value; if (value) revealPassage(currentEntry(), state.queue[state.index]); }],
    ['sonoraWordMarks', els.wordMarks, value => { showWordMarks = value; if (value) paintCurrentWord(); else wordTracker.suspend(); }],
    ['sonoraPassageMarks', els.passageMarks, value => { showPassageMarks = value; const item = state.queue[state.index]; if (item) markCurrentBlock(item.blockIndex, item.blockKey); }]
  ]) element.addEventListener('change', () => { saveSetting(key, element.checked); apply(element.checked); });
  els.dock.addEventListener('change', () => { root.dataset.dock = els.dock.value; saveSetting('sonoraDock', els.dock.value); });
  const leaveDocument = () => {
    ownsPlayback = false;
    state.revision++;
    state.pendingStart = null;
    pausePlayback();
    message({ type: 'sonora-document-left' }).catch(() => {});
  };
  window.addEventListener('pagehide', leaveDocument);
  els.close.addEventListener('click', () => {
    savePosition();
    resetWords();
    wordTracker.reset(true); codeRange.reset();
    state.queueIterator = null; state.queueBlocks = null; state.queue = [];
    entriesByKey.clear(); entriesByScope.clear(); blockEntries = pageEntries = [];
    state.closed = true;
    updateMediaSession();
    clickRevision++;
    state.revision++;
    cancelRendered();
    els.audio.pause();
    resetWebAudio();
    state.audioContext?.close().catch(() => {});
    state.audioContext = null;
    releaseAudioObjectUrl();
    pageObserver.disconnect();
    shadowRoots.clear();
    setTurnContainment(false, true);
    document.removeEventListener('contentvisibilityautostatechange', visibilityListener, true);
    chrome.runtime.onMessage?.removeListener(renderReadyListener);
    window.removeEventListener('pagehide', leaveDocument);
    documentPort?.disconnect();
    document.removeEventListener('click', pageClickListener, true);
    document.removeEventListener('pointerdown', rememberPointer, true);
    document.removeEventListener('pointermove', docsPointerListener, true);
    document.removeEventListener('wheel', wheelActivityListener, true);
    document.removeEventListener('scroll', wordPositionListener, true);
    window.removeEventListener('resize', wordPositionListener);
    window.removeEventListener('popstate', scheduleBlockRefresh);
    window.removeEventListener('hashchange', scheduleBlockRefresh);
    if (refreshTimer) clearTimeout(refreshTimer);
    if (refreshIdle !== null) cancelIdleCallback(refreshIdle);
    if (scopeRefreshHandle !== null) clearTimeout(scopeRefreshHandle);
    scopeRefreshes.clear();
    if (discoveryHandle !== null) clearTimeout(discoveryHandle);
    if (panelPaintFrame !== null) cancelAnimationFrame(panelPaintFrame);
    discoveryGeneration++;
    if (codeHoverFrame !== null) cancelAnimationFrame(codeHoverFrame);
    if (codeHoverTimer !== null) clearTimeout(codeHoverTimer);
    if (codeScrollTimer !== null) clearTimeout(codeScrollTimer);
    if (positionFrame !== null) cancelAnimationFrame(positionFrame);
    if (geometryFrame !== null) cancelAnimationFrame(geometryFrame);
    if (panelWriteFrame !== null) cancelAnimationFrame(panelWriteFrame);
    clearInterval(navigationTimer);
    if (state.voiceTimer) clearTimeout(state.voiceTimer);
    knownBlocks.forEach(node => node.classList.remove(pageClass, currentClass, 'sonora-docs-passage', 'sonora-hover-block', 'sonora-code-block'));
    window.CSS?.highlights?.delete('sonora-hover-code');
    codeMarks.forEach(boxes => boxes.forEach(box => box.remove())); codeMarks.clear();
    clearCurrentBlock();
    document.removeEventListener('keydown', panelKey, true);
    updateClickMode();
    root.remove();
    previousFocus?.focus?.({ preventScroll: true });
    delete window.__sonoraOverlay;
  });
  window.__sonoraOverlay = {
    version: OVERLAY_VERSION,
    whenIndexed,
    whenContained,
    toggle: togglePanel,
    show: () => setMinimized(false),
    setFrameChoice,
    setFrameNotice(notice) {
      frameNotice = notice;
      if (notice) setMinimized(false);
      updateMeta();
      if (!state.queue.length) setStatus(readyMessage(), notice ? 'error' : 'ready');
    },
    dispose: () => els.close.click()
  };
  loadSettings();
  if (document.hasFocus()) els.play.focus({ preventScroll: true });
  checkVoice();

  function readableText(node, limit = Infinity) {
    if (!node) return '';
    const cached = extractionCache.get(node);
    if (cached && !isTextDirty(node) && (!cached.partial || limit < Infinity)) return cached.text;
    const contentNode = node.matches?.('pre') ? node.querySelector('code') || node : node;
    const text = isGoogleDocsPage() && contentNode.matches?.('g[role="paragraph"]')
      ? cleanText([...contentNode.querySelectorAll('rect[aria-label]')].map(rect => rect.getAttribute('aria-label')).join(' '))
      : window.SonoraPassages.readableText(contentNode, cleanText, limit);
    extractionCache.set(node, { epoch: insertionEpoch, text, revision: ++domRevision, partial: limit < Infinity && contentNode.textContent.length >= limit });
    dirtyTextNodes.delete(node);
    return text;
  }

  function pageTypeFor(url) {
    const parsed = new URL(url);
    return { docs: /(^|\.)docs\.google\.com$/i.test(parsed.hostname) && /^\/document\//.test(parsed.pathname),
      chat: /^(chatgpt\.com|chat\.openai\.com)$/i.test(parsed.hostname) };
  }
  function isGoogleDocsPage() { return pageType.docs; }
  function isChatGPTPage() { return pageType.chat; }

  function googleDocsSurface(root) {
    return window.SonoraDocs.surfaceFor(root);
  }

  function makeBlockEntries(nodes) {
    if (isGoogleDocsPage()) {
      const surface = googleDocsSurface(document);
      docsDocumentChanged = Boolean(surface && docsSurface && surface !== docsSurface);
      if (docsDocumentChanged) docsEntries = [];
      if (surface) docsSurface = surface;
      docsEntries = window.SonoraDocs.mergePassages(docsEntries, window.SonoraDocs.passages(surface, cleanText), cleanText);
      return docsEntries;
    }
    const incoming = makeIncomingEntries(nodes);
    pageEntries = reconcileEntries(pageEntries, incoming);
    orderedEntriesDirty = false;
    return pageEntries;
  }

  function makeIncomingEntries(nodes, limit = Infinity) {
    return nodes.map(node => {
      const text = readableText(node, limit);
      const cached = extractionCache.get(node);
      return { node, text, noWordTracking: window.SonoraPassages.syntheticText(node), useRectangles: isChatGPTPage() || Boolean(node.getRootNode().host), partial: Boolean(cached.partial), domRevision: cached.revision, scope: window.SonoraPassages.scopeFor(node), ...(node.matches('pre')
        ? { kind: 'code', contentNode: node.querySelector('code') || node } : {}) };
    })
      .filter(entry => entry.kind === 'code' ? entry.partial || /[\p{L}\p{N}]/u.test(entry.text)
        : /[\p{L}\p{N}]/u.test(entry.text));
  }

  function selectReadableBlocks(root, noiseSelector) {
    if (!root) return [];
    if (isGoogleDocsPage()) {
      const surface = googleDocsSurface(root);
      return surface ? [...surface.querySelectorAll('svg g[role="paragraph"]')].filter(node => node.querySelector('rect[aria-label]')) : [];
    }
    return [...window.SonoraPassages.blockCandidates(root, noiseSelector)].filter(node => {
      if (!window.SonoraPassages.visibleBlock(node, isChatGPTPage())) return false;
      const value = readableText(node);
      return /[\p{L}\p{N}]/u.test(value);
    });
  }

  function findReadableSource() {
    const noiseSelector = [
      'script', 'style', 'noscript', 'template', 'nav', 'header', 'footer', 'aside', 'form',
      window.SonoraPassages.editableSelector, '#hnmain .comhead', '#hnmain .reply', '#hnmain .pagetop', '#hnmain .subtext',
      '[role="dialog"]', '[aria-modal="true"]', '[role="complementary"]', '.subscribe-widget', '.subscription-widget', '.paywall', '.baseline-indicator',
      '[role="navigation"]', '[role="banner"]', '[role="toolbar"]', '[role="menu"]', '[role="menubar"]', '[role="tablist"]', '[role="button"]',
      '[role="tooltip"]', '[hidden]', '[inert]', '.sr-only', '.visually-hidden',
      '[aria-label*="navigation" i]', '[aria-label*="toolbar" i]', '[aria-label*="menu" i]',
      '.infobox', '.navbox', '.metadata', '.mw-references-wrap', '.reflist', '.references', '.reference',
      '.mw-editsection', '.toc', '.hatnote', '.thumb', '.gallery', '.portal', '.catlinks', '.printfooter',
      '.authority-control', '.sistersitebox', '.vertical-navbox', '.docs-toolbar', '.docs-menubar',
      '.docs-titlebar', '.docs-sidebars', '.docs-ui-unprintable', '#docs-header', '#docs-menubar', '#docs-toolbar'
    ].join(',');
    if (isGoogleDocsPage()) {
      const root = document.body || document.documentElement;
      const blocks = selectReadableBlocks(root, noiseSelector);
      const text = window.SonoraDocs.passages(googleDocsSurface(root), cleanText).map(entry => entry.text).join('\n\n');
      const title = cleanText(document.title || '').replace(/\s+-\s+Google Docs$/i, '');
      return {
        text,
        title,
        root,
        blocks,
        noiseSelector,
        truncated: text.length > MAX_PAGE_CHARS
      };
    }
    const chat = isChatGPTPage();
    const firstReadable = selector => [...document.querySelectorAll(selector)].find(node => !node.closest(noiseSelector));
    let root = chat ? document.querySelector('[role="region"][aria-label="Conversation"]') || document.querySelector('main') || document.body
      : firstReadable('#mw-content-text .mw-parser-output, #mw-content-text')
        || firstReadable('main,[role="main"],.post-content,.article-content,.entry-content,.markdown-body')
        || firstReadable('article')
        || document.body || document.documentElement;
    if (!chat) {
      const articles = root.querySelectorAll('article');
      const prose = root.querySelector('#readme article, article.markdown-body, [itemprop=\"articleBody\"]');
      if (prose && !prose.closest(noiseSelector)) root = prose;
      else if (articles.length === 1 && !articles[0].closest(noiseSelector)) root = articles[0];
    }
    return { root, blocks: [], text: '', noiseSelector, title: cleanText(document.title || 'Untitled page') };
  }
})();
