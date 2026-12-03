'use strict';

const { app, BrowserWindow, ipcMain, dialog, clipboard, Tray, Menu, shell, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Constants / state
// ---------------------------------------------------------------------------

const APP_DIR = __dirname;
const USER_DIR = app.getPath('userData');
const DATA_FILE = path.join(USER_DIR, 'apfk.json');
const CORE_DIR = path.join(USER_DIR, 'core');
const RUNTIME_DIR = path.join(USER_DIR, 'runtime');
const CONFIG_FILE = path.join(RUNTIME_DIR, 'config.json');
const PROXY_SCRIPT = path.join(APP_DIR, 'scripts', 'proxy.ps1');
const API_PORT = 10085;

const DEFAULT_SETTINGS = {
  corePath: '',
  socksPort: 10808,
  httpPort: 10809,
  systemProxy: true,
  bypassLocal: true,
  autoConnect: false,
  launchAtLogin: false,
  closeToTray: false,
  accent: 'violet',
  theme: 'classic',
  themeFx: true
};

const THEME_NAMES = ['classic', 'autumn', 'winter', 'newyear', 'halloween', 'spring', 'summer', 'valentine'];
const ACCENT_NAMES = ['violet', 'cyan', 'green', 'orange', 'pink', 'gold'];

let state = {
  settings: { ...DEFAULT_SETTINGS },
  profiles: [],
  subscriptions: [],
  activeId: null
};

let mainWindow = null;
let tray = null;
let isQuitting = false;

let xrayProc = null;
let xrayStatus = 'stopped'; // stopped | starting | running | stopping
let xraySince = null;
let xrayKilling = false;
let lastError = '';
let systemProxySet = false;
let statsTimer = null;
let statsBusy = false;
let traffic = { up: 0, down: 0 };

const logs = [];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    state = {
      settings: { ...DEFAULT_SETTINGS, ...(raw.settings || {}) },
      profiles: Array.isArray(raw.profiles) ? raw.profiles : [],
      subscriptions: Array.isArray(raw.subscriptions) ? raw.subscriptions : [],
      activeId: raw.activeId || null
    };
  } catch {
    /* first run */
  }
  if (state.activeId && !state.profiles.some((p) => p.id === state.activeId)) {
    state.activeId = state.profiles[0] ? state.profiles[0].id : null;
  }
}

function saveState() {
  fs.mkdirSync(USER_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}

function logLine(level, text) {
  const line = { t: Date.now(), level, text: String(text).replace(/\r$/, '') };
  if (!line.text) return;
  logs.push(line);
  while (logs.length > 600) logs.shift();
  send('xray:log', line);
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function buildState() {
  return {
    version: app.getVersion(),
    settings: state.settings,
    profiles: state.profiles,
    subscriptions: state.subscriptions,
    activeId: state.activeId,
    status: xrayStatus,
    since: xraySince,
    error: lastError,
    proxyOn: systemProxySet,
    core: coreInfo(),
    apiPort: API_PORT
  };
}

function broadcastState() {
  send('state:changed', buildState());
}

function setStatus(next, error = '') {
  xrayStatus = next;
  xraySince = next === 'running' ? Date.now() : null;
  lastError = error;
  updateTray();
  broadcastState();
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const data = await fn(...args);
      return { ok: true, data };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      return { ok: false, error: msg };
    }
  });
}

function uid() {
  return crypto.randomBytes(8).toString('hex');
}

function coreInfo() {
  const p = resolveCorePath();
  return { present: !!p, path: p };
}

function candidateCorePaths() {
  const list = [];
  if (state.settings.corePath) list.push(state.settings.corePath);
  list.push(path.join(APP_DIR, 'core', 'xray.exe'));
  list.push(path.join(USER_DIR, 'core', 'xray.exe'));
  list.push(path.join(process.resourcesPath || APP_DIR, 'core', 'xray.exe'));
  return [...new Set(list)];
}

