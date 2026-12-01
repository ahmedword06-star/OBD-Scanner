// obd-relay.js — وسيط واي فاي لفاحص السيارة OBD-II
// -------------------------------------------------------
// ليش نحتاج وسيط؟
// صفحة الويب ما تقدر تفتح اتصال TCP خام مع جهاز ELM327 واي فاي،
// ولا أي متصفح يقدر (على الآيفون أو غيره). فالصفحة تكلّم هالبرنامج
// بالـ HTTP، والبرنامج يكلّم الجهاز بالـ TCP:
//   آيفون/كمبيوتر --HTTP--> هالوسيط --TCP--> ELM327 (192.168.0.10:35000)
//
// التشغيل على لابتوب ويندوز:
//   1) ثبّت Node.js من https://nodejs.org (اختر LTS)
//   2) حط هالملف + index.html في نفس المجلد
//   3) شغّل start-relay.bat (أو: node obd-relay.js)
//   4) افتح العنوان اللي يطلع لك في المتصفح (من اللابتوب أو من الآيفون
//      إذا كان على نفس الشبكة / الهوت سبوت)
//
// لا يحتاج أي مكتبات خارجية — Node.js فقط.
// المنفذ الافتراضي 8080 (غيّره بمتغير البيئة RELAY_PORT).

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = +(process.env.RELAY_PORT || 8080);
// The page file: index.html (GitHub Pages) or obd-scanner.html (local copy)
const PAGE_FILE = fs.existsSync(path.join(__dirname, 'index.html'))
  ? path.join(__dirname, 'index.html')
  : path.join(__dirname, 'obd-scanner.html');

let sock = null;        // TCP socket to the ELM327
let sockBuf = '';       // accumulated bytes from the adapter
let sockWaiter = null;  // {resolve, reject, timer} for the in-flight command
let queue = Promise.resolve();

function log(...a) { console.log(new Date().toLocaleTimeString(), ...a); }

function closeSocket() {
  if (sockWaiter) { clearTimeout(sockWaiter.timer); sockWaiter.reject(new Error('disconnected')); sockWaiter = null; }
  if (sock) { try { sock.destroy(); } catch (e) {} sock = null; }
  sockBuf = '';
}

function onSockData(chunk) {
  sockBuf += chunk.toString('latin1');
  const i = sockBuf.indexOf('>');
  if (i >= 0 && sockWaiter) {
    const resp = sockBuf.slice(0, i + 1);
    sockBuf = sockBuf.slice(i + 1);
    const w = sockWaiter; sockWaiter = null;
    clearTimeout(w.timer);
    w.resolve(resp);
  }
}

// Send one AT/OBD command, wait for the '>' prompt. Serialized via queue.
function sendCmd(cmd) {
  const job = queue.then(() => new Promise((resolve, reject) => {
    if (!sock) return reject(new Error('not connected to adapter'));
    const timer = setTimeout(() => {
      if (sockWaiter) { sockWaiter = null; reject(new Error('timeout waiting for adapter')); }
    }, 10000);
    sockWaiter = { resolve, reject, timer };
    sock.write(cmd + '\r', (err) => {
      if (err) { clearTimeout(timer); sockWaiter = null; reject(err); }
    });
  }));
  queue = job.catch(() => {});
  return job;
}

function sendJson(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { sendJson(res, { ok: true }); return; }
  const url = (req.url || '/').split('?')[0];

  // Serve the scanner page itself
  if (req.method === 'GET' && (url === '/' || url === '/obd-scanner.html' || url === '/index.html')) {
    fs.readFile(PAGE_FILE, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('index.html is missing next to obd-relay.js — put both files in the same folder.');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }

  if (req.method === 'GET' && url === '/api/status') {
    sendJson(res, { ok: true, connected: !!sock, service: 'obd-relay' });
    return;
  }

  if (req.method === 'POST' && url === '/api/connect') {
    const body = await readBody(req);
    const host = (body.host || '192.168.0.10').trim();
    const port = +(body.port || 35000);
    closeSocket();
    log('Connecting to adapter', host + ':' + port, '...');
    const s = net.createConnection({ host, port });
    const to = setTimeout(() => { s.destroy(); sendJson(res, { ok: false, error: 'timeout connecting to adapter ' + host + ':' + port }); }, 8000);
    s.once('connect', () => {
      clearTimeout(to);
      sock = s;
      sockBuf = '';
      log('Connected to adapter', host + ':' + port);
      sendJson(res, { ok: true, host, port });
    });
    s.on('data', onSockData);
    s.once('error', (e) => {
      clearTimeout(to);
      if (sock === s) closeSocket();
      log('Adapter socket error:', e.message);
      try { sendJson(res, { ok: false, error: 'cannot reach adapter: ' + e.message }); } catch (_) {}
    });
    s.once('close', () => { if (sock === s) { log('Adapter connection closed'); closeSocket(); } });
    return;
  }

  if (req.method === 'POST' && url === '/api/cmd') {
    const body = await readBody(req);
    const cmd = String(body.cmd || '').trim();
    if (!cmd) { sendJson(res, { ok: false, error: 'empty command' }); return; }
    try {
      const resp = await sendCmd(cmd);
      sendJson(res, { ok: true, response: resp });
    } catch (e) {
      sendJson(res, { ok: false, error: e.message || 'command failed' });
    }
    return;
  }

  if (req.method === 'POST' && url === '/api/disconnect') {
    closeSocket();
    log('Disconnected from adapter');
    sendJson(res, { ok: true });
    return;
  }

  sendJson(res, { ok: false, error: 'not found' }, 404);
});

server.listen(PORT, '0.0.0.0', () => {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const n of nets[name]) {
      if (n.family === 'IPv4' && !n.internal) ips.push(n.address);
    }
  }
  console.log('==============================================');
  console.log('  OBD relay is running — الوسيط شغال');
  console.log('  Open this page from the laptop or the iPhone:');
  ips.forEach((ip) => console.log('    http://' + ip + ':' + PORT + '/'));
  console.log('    http://localhost:' + PORT + '/');
  console.log('  Adapter default: 192.168.0.10:35000');
  console.log('  (Press Ctrl+C to stop — للإيقاف اضغط Ctrl+C)');
  console.log('==============================================');
});
