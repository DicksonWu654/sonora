const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { backendHeader, build, fingerprintAssets } = require('./narration/identity');

const root = path.resolve(__dirname, '..');
const serverPath = path.join(root, 'server.js');
const LOOPBACK = '127.0.0.1';
const DEFAULT_PORT = 8787;
const DEFAULT_BACKEND_PORT = 8788;
const BACKEND_START_MS = 15000;
const startupTimeout = () => Object.assign(new Error('Sonora server did not start within 15 seconds. Check the launcher log.'), { code: 'SONORA_BACKEND_TIMEOUT' });
const DEFAULT_IDLE_MS = 60 * 60 * 1000;
const DEFAULT_ACTIVE_JOB_CHECK_MS = 30 * 1000;
const ACTIVE_JOB_STATES = new Set(['queued', 'rendering', 'encoding']);

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(data);
}

function createSupervisor(options = {}) {
  const host = options.host || LOOPBACK;
  const port = options.port ?? positiveInteger(process.env.PORT, DEFAULT_PORT);
  const backendPort = options.backendPort ?? positiveInteger(process.env.SONORA_BACKEND_PORT, DEFAULT_BACKEND_PORT);
  const idleMs = options.idleMs ?? positiveInteger(process.env.SONORA_IDLE_MS, DEFAULT_IDLE_MS);
  const activeJobCheckMs = options.activeJobCheckMs ?? positiveInteger(process.env.SONORA_ACTIVE_JOB_CHECK_MS, DEFAULT_ACTIVE_JOB_CHECK_MS);
  if (backendPort === port) throw new Error('SONORA_BACKEND_PORT must differ from PORT.');
  const spawnBackend = () => spawn(process.execPath, [serverPath], {
    cwd: root,
    env: { ...process.env, PORT: String(backendPort) },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc']
  });
  const needsFreePort = reason => Object.assign(new Error(
    `Sonora backend port ${LOOPBACK}:${backendPort} is in use by ${reason}. Stop that process or change SONORA_BACKEND_PORT.`
  ), { code: 'SONORA_BACKEND_CONFLICT' });

  let server = null;
  let backend = null;
  let startPromise = null;
  let stoppingPromise = null;
  let idleTimer = null;
  let lastActivityAt = Date.now();
  let activeRequests = 0;
  let closed = false;

  function scheduleIdleCheck(delay = Math.max(1000, idleMs - (Date.now() - lastActivityAt))) {
    clearTimeout(idleTimer);
    if (!backend || backend.instance || closed) return;
    idleTimer = setTimeout(checkIdle, Math.max(1, delay));
    idleTimer.unref?.();
  }

  function markActivity() {
    lastActivityAt = Date.now();
    scheduleIdleCheck();
  }

  function waitForBackend(child, signal) {
    return new Promise((resolve, reject) => {
      const onTimeout = () => finish(startupTimeout());
      const onExit = () => finish(new Error('Sonora server stopped while starting.'));
      const onError = error => finish(error);
      const onMessage = message => {
        if (message?.type === 'sonora-listening' && message.port === backendPort) finish();
        if (message?.type === 'sonora-listen-error') finish(Object.assign(new Error(message.message), { code: message.code }));
      };
      function finish(error) {
        signal.removeEventListener('abort', onTimeout);
        child.off('exit', onExit);
        child.off('error', onError);
        child.off('message', onMessage);
        error ? reject(error) : resolve();
      }
      child.once('exit', onExit);
      child.once('error', onError);
      child.on('message', onMessage);
      signal.addEventListener('abort', onTimeout, { once: true });
      if (signal.aborted) onTimeout();
    });
  }

  async function adoptBackend(signal) {
    let status;
    try {
      status = await requestJson('/api/narration/status', 2500, signal);
    } catch (error) {
      if (signal.aborted) throw startupTimeout();
      if (error.code === 'ECONNREFUSED') return false;
      throw needsFreePort('an unverified service');
    }
    const identity = status?.backend;
    if (identity?.build !== build) {
      throw needsFreePort('an incompatible build');
    }
    if (status.ready !== true || status.state !== 'ready') {
      const reason = status.state === 'not-installed' ? 'a Sonora backend without installed voice assets' : 'a Sonora backend that is still warming up or failed to start';
      throw needsFreePort(reason);
    }
    const assets = await fingerprintAssets(signal).catch(() => null);
    if (signal.aborted) throw startupTimeout();
    if (typeof identity.instance !== 'string' || !identity.instance || !assets || identity.assets !== assets) throw needsFreePort('a Sonora backend with different voice assets or configuration');
    if (closed) return false;
    backend = { instance: identity.instance };
    console.log(`Sonora supervisor adopted the existing voice server on ${LOOPBACK}:${backendPort}.`);
    return true;
  }

  async function startBackend() {
    const signal = AbortSignal.timeout(BACKEND_START_MS);
    if (await adoptBackend(signal)) return;
    if (closed) throw new Error('Sonora supervisor is closing.');
    const child = spawnBackend();
    backend = child;
    child.once('exit', () => {
      if (backend === child) {
        backend = null;
        scheduleIdleCheck();
      }
    });
    try {
      await waitForBackend(child, signal);
    } catch (error) {
      if (backend === child) backend = null;
      child.kill();
      if (error.code === 'EADDRINUSE' && await adoptBackend(signal)) return;
      throw error;
    }
  }

  async function ensureBackend() {
    if (stoppingPromise) await stoppingPromise;
    if (startPromise) return startPromise;
    if (backend) return;
    startPromise = startBackend().finally(() => { startPromise = null; });
    return startPromise;
  }

  function requestJson(pathname, timeout = 5000, signal) {
    return new Promise((resolve, reject) => {
      const request = http.get({ host: LOOPBACK, port: backendPort, path: pathname, signal, headers: { host: `${LOOPBACK}:${backendPort}` } }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`Sonora server returned ${response.statusCode}.`));
            return;
          }
          try { resolve(JSON.parse(body)); }
          catch { reject(new Error('Sonora server returned invalid JSON.')); }
        });
      });
      const deadline = setTimeout(() => request.destroy(new Error('Sonora server did not respond.')), timeout);
      request.once('close', () => clearTimeout(deadline));
      request.on('error', reject);
    });
  }

  async function hasActiveJobs() {
    try {
      const data = await requestJson('/api/books');
      return Array.isArray(data.jobs) && data.jobs.some(job => ACTIVE_JOB_STATES.has(job?.state));
    } catch (error) {
      console.error(`Sonora idle check: ${error.message}`);
      return true;
    }
  }

  async function stopBackend() {
    if (stoppingPromise) return stoppingPromise;
    const child = backend;
    if (!child) return;
    backend = null;
    clearTimeout(idleTimer);
    if (child.instance) return;
    stoppingPromise = new Promise(resolve => {
      let timer;
      const finish = () => {
        clearTimeout(timer);
        child.off?.('exit', finish);
        resolve();
      };
      child.once?.('exit', finish);
      try { child.kill('SIGTERM'); }
      catch { finish(); return; }
      timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish();
      }, 3000);
      timer.unref?.();
    }).finally(() => {
      stoppingPromise = null;
    });
    return stoppingPromise;
  }

  async function checkIdle() {
    idleTimer = null;
    if (!backend || backend.instance || closed) return;
    if (activeRequests > 0 || Date.now() - lastActivityAt < idleMs) {
      scheduleIdleCheck();
      return;
    }
    if (await hasActiveJobs()) {
      scheduleIdleCheck(activeJobCheckMs);
      return;
    }
    if (activeRequests === 0 && Date.now() - lastActivityAt >= idleMs) await stopBackend();
    else scheduleIdleCheck();
  }

  function forward(req, res) {
    return new Promise(resolve => {
      const target = backend;
      const headers = { ...req.headers, host: req.headers.host || `${host}:${port}` };
      delete headers[backendHeader];
      if (target?.instance) headers[backendHeader] = target.instance;
      const finish = () => {
        res.off('close', disconnect);
        req.off('aborted', disconnect);
        resolve();
      };
      const disconnect = () => {
        if (!res.writableEnded) request.destroy();
        finish();
      };
      const request = http.request({ host: LOOPBACK, port: backendPort, method: req.method, path: req.url, headers }, response => {
        if (target?.instance && response.headers[backendHeader] !== target.instance) {
          if (backend === target) backend = null;
          response.destroy();
          if (!res.destroyed) json(res, 503, { error: 'The adopted Sonora backend changed or is no longer ready. Retry to check the backend port.' });
          finish();
          return;
        }
        delete response.headers[backendHeader];
        res.writeHead(response.statusCode || 502, response.headers);
        response.pipe(res);
        response.on('end', finish);
        response.on('error', () => { res.destroy(); finish(); });
      });
      request.on('error', error => {
        if (backend === target && target?.instance && ['ECONNREFUSED', 'ECONNRESET'].includes(error.code)) backend = null;
        if (!res.destroyed) {
          if (!res.headersSent) json(res, 503, { error: 'Sonora is starting. Try again in a moment.' });
          else res.destroy();
          console.error(`Sonora proxy: ${error.message}`);
        }
        finish();
      });
      res.on('close', disconnect);
      req.on('aborted', disconnect);
      if (res.destroyed) { disconnect(); return; }
      req.pipe(request);
    });
  }

  async function handle(req, res) {
    const passive = req.method === 'GET' && req.url.split('?')[0] === '/api/books';
    if (passive && (!backend || stoppingPromise)) {
      req.resume();
      json(res, 503, { error: 'The voice server is idle. Start listening or reload to wake it.' });
      return;
    }
    activeRequests++;
    if (!passive) markActivity();
    try {
      await ensureBackend();
      if (!backend) throw new Error('Sonora server stopped while starting.');
      await forward(req, res);
    } catch (error) {
      req.resume();
      if (!res.headersSent) json(res, 503, { error: ['SONORA_BACKEND_CONFLICT', 'SONORA_BACKEND_TIMEOUT'].includes(error.code) ? error.message : 'Sonora is starting. Try again in a moment.' });
      console.error(`Sonora supervisor: ${error.message}`);
    } finally {
      activeRequests--;
      if (!passive || !idleTimer) scheduleIdleCheck();
    }
  }

  async function listen() {
    if (server) return server.address();
    server = http.createServer(handle);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    return server.address();
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    await startPromise?.catch(() => {});
    await stopBackend();
    if (server) await new Promise(resolve => server.close(resolve));
    server = null;
  }

  return { listen, close, ensureBackend, stopBackend, address: () => server?.address(), state: () => ({ activeRequests, backendRunning: Boolean(backend), lastActivityAt, idleMs }) };
}

if (require.main === module) {
  const supervisor = createSupervisor();
  supervisor.listen().then(address => {
    console.log(`Sonora supervisor listening at http://${address.address}:${address.port} (server starts on demand; idle timeout ${Math.round(supervisor.state().idleMs / 60000)} minutes)`);
  }).catch(error => {
    console.error(`Sonora supervisor: ${error.message}`);
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    supervisor.close().then(() => process.exit(0));
  });
}

module.exports = { createSupervisor, DEFAULT_IDLE_MS };