function resolveCorePath() {
  for (const p of candidateCorePaths()) {
    try {
      if (p && fs.statSync(p).isFile()) return p;
    } catch {
      /* skip */
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// URI parsing
// ---------------------------------------------------------------------------

function b64decode(s) {
  return Buffer.from(
    String(s)
      .replace(/\s+/g, '')
      .replace(/-/g, '+')
      .replace(/_/g, '/'),
    'base64'
  ).toString('utf8');
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return String(value);
  }
}

function splitHostPort(value) {
  let v = String(value || '').trim();
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    const host = v.slice(1, end);
    const port = v.slice(end + 2);
    return { host, port: Number(port) || 0 };
  }
  const i = v.lastIndexOf(':');
  if (i < 0) return { host: v, port: 0 };
  return { host: v.slice(0, i), port: Number(v.slice(i + 1)) || 0 };
}

function cleanHost(h) {
  return String(h || '').replace(/^\[|\]$/g, '').trim();
}

function decodeName(hash) {
  if (!hash) return '';
  try {
    return decodeURIComponent(hash.replace(/^#/, ''));
  } catch {
    return hash.replace(/^#/, '');
  }
}

function streamSettings(p) {
  const s = {
    network: p.net || 'tcp',
    security: p.security === 'reality' ? 'reality' : p.security === 'tls' ? 'tls' : 'none'
  };

  if (s.network === 'tcp') {
    if (p.headerType === 'http') {
      s.tcpSettings = {
        header: {
          type: 'http',
          request: {
            path: [p.path || '/'],
            headers: p.host ? { Host: [p.host] } : {}
          }
        }
      };
    }
  } else if (s.network === 'ws') {
    s.wsSettings = { path: p.path || '/', headers: p.host ? { Host: p.host } : {} };
  } else if (s.network === 'grpc') {
    s.grpcSettings = { serviceName: p.path || '', multiMode: false };
  } else if (s.network === 'h2' || s.network === 'http') {
    s.network = 'h2';
    s.httpSettings = { path: p.path || '/', host: p.host ? [p.host] : [] };
  } else if (s.network === 'httpupgrade') {
    s.httpupgradeSettings = { path: p.path || '/', host: p.host || '' };
  } else if (s.network === 'xhttp') {
    s.xhttpSettings = { path: p.path || '/', host: p.host || '' };
  } else if (s.network === 'kcp') {
    s.kcpSettings = { header: { type: p.headerType || 'none' }, seed: p.seed || '' };
  } else if (s.network === 'quic') {
    s.quicSettings = {
      security: p.quicSecurity || 'none',
      key: p.quicKey || '',
      header: { type: p.headerType || 'none' }
    };
  }

  if (s.security === 'tls') {
    s.tlsSettings = {
      serverName: p.sni || p.server || '',
      allowInsecure: !!p.insecure,
      fingerprint: p.fp || 'chrome'
    };
    if (p.alpn) s.tlsSettings.alpn = p.alpn.split(',').map((x) => x.trim()).filter(Boolean);
  } else if (s.security === 'reality') {
    if (!p.pbk) throw new Error('В ссылке Reality нет public key (pbk)');
    s.realitySettings = {
      serverName: p.sni || p.server || '',
      fingerprint: p.fp || 'chrome',
      publicKey: p.pbk,
      shortId: p.sid || '',
      spiderX: '/'
    };
  }

  return s;
}

function parseQuery(uri) {
  const qIndex = uri.indexOf('?');
  const hIndex = uri.indexOf('#');
  const start = qIndex >= 0 ? qIndex + 1 : -1;
  const end = hIndex >= 0 ? hIndex : uri.length;
  if (start < 0 || start > end) return new URLSearchParams('');
  return new URLSearchParams(uri.slice(start, end));
}

function parseUri(uri) {
  const raw = String(uri || '').trim();
  if (!raw) return null;

  if (/^vmess:\/\//i.test(raw)) return parseVmess(raw);
  if (/^ss:\/\//i.test(raw)) return parseShadowsocks(raw);

  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const scheme = u.protocol.replace(':', '').toLowerCase();
  if (!['vless', 'trojan', 'socks', 'http', 'https'].includes(scheme)) return null;

  const q = parseQuery(raw);
  const host = cleanHost(u.hostname);
  if (!host) return null;

  const defaultPort = scheme === 'https' ? 443 : scheme === 'http' ? 80 : 1080;
  const p = {
    server: host,
    port: Number(u.port) || defaultPort,
    net: q.get('type') || 'tcp',
    security: q.get('security') || (scheme === 'trojan' || scheme === 'https' ? 'tls' : 'none'),
    sni: q.get('sni') || q.get('peer') || '',
    host: q.get('host') || '',
    path: q.get('path') || q.get('serviceName') || '',
    flow: q.get('flow') || '',
    fp: q.get('fp') || '',
    pbk: q.get('pbk') || '',
    sid: q.get('sid') || '',
    spx: q.get('spx') || '',
    alpn: q.get('alpn') || '',
    headerType: q.get('headerType') || '',
    seed: q.get('seed') || '',
    quicSecurity: q.get('quicSecurity') || '',
    quicKey: q.get('key') || '',
    insecure: q.get('allowInsecure') === '1' || q.get('insecure') === '1'
  };

  let profile;
  if (scheme === 'vless') {
    const id = safeDecode(u.username || '');
    if (!id) return null;
    profile = {
      protocol: 'vless',
      host,
      port: p.port || 443,
      name: decodeName(u.hash) || `${host}:${p.port || 443}`,
      link: raw,
      vless: { id, flow: p.flow, params: p }
    };
  } else if (scheme === 'trojan') {
    const password = safeDecode(u.username || '');
    if (!password) return null;
    profile = {
      protocol: 'trojan',
      host,
      port: p.port || 443,
      name: decodeName(u.hash) || `${host}:${p.port || 443}`,
      link: raw,
      trojan: { password, params: p }
    };
  } else {
    const username = safeDecode(u.username || '');
    const password = safeDecode(u.password || '');
    profile = {
      protocol: scheme === 'https' || scheme === 'http' ? 'http' : 'socks',
      host,
      port: p.port || 1080,
      name: decodeName(u.hash) || `${host}:${p.port || 1080}`,
      link: raw,
      auth: { username, password }
    };
  }
  return normalizeProfile(profile);
}

function parseVmess(raw) {
  const body = raw.slice(8).split('#')[0].split('?')[0];
  let j;
  try {
    j = JSON.parse(b64decode(body));
  } catch {
    return null;
  }
  if (!j || !j.add || !j.id) return null;
  const port = Number(j.port) || 443;
  const net = String(j.net || 'tcp').toLowerCase();
  const params = {
    server: cleanHost(j.add),
    port,
    net,
    security: j.tls === 'tls' || j.tls === 'reality' ? j.tls : 'none',
    sni: j.sni || '',
    host: j.host || '',
    path: j.path || '',
    flow: '',
    fp: j.fp || '',
    pbk: j.pbk || '',
    sid: j.sid || '',
    alpn: j.alpn || '',
    headerType: j.type || '',
    seed: j.seed || '',
    quicSecurity: '',
    quicKey: '',
    insecure: false
  };
  if (j.tls === 'reality' && !params.pbk) return null;
  return normalizeProfile({
    protocol: 'vmess',
    host: cleanHost(j.add),
    port,
    name: j.ps || `${j.add}:${port}`,
    link: raw,
    vmess: {
      id: j.id,
      alterId: Number(j.aid) || 0,
      cipher: j.scy || 'auto',
      params
    }
  });
}

function parseShadowsocks(raw) {
  let rest = raw.slice(5);
  const hashIdx = rest.indexOf('#');
  const name = hashIdx >= 0 ? decodeName(rest.slice(hashIdx)) : '';
  if (hashIdx >= 0) rest = rest.slice(0, hashIdx);

  const qIdx = rest.indexOf('?');
  const query = qIdx >= 0 ? new URLSearchParams(rest.slice(qIdx + 1)) : new URLSearchParams();
  if (qIdx >= 0) rest = rest.slice(0, qIdx);

  let method = '';
  let password = '';
  let host = '';
  let port = 0;

  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const userinfo = rest.slice(0, at);
    const hostport = rest.slice(at + 1).replace(/\/+$/, '');
    let decoded;
    if (/^[A-Za-z0-9+/=]+$/.test(userinfo)) {
      try {
        decoded = b64decode(userinfo);
      } catch {
        decoded = '';
      }
    }
    if (!decoded || !decoded.includes(':')) {
      try {
        decoded = decodeURIComponent(userinfo);
      } catch {
        decoded = userinfo;
      }
    }
    const ci = decoded.indexOf(':');
    method = decoded.slice(0, ci);
    password = decoded.slice(ci + 1);
    const hp = splitHostPort(hostport);
    host = cleanHost(hp.host);
    port = hp.port;
  } else {
    let decoded;
    try {
      decoded = b64decode(rest);
    } catch {
      return null;
    }
    const at2 = decoded.lastIndexOf('@');
    if (at2 < 0) return null;
    const cred = decoded.slice(0, at2);
    const ci = cred.indexOf(':');
    method = cred.slice(0, ci);
    password = cred.slice(ci + 1);
    const hp = splitHostPort(decoded.slice(at2 + 1).replace(/\/+$/, ''));
    host = cleanHost(hp.host);
    port = hp.port;
  }

  if (!method || !host || !port) return null;
  if (query.get('plugin')) {
    throw new Error('Shadowsocks-плагины (obfs, v2ray-plugin) не поддерживаются');
  }

  return normalizeProfile({
    protocol: 'ss',
    host,
    port,
    name: name || `${host}:${port}`,
    link: raw,
    ss: { method, password }
  });
}

function normalizeProfile(p) {
  return {
    id: uid(),
    name: p.name || `${p.host}:${p.port}`,
    protocol: p.protocol,
    host: p.host,
    port: p.port,
    link: p.link,
    addedAt: Date.now(),
    ...(p.vless ? { vless: p.vless } : {}),
    ...(p.vmess ? { vmess: p.vmess } : {}),
    ...(p.trojan ? { trojan: p.trojan } : {}),
    ...(p.ss ? { ss: p.ss } : {}),
    ...(p.auth ? { auth: p.auth } : {})
  };
}

function outboundFor(profile) {
  const parsed = parseUri(profile.link);
  if (!parsed) throw new Error('Не удалось разобрать ссылку профиля');

  if (parsed.protocol === 'vless') {
    return {
      tag: 'proxy',
      protocol: 'vless',
      settings: {
        vnext: [
          {
            address: parsed.host,
            port: parsed.port,
            users: [
              {
                id: parsed.vless.id,
                encryption: 'none',
                ...(parsed.vless.flow ? { flow: parsed.vless.flow } : {})
              }
            ]
          }
        ]
      },
      streamSettings: streamSettings(parsed.vless.params)
    };
  }

  if (parsed.protocol === 'vmess') {
    return {
      tag: 'proxy',
      protocol: 'vmess',
      settings: {
        vnext: [
          {
            address: parsed.host,
            port: parsed.port,
            users: [
              {
                id: parsed.vmess.id,
                alterId: parsed.vmess.alterId,
                security: parsed.vmess.cipher
              }
            ]
          }
        ]
      },
      streamSettings: streamSettings(parsed.vmess.params)
    };
  }

  if (parsed.protocol === 'trojan') {
    return {
      tag: 'proxy',
      protocol: 'trojan',
      settings: {
        servers: [
          { address: parsed.host, port: parsed.port, password: parsed.trojan.password }
        ]
      },
      streamSettings: streamSettings(parsed.trojan.params)
    };
  }

  if (parsed.protocol === 'ss') {
    return {
      tag: 'proxy',
      protocol: 'shadowsocks',
      settings: {
        servers: [
          {
            address: parsed.host,
            port: parsed.port,
            method: parsed.ss.method,
            password: parsed.ss.password
          }
        ]
      }
    };
  }

  if (parsed.protocol === 'socks' || parsed.protocol === 'http') {
    const user = parsed.auth && parsed.auth.username;
    const pass = parsed.auth && parsed.auth.password;
    return {
      tag: 'proxy',
      protocol: parsed.protocol,
      settings: {
        servers: [
          {
            address: parsed.host,
            port: parsed.port,
            ...(user ? { users: [{ user, pass }] } : {})
          }
        ]
      }
    };
  }

  throw new Error('Неизвестный протокол: ' + parsed.protocol);
}

// ---------------------------------------------------------------------------
// Xray config + process
// ---------------------------------------------------------------------------

function buildConfig(profile) {
  const s = state.settings;
  const proxy = outboundFor(profile);
  const routing = {
    domainStrategy: 'AsIs',
    rules: [
      { type: 'field', inboundTag: ['api'], outboundTag: 'api' },
      ...(s.bypassLocal
        ? [
            {
              type: 'field',
              ip: [
                '10.0.0.0/8',
                '172.16.0.0/12',
                '192.168.0.0/16',
                '127.0.0.0/8',
                '169.254.0.0/16',
                'fc00::/7',
                'fe80::/10',
                '::1/128'
              ],
              outboundTag: 'direct'
            }
          ]
        : []),
      { type: 'field', network: 'tcp,udp', outboundTag: 'proxy' }
    ]
  };

  return {
    log: { loglevel: 'warning', access: 'none' },
    stats: {},
    api: { tag: 'api', services: ['StatsService'] },
    policy: {
      system: { statsInboundUplink: true, statsInboundDownlink: true }
    },
    dns: {
      servers: ['1.1.1.1', '8.8.8.8'],
      queryStrategy: 'UseIP'
    },
    inbounds: [
      {
        tag: 'socks',
        listen: '127.0.0.1',
        port: s.socksPort,
        protocol: 'socks',
        settings: { auth: 'noauth', udp: true },
        sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] }
      },
      {
        tag: 'http',
        listen: '127.0.0.1',
        port: s.httpPort,
        protocol: 'http',
        settings: { allowTransparent: false }
      },
      {
        tag: 'api',
        listen: '127.0.0.1',
        port: API_PORT,
        protocol: 'dokodemo-door',
        settings: { address: '127.0.0.1' }
      }
    ],
    outbounds: [
      proxy,
      { tag: 'direct', protocol: 'freedom' },
      { tag: 'block', protocol: 'blackhole' }
    ],
    routing
  };
}

function waitPort(port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    const attempt = () => {
      if (done) return;
      if (!xrayProc) return finish(false);
      if (Date.now() - started > timeoutMs) return finish(false);
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.setTimeout(400);
      socket.once('connect', () => {
        socket.destroy();
        finish(true);
      });
      socket.once('timeout', () => {
        socket.destroy();
        setTimeout(attempt, 150);
      });
      socket.once('error', () => {
        socket.destroy();
        setTimeout(attempt, 150);
      });
    };
    attempt();
  });
}

function waitExit(proc, timeoutMs) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) return resolve(true);
    let done = false;
    const t = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(false);
      }
    }, timeoutMs);
    proc.once('exit', () => {
      if (!done) {
        done = true;
        clearTimeout(t);
        resolve(true);
      }
    });
  });
}

async function startXray() {
  if (xrayStatus === 'running') return buildState();
  if (xrayStatus === 'starting') throw new Error('Подключение уже идёт');

  const profile = state.profiles.find((p) => p.id === state.activeId);
  if (!profile) throw new Error('Сначала выберите сервер');

  const core = resolveCorePath();
  if (!core) throw new Error('Ядро Xray не найдено. Откройте «Настройки» и скачайте ядро.');

  lastError = '';
  setStatus('starting');

  let config;
  try {
    config = buildConfig(profile);
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
  } catch (err) {
    setStatus('stopped', err.message);
    throw err;
  }

  xrayKilling = false;
  logLine('app', `Запуск ядра: ${core}`);
  logLine('app', `Сервер: ${profile.name} (${profile.host}:${profile.port})`);

  try {
    xrayProc = spawn(core, ['-c', CONFIG_FILE], {
      windowsHide: true,
      cwd: path.dirname(core),
      env: { ...process.env }
    });
  } catch (err) {
    setStatus('stopped', 'Не удалось запустить ядро: ' + err.message);
    throw err;
  }

  xrayProc.stdout.on('data', (d) => String(d).split('\n').forEach((l) => l.trim() && logLine('out', l)));
  xrayProc.stderr.on('data', (d) => String(d).split('\n').forEach((l) => l.trim() && logLine('err', l)));
  xrayProc.on('error', (err) => logLine('err', err.message));
  xrayProc.on('exit', async (code) => {
    const expected = xrayKilling;
    xrayProc = null;
    stopStatsPolling();
    traffic = { up: 0, down: 0 };
    if (expected) return; // stopXray() finishes cleanup and status
    if (systemProxySet) {
      try {
        await disableSystemProxy();
      } catch {
        /* ignore */
      }
    }
    setStatus('stopped', `Ядро завершилось с кодом ${code}`);
    logLine('err', `Ядро неожиданно завершилось (код ${code})`);
  });

  const ready = await waitPort(state.settings.socksPort, 10000);
  if (!ready || !xrayProc) {
    await stopXray();
    const msg = lastError || 'Ядро Xray не запустилось. Проверьте лог.';
    setStatus('stopped', msg);
    throw new Error(msg);
  }

  traffic = { up: 0, down: 0 };
  setStatus('running');
  startStatsPolling();

  if (state.settings.systemProxy) {
    try {
      await enableSystemProxy();
    } catch (err) {
      logLine('err', 'Системный прокси: ' + err.message);
    }
    if (!xrayProc) {
      try {
        await disableSystemProxy();
      } catch {
        /* ignore */
      }
    }
  }

  return buildState();
}

async function stopXray() {
  stopStatsPolling();
  const proc = xrayProc;
  if (proc) {
    xrayKilling = true;
    setStatus('stopping');
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
    const exited = await waitExit(proc, 4000);
    if (!exited) {
      try {
        spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
      } catch {
        /* ignore */
      }
    }
    xrayProc = null;
  }
  if (systemProxySet) {
    try {
      await disableSystemProxy();
    } catch (err) {
      logLine('err', 'Сброс системного прокси: ' + err.message);
    }
  }
  traffic = { up: 0, down: 0 };
  if (xrayStatus !== 'stopped') setStatus('stopped');
  else broadcastState();
  return buildState();
}

// ---------------------------------------------------------------------------
// System proxy (WinINET)
// ---------------------------------------------------------------------------

function runProxyScript(action) {
  return new Promise((resolve, reject) => {
    const ps = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        PROXY_SCRIPT,
        '-Action',
        action,
        '-Port',
        String(state.settings.httpPort),
        '-Override',
        state.settings.bypassLocal ? '<local>;localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*' : 'localhost'
      ],
      { windowsHide: true }
    );
    let err = '';
    ps.stderr.on('data', (d) => (err += d));
    ps.on('error', reject);
    ps.on('exit', (code) => {
      if (code === 0) resolve(true);
      else reject(new Error(err.trim() || `proxy.ps1 exited with ${code}`));
    });
  });
}

async function enableSystemProxy() {
  await runProxyScript('enable');
  systemProxySet = true;
  logLine('app', `Системный прокси включён: 127.0.0.1:${state.settings.httpPort}`);
  broadcastState();
}

async function disableSystemProxy() {
  await runProxyScript('disable');
  systemProxySet = false;
  logLine('app', 'Системный прокси выключен');
  broadcastState();
}

function disableSystemProxySync() {
  try {
    spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        PROXY_SCRIPT,
        '-Action',
        'disable'
      ],
      { windowsHide: true, timeout: 5000 }
    );
  } catch {
    /* ignore */
  }
  systemProxySet = false;
}

// ---------------------------------------------------------------------------
// Traffic stats via xray api statsquery
// ---------------------------------------------------------------------------

function startStatsPolling() {
  stopStatsPolling();
  statsTimer = setInterval(pollStats, 2000);
}

function stopStatsPolling() {
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
}

async function pollStats() {
  if (statsBusy || !xrayProc) return;
  const core = resolveCorePath();
  if (!core) return;
  statsBusy = true;
  try {
    const out = await new Promise((resolve, reject) => {
      const ps = spawn(
        core,
        ['api', 'statsquery', `--server=127.0.0.1:${API_PORT}`, '-pattern', 'inbound>>>'],
        { windowsHide: true, cwd: path.dirname(core) }
      );
      let data = '';
      let err = '';
      ps.stdout.on('data', (d) => (data += d));
      ps.stderr.on('data', (d) => (err += d));
      ps.on('error', reject);
      ps.on('exit', (code) => (code === 0 ? resolve(data) : reject(new Error(err || `code ${code}`))));
      setTimeout(() => {
        try {
          ps.kill();
        } catch {
          /* ignore */
        }
      }, 4000);
    });
    const j = JSON.parse(out);
    let up = 0;
    let down = 0;
    for (const item of j.stat || []) {
      if (!item.name || !item.name.startsWith('inbound>>>')) continue;
      const tag = item.name.split('>>>')[1];
      if (tag === 'api') continue;
      const v = Number(item.value) || 0;
      if (/uplink/.test(item.name)) up += v;
      else if (/downlink/.test(item.name)) down += v;
    }
    traffic = { up, down };
    send('xray:traffic', traffic);
  } catch {
    /* stats unavailable on old cores - keep last values */
  } finally {
    statsBusy = false;
  }
}

// ---------------------------------------------------------------------------
// Latency helpers
// ---------------------------------------------------------------------------

function tcpPing(host, port, timeoutMs = 3500) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const s = net.connect({ host: cleanHost(host), port: Number(port) });
    s.setTimeout(timeoutMs);
    s.once('connect', () => {
      done(Date.now() - started);
      s.destroy();
    });
    s.once('timeout', () => {
      done(null);
      s.destroy();
    });
    s.once('error', () => {
      done(null);
      s.destroy();
    });
  });
}

function socksProbe(host = 'www.gstatic.com', port = 80, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const started = Date.now();
    let phase = 0;
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const s = net.connect({ host: '127.0.0.1', port: state.settings.socksPort });
    s.setTimeout(timeoutMs);

    s.once('connect', () => {
      s.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    s.on('data', (buf) => {
      if (phase === 0) {
        if (buf[0] !== 0x05) return done(null);
        phase = 1;
        const target = Buffer.from(host);
        const req = Buffer.alloc(7 + target.length);
        req[0] = 0x05;
        req[1] = 0x01;
        req[2] = 0x00;
        req[3] = 0x03;
        req[4] = target.length;
        target.copy(req, 5);
        req.writeUInt16BE(port, 5 + target.length);
        s.write(req);
      } else if (phase === 1) {
        if (buf[0] !== 0x05 || buf[1] !== 0x00) return done(null);
        done(Date.now() - started);
        s.destroy();
      }
    });
    s.once('timeout', () => {
      done(null);
      s.destroy();
    });
    s.once('error', () => {
      done(null);
      s.destroy();
    });
  });
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

function parseSubscriptionText(text) {
  let body = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!body) return [];

  if (!/:\/\//.test(body)) {
    try {
      const decoded = b64decode(body);
      if (/:\/\//.test(decoded)) body = decoded;
    } catch {
      /* not base64 */
    }
  }

  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out = [];
  for (const line of lines) {
    if (!/^(vless|vmess|trojan|ss|socks|http|https):\/\//i.test(line)) continue;
    try {
      const p = parseUri(line);
      if (p) out.push(p);
    } catch {
      /* skip bad line */
    }
  }
  return out;
}

async function fetchSubscription(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error('Ссылка подписки должна начинаться с http:// или https://');
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'APFK/1.0 (Xray client; Windows)',
      Accept: '*/*'
    },
    signal: AbortSignal.timeout(25000)
  });
  if (!res.ok) throw new Error(`Сервер подписки ответил ${res.status}`);
  const text = await res.text();
  const parsed = parseSubscriptionText(text);
  if (!parsed.length) throw new Error('В подписке не найдено поддерживаемых ссылок');
  return parsed;
}

function addParsedProfiles(parsedList, subId = '') {
  const existing = new Set(state.profiles.map((p) => p.link));
  let added = 0;
  for (const p of parsedList) {
    if (!p || existing.has(p.link)) continue;
    existing.add(p.link);
    state.profiles.push({ ...p, id: uid(), ...(subId ? { subId } : {}) });
    added++;
  }
  if (!state.activeId && state.profiles.length) {
    state.activeId = state.profiles[0].id;
  }
  return added;
}

// ---------------------------------------------------------------------------
// Core download
// ---------------------------------------------------------------------------

async function downloadCore() {
  fs.mkdirSync(CORE_DIR, { recursive: true });
  send('core:progress', { stage: 'meta', percent: 0 });
  const res = await fetch('https://api.github.com/repos/XTLS/Xray-core/releases/latest', {
    headers: { 'User-Agent': 'APFK/1.0', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30000)
  });
  if (!res.ok) throw new Error(`GitHub API: ${res.status}. Повторите позже или укажите xray.exe вручную.`);
  const release = await res.json();
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset =
    assets.find((a) => /^Xray-windows-64\.zip$/i.test(a.name)) ||
    assets.find((a) => /windows-64.*\.zip$/i.test(a.name)) ||
    assets.find((a) => /windows.*64.*\.zip$/i.test(a.name));
  if (!asset) throw new Error('В релизе не найден архив Xray для Windows x64');

  send('core:progress', { stage: 'download', percent: 0 });
  const fileRes = await fetch(asset.browser_download_url, {
    headers: { 'User-Agent': 'APFK/1.0' },
    signal: AbortSignal.timeout(180000)
  });
  if (!fileRes.ok) throw new Error(`Загрузка ядра: HTTP ${fileRes.status}`);
  const total = Number(fileRes.headers.get('content-length')) || 0;
  const chunks = [];
  let received = 0;
  if (fileRes.body) {
    const reader = fileRes.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      received += value.length;
      if (total) send('core:progress', { stage: 'download', percent: Math.round((received / total) * 100) });
    }
  } else {
    chunks.push(Buffer.from(await fileRes.arrayBuffer()));
  }
  const zipPath = path.join(USER_DIR, 'xray-download.zip');
  fs.writeFileSync(zipPath, Buffer.concat(chunks));

  send('core:progress', { stage: 'extract', percent: 100 });
  const tmpDir = path.join(USER_DIR, 'xray-extract');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const unzip = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'Expand-Archive -LiteralPath $env:APFK_ZIP -DestinationPath $env:APFK_OUT -Force'],
    { windowsHide: true, env: { ...process.env, APFK_ZIP: zipPath, APFK_OUT: tmpDir }, timeout: 120000 }
  );
  if (unzip.status !== 0) {
    throw new Error('Не удалось распаковать архив: ' + String(unzip.stderr || '').trim());
  }

  const found = findFileRecursive(tmpDir, 'xray.exe');
  if (!found) throw new Error('В архиве не найден xray.exe');
  fs.mkdirSync(CORE_DIR, { recursive: true });
  const dest = path.join(CORE_DIR, 'xray.exe');
  fs.copyFileSync(found, dest);

  const versionFile = findFileRecursive(tmpDir, 'version.txt');
  if (versionFile) fs.copyFileSync(versionFile, path.join(CORE_DIR, 'version.txt'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(zipPath, { force: true });
  send('core:progress', { stage: 'done', percent: 100 });
  logLine('app', `Ядро Xray установлено: ${dest} (${release.tag_name || 'latest'})`);
  broadcastState();
  return { path: dest, version: release.tag_name || '' };
}

function findFileRecursive(dir, name) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return '';
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return full;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const hit = findFileRecursive(path.join(dir, e.name), name);
      if (hit) return hit;
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc() {
  handle('state:get', () => buildState());

  handle('profile:add', ({ link, name }) => {
    const parsed = parseUri(link);
    if (!parsed) throw new Error('Не удалось разобрать ссылку. Поддерживаются vless, vmess, trojan, ss, socks, http.');
    if (name && String(name).trim()) parsed.name = String(name).trim();
    const added = addParsedProfiles([parsed]);
    if (!added) throw new Error('Этот сервер уже добавлен');
    saveState();
    broadcastState();
    return state.profiles[state.profiles.length - 1];
  });

  handle('profile:add-batch', ({ text }) => {
    const list = parseSubscriptionText(text);
    if (!list.length) throw new Error('Не найдено поддерживаемых ссылок');
    const added = addParsedProfiles(list);
    saveState();
    broadcastState();
    return { added, total: list.length };
  });

  handle('profile:delete', ({ id }) => {
    state.profiles = state.profiles.filter((p) => p.id !== id);
    if (state.activeId === id) state.activeId = state.profiles[0] ? state.profiles[0].id : null;
    if (!state.profiles.length) stopXray().catch(() => {});
    saveState();
    broadcastState();
    return true;
  });

  handle('profile:set-active', ({ id }) => {
    if (!state.profiles.some((p) => p.id === id)) throw new Error('Профиль не найден');
    state.activeId = id;
    saveState();
    broadcastState();
    return true;
  });

  handle('profile:rename', ({ id, name }) => {
    const p = state.profiles.find((x) => x.id === id);
    if (!p) throw new Error('Профиль не найден');
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Имя не может быть пустым');
    p.name = clean.slice(0, 80);
    saveState();
    broadcastState();
    return true;
  });

  handle('profile:ping', async ({ id }) => {
    const p = state.profiles.find((x) => x.id === id);
    if (!p) throw new Error('Профиль не найден');
    return tcpPing(p.host, p.port);
  });

  handle('profiles:ping-all', async () => {
    const result = {};
    const queue = [...state.profiles];
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      for (;;) {
        const p = queue.shift();
        if (!p) return;
        result[p.id] = await tcpPing(p.host, p.port, 3000);
      }
    });
    await Promise.all(workers);
    return result;
  });

  handle('sub:add', async ({ url, name }) => {
    const clean = String(url || '').trim();
    if (!clean) throw new Error('Укажите ссылку подписки');
    const parsed = await fetchSubscription(clean);
    const sub = {
      id: uid(),
      name: String(name || '').trim() || new URL(clean).hostname,
      url: clean,
      addedAt: Date.now(),
      updatedAt: Date.now(),
      count: 0
    };
    const added = addParsedProfiles(parsed, sub.id);
    sub.count = parsed.length;
    state.subscriptions.push(sub);
    saveState();
    broadcastState();
    return { added, total: parsed.length, sub };
  });

  handle('sub:refresh', async ({ id }) => {
    const sub = state.subscriptions.find((s) => s.id === id);
    if (!sub) throw new Error('Подписка не найдена');
    const previous = state.profiles.find((p) => p.id === state.activeId);
    const previousLink = previous ? previous.link : '';
    const parsed = await fetchSubscription(sub.url);
    state.profiles = state.profiles.filter((p) => p.subId !== id);
    const added = addParsedProfiles(parsed, id);
    if (previousLink) {
      const match = state.profiles.find((p) => p.link === previousLink && p.subId === id);
      if (match) state.activeId = match.id;
    }
    if (!state.profiles.some((p) => p.id === state.activeId)) {
      state.activeId = state.profiles[0] ? state.profiles[0].id : null;
    }
    sub.updatedAt = Date.now();
    sub.count = parsed.length;
    saveState();
    broadcastState();
    return { added };
  });

  handle('sub:delete', ({ id }) => {
    state.subscriptions = state.subscriptions.filter((s) => s.id !== id);
    const removedIds = new Set(state.profiles.filter((p) => p.subId === id).map((p) => p.id));
    state.profiles = state.profiles.filter((p) => p.subId !== id);
    if (removedIds.has(state.activeId)) state.activeId = state.profiles[0] ? state.profiles[0].id : null;
    saveState();
    broadcastState();
    return true;
  });

  handle('xray:start', () => startXray());
  handle('xray:stop', () => stopXray());

  handle('xray:logs', () => logs.slice(-300));

  handle('xray:clear-logs', () => {
    logs.length = 0;
    return true;
  });

  handle('xray:probe', async () => {
    if (xrayStatus !== 'running') throw new Error('Сначала подключитесь');
    return socksProbe();
  });

  handle('proxy:enable', async () => {
    await enableSystemProxy();
    return true;
  });

  handle('proxy:disable', async () => {
    await disableSystemProxy();
    return true;
  });

  handle('settings:save', async (patch) => {
    const prev = state.settings;
    const next = { ...state.settings, ...(patch || {}) };
    next.socksPort = clampPort(next.socksPort, 10808);
    next.httpPort = clampPort(next.httpPort, 10809);
    if (!THEME_NAMES.includes(next.theme)) next.theme = prev.theme || 'classic';
    if (!ACCENT_NAMES.includes(next.accent)) next.accent = prev.accent || 'violet';
    next.themeFx = next.themeFx !== false;
    if (next.socksPort === next.httpPort) throw new Error('Порты SOCKS и HTTP должны различаться');
    state.settings = next;
    saveState();
    applyLoginItem();

    if (xrayStatus === 'running' && next.systemProxy && !prev.systemProxy) {
      try {
        await enableSystemProxy();
      } catch (err) {
        state.settings = prev;
        saveState();
        broadcastState();
        logLine('err', 'Системный прокси: ' + err.message);
        throw err;
      }
    } else if (xrayStatus === 'running' && !next.systemProxy && prev.systemProxy) {
      try {
        await disableSystemProxy();
      } catch (err) {
        state.settings = prev;
        saveState();
        broadcastState();
        logLine('err', 'Сброс системного прокси: ' + err.message);
        throw err;
      }
    }

    broadcastState();
    return state.settings;
  });

  handle('core:download', () => downloadCore());

  handle('core:locate', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Укажите xray.exe',
      properties: ['openFile'],
      filters: [{ name: 'Xray core', extensions: ['exe'] }]
    });
    if (r.canceled || !r.filePaths[0]) return { canceled: true };
    const p = r.filePaths[0];
    if (path.basename(p).toLowerCase() !== 'xray.exe') throw new Error('Выберите именно xray.exe');
    state.settings.corePath = p;
    saveState();
    broadcastState();
    return { path: p };
  });

  handle('core:clear-path', () => {
    state.settings.corePath = '';
    saveState();
    broadcastState();
    return true;
  });

  handle('clipboard:read', () => clipboard.readText());

  handle('clipboard:write', (text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });

  handle('app:open-external', async (url) => {
    if (!/^https:\/\//i.test(String(url || ''))) throw new Error('Разрешены только https-ссылки');
    await shell.openExternal(url);
    return true;
  });

  handle('window:minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });
  handle('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  handle('window:close', () => {
    if (mainWindow) mainWindow.close();
  });
  handle('app:quit', () => {
    isQuitting = true;
    app.quit();
  });
  handle('app:autoconnect', async () => {
    if (!state.settings.autoConnect) return false;
    if (!state.activeId) return false;
    if (!resolveCorePath()) return false;
    await startXray();
    return true;
  });

  handle('window:state', () => ({
    maximized: mainWindow ? mainWindow.isMaximized() : false
  }));
}

function clampPort(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}

function applyLoginItem() {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!state.settings.launchAtLogin,
      path: process.execPath,
      args: app.isPackaged ? [] : [APP_DIR]
    });
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Window / tray / lifecycle
// ---------------------------------------------------------------------------

function iconPath(ext = 'png') {
  return path.join(APP_DIR, 'assets', `icon.${ext}`);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 1000,
    minHeight: 640,
    show: false,
    frame: false,
    backgroundColor: '#090b11',
    icon: iconPath('ico'),
    title: 'APFK',
    roundedCorners: true,
    webPreferences: {
      preload: path.join(APP_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  mainWindow.loadFile(path.join(APP_DIR, 'src', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.on('maximize', () => send('window:maximized', true));
  mainWindow.on('unmaximize', () => send('window:maximized', false));

  mainWindow.on('close', (e) => {
    if (isQuitting) return;
    if (state.settings.closeToTray) {
      e.preventDefault();
      mainWindow.hide();
      if (tray) {
        tray.displayBalloon?.({
          title: 'APFK',
          content: 'Приложение свёрнуто в трей и продолжает работать'
        });
      }
    } else {
      isQuitting = true;
      app.quit();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function updateTray() {
  if (!tray) return;
  const label =
    xrayStatus === 'running' ? 'Подключено' : xrayStatus === 'starting' ? 'Подключение…' : 'Отключено';
  tray.setToolTip(`APFK — ${label}`);
  const menu = Menu.buildFromTemplate([
    {
      label: 'Открыть APFK',
      click: () => {
        if (!mainWindow) createWindow();
        mainWindow.show();
        mainWindow.focus();
      }
    },
    {
      label: xrayStatus === 'running' ? 'Отключиться' : 'Подключиться',
      click: async () => {
        try {
          if (xrayStatus === 'running') await stopXray();
          else await startXray();
        } catch (err) {
          logLine('err', err.message);
        }
      }
    },
    { type: 'separator' },
    {
      label: 'Показать лог',
      click: () => {
        if (!mainWindow) createWindow();
        mainWindow.show();
        mainWindow.focus();
        send('ui:open-logs');
      }
    },
    {
      label: 'Выход',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  try {
    const img = nativeImage.createFromPath(iconPath('png'));
    tray = new Tray(img.resize({ width: 16, height: 16 }));
    tray.on('click', () => {
      if (!mainWindow) createWindow();
      if (mainWindow.isVisible()) mainWindow.hide();
      else {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    updateTray();
  } catch (err) {
    logLine('err', 'Трей: ' + err.message);
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.apfk.client');
    loadState();
    fs.mkdirSync(USER_DIR, { recursive: true });

    // Restore WinINET settings if a previous run was killed while the proxy was on.
    const proxyBackup = path.join(process.env.LOCALAPPDATA || USER_DIR, 'APFK', 'proxy-backup.json');
    if (fs.existsSync(proxyBackup)) {
      disableSystemProxySync();
      logLine('app', 'Обнаружен незакрытый системный прокси — настройки восстановлены');
    }

    registerIpc();
    createWindow();
    createTray();
    applyLoginItem();

    mainWindow.webContents.once('did-finish-load', () => {
      broadcastState();
      if (state.settings.autoConnect && state.activeId) {
        setTimeout(() => {
          startXray().catch((err) => logLine('err', err.message));
        }, 700);
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopStatsPolling();
    if (systemProxySet) disableSystemProxySync();
    if (xrayProc) {
      try {
        xrayProc.kill();
      } catch {
        /* ignore */
      }
      xrayProc = null;
    }
  });
}

process.on('uncaughtException', (err) => {
  try {
    logLine('err', 'uncaught: ' + err.message);
  } catch {
    /* ignore */
  }
});
