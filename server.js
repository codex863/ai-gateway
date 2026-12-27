'use strict';

const http = require('http');
const fs = require('fs');
const zlib = require('zlib');
const os = require('os');
const nodePath = require('path');
const { Readable } = require('stream');
const { attachRelay } = require('./relay');

const PORT = process.env.PORT || 10000;
const UPSTREAM_KEY = process.env.UPSTREAM_KEY || '';
const GATEWAY_KEY = process.env.GATEWAY_KEY || '';
const DEFAULT_MODEL = process.env.DEFAULT_MODEL || 'DeepSeek-V4.1-Flash';
const RELAY_SECRET = process.env.RELAY_SECRET || GATEWAY_KEY || 'alink-local-secret';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

function serveFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[nodePath.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Frame-Options': 'ALLOWALL',
      'Content-Security-Policy': 'frame-ancestors *',
    });
    res.end(data);
  });
}


// noVNC 前端不放进仓库：网关启动后首次访问时从 npm 镜像拉取 @novnc/novnc 到临时目录并解包缓存
const NOVNC_DIR = nodePath.join(os.tmpdir(), 'alink-novnc');
const NOVNC_TGZ = [
  'https://registry.npmmirror.com/@novnc/novnc/-/novnc-1.7.0.tgz',
  'https://registry.npmjs.org/@novnc/novnc/-/novnc-1.7.0.tgz',
];
let novncTask = null;
function ensureNovnc() {
  if (fs.existsSync(nodePath.join(NOVNC_DIR, 'core', 'rfb.js'))) return Promise.resolve(true);
  if (novncTask) return novncTask;
  novncTask = (async () => {
    for (const u of NOVNC_TGZ) {
      try {
        const r = await fetch(u);
        if (!r.ok) continue;
        const tar = zlib.gunzipSync(Buffer.from(await r.arrayBuffer()));
        let off = 0;
        while (off + 512 <= tar.length) {
          const name = tar.slice(off, off + 100).toString('utf8').replace(/\0.*$/, '');
          if (!name) break;
          const size = parseInt(tar.slice(off + 124, off + 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0;
          const type = tar[off + 156];
          const content = tar.slice(off + 512, off + 512 + size);
          off += 512 + Math.ceil(size / 512) * 512;
          if (type !== 0 && type !== 48) continue;
          const rel = name.replace(/^package\//, '');
          if (!rel.startsWith('core/') && !rel.startsWith('vendor/')) continue;
          if (rel.includes('..')) continue;
          const dest = nodePath.join(NOVNC_DIR, rel);
          fs.mkdirSync(nodePath.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, content);
        }
        if (fs.existsSync(nodePath.join(NOVNC_DIR, 'core', 'rfb.js'))) return true;
      } catch (e) {}
    }
    novncTask = null;
    return false;
  })();
  return novncTask;
}

function trimSlash(value) {
  let out = value || '';
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

const UPSTREAM_BASE = trimSlash(process.env.UPSTREAM_BASE || 'https://developer.amd.com.cn/radeon/api/v1');

const MODELS = [
  'DeepSeek-V4.1-Flash',
  'DeepSeek-V4-Flash',
  'GLM-5.3-Flash',
  'Qwen3.8-Flash-Next',
  'Qwen4-35B-A3B',
  'Qwen3.8-27B',
  'Gemma-4-31B-IT',
  'Muse-Glimmer-1.5-30B',
  'MiniCPM5-2B',
  'MiniCPM-V-4.7-35B-A3B',
  'MiniCPM-V-4.7-1B',
  'ROCm-Handbook-27B',
];

const startedAt = Date.now();
const stats = { total: 0, ok: 0, fail: 0 };

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, code, obj) {
  cors(res);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj, null, 2));
}

function bearerToken(req) {
  let raw = req.headers['authorization'] || '';
  raw = String(raw).trim();
  if (raw.toLowerCase().startsWith('bearer ')) raw = raw.slice(7).trim();
  return raw;
}

function authorized(req) {
  if (!GATEWAY_KEY) return true;
  return bearerToken(req) === GATEWAY_KEY;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 8 * 1024 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function statusPage() {
  const up = Math.floor((Date.now() - startedAt) / 1000);
  const hours = Math.floor(up / 3600);
  const mins = Math.floor((up % 3600) / 60);
  const secs = up % 60;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 网关</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#0b0d12;color:#e8ecf1;font:15px/1.7 -apple-system,'PingFang SC','Microsoft YaHei',sans-serif;padding:24px}
.card{width:100%;max-width:560px;background:#141821;border:1px solid #232a36;border-radius:16px;padding:28px}
h1{margin:0 0 4px;font-size:20px;letter-spacing:.5px}
.sub{color:#7d8798;font-size:13px;margin-bottom:22px;word-break:break-all}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#22c55e;margin-right:7px;
box-shadow:0 0 0 3px rgba(34,197,94,.15)}
.row{display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid #1d232e;font-size:14px}
.row:last-child{border:none}
.k{color:#8b95a6}
.v{color:#e8ecf1;font-variant-numeric:tabular-nums}
code{background:#1c2230;padding:2px 6px;border-radius:5px;font-size:13px;color:#93c5fd;word-break:break-all}
.tip{margin-top:18px;padding:12px 14px;background:#111722;border:1px solid #1f2836;border-radius:10px;
font-size:13px;color:#8b95a6;line-height:1.8}
</style></head><body><div class="card">
<h1><span class="dot"></span>AI 网关已在线</h1>
<div class="sub">OpenAI 兼容接口 · 上游 ${UPSTREAM_BASE}</div>
<div class="row"><span class="k">运行时长</span><span class="v">${hours}h ${mins}m ${secs}s</span></div>
<div class="row"><span class="k">请求总数</span><span class="v">${stats.total}</span></div>
<div class="row"><span class="k">成功 / 失败</span><span class="v">${stats.ok} / ${stats.fail}</span></div>
<div class="row"><span class="k">可用模型</span><span class="v">${MODELS.length} 个</span></div>
<div class="row"><span class="k">鉴权</span><span class="v">${GATEWAY_KEY ? '已开启' : '未设置'}</span></div>
<div class="row"><span class="k">默认模型</span><span class="v">${DEFAULT_MODEL}</span></div>
<div class="tip">接口地址：<code>/v1/chat/completions</code><br>
请求头：<code>Authorization: Bearer 你的Key</code><br>
模型列表：<code>/v1/models</code>　健康检查：<code>/healthz</code><br>
自有机器连接：<code>/desktop?machine=机器ID</code>　中继：<code>/relay</code></div>
</div></body></html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(statusPage());
    return;
  }

  if (req.method === 'GET' && path === '/healthz') {
    sendJson(res, 200, { ok: true, uptime: Math.floor((Date.now() - startedAt) / 1000), stats, relay: relay.status() });
    return;
  }

  // ---- 自有机器连接（A-Link）：状态 + 内嵌桌面页 + noVNC 静态资源 ----
  if (req.method === 'GET' && path === '/relay/status') {
    const machine = url.searchParams.get('machine') || '';
    sendJson(res, 200, { machine, online: machine ? relay.isOnline(machine) : false, machines: relay.status() });
    return;
  }

  if (req.method === 'GET' && (path === '/desktop' || path === '/desktop/' || path === '/desktop/index.html')) {
    serveFile(res, nodePath.join(__dirname, 'desktop', 'index.html'));
    return;
  }

  if (req.method === 'GET' && path.startsWith('/desktop/novnc/')) {
    const rel = path.slice('/desktop/novnc/'.length);
    if (rel.includes('..')) { res.writeHead(400); res.end('bad path'); return; }
    ensureNovnc().then((ok) => {
      if (!ok) { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('novnc not ready'); return; }
      const root = NOVNC_DIR;
      const file = nodePath.normalize(nodePath.join(root, rel));
      if (!file.startsWith(root)) { res.writeHead(400); res.end('bad path'); return; }
      serveFile(res, file);
    });
    return;
  }

  if (req.method === 'GET' && path === '/v1/models') {
    if (!authorized(req)) {
      sendJson(res, 401, { error: { message: 'invalid api key', type: 'invalid_request_error' } });
      return;
    }
    sendJson(res, 200, {
      object: 'list',
      data: MODELS.map((id) => ({ id: id, object: 'model', created: Math.floor(startedAt / 1000), owned_by: 'gateway' })),
    });
    return;
  }

  if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
    if (!authorized(req)) {
      sendJson(res, 401, { error: { message: 'invalid api key', type: 'invalid_request_error' } });
      return;
    }
    if (!UPSTREAM_KEY) {
      sendJson(res, 500, { error: { message: 'server missing UPSTREAM_KEY env', type: 'server_error' } });
      return;
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch (e) {
      sendJson(res, 413, { error: { message: 'payload too large', type: 'invalid_request_error' } });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw || '{}');
    } catch (e) {
      sendJson(res, 400, { error: { message: 'invalid json body', type: 'invalid_request_error' } });
      return;
    }

    if (!payload.model) payload.model = DEFAULT_MODEL;

    stats.total++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180000);
    const wantStream = payload.stream === true;

    try {
      const upstream = await fetch(UPSTREAM_BASE + '/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + UPSTREAM_KEY,
          Accept: wantStream ? 'text/event-stream' : 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!upstream.ok) {
        stats.fail++;
        const text = await upstream.text().catch(() => '');
        clearTimeout(timer);
        cors(res);
        res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(text || JSON.stringify({ error: { message: 'upstream ' + upstream.status, type: 'upstream_error' } }));
        return;
      }

      if (wantStream && upstream.body) {
        cors(res);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const nodeStream = Readable.fromWeb(upstream.body);
        nodeStream.on('data', (chunk) => res.write(chunk));
        nodeStream.on('end', () => {
          stats.ok++;
          clearTimeout(timer);
          res.end();
        });
        nodeStream.on('error', () => {
          stats.fail++;
          clearTimeout(timer);
          res.end();
        });
        req.on('close', () => {
          nodeStream.destroy();
          clearTimeout(timer);
        });
        return;
      }

      const data = await upstream.text();
      clearTimeout(timer);
      stats.ok++;
      cors(res);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(data);
      return;
    } catch (err) {
      stats.fail++;
      clearTimeout(timer);
      const msg = err && err.name === 'AbortError' ? 'upstream timeout' : String((err && err.message) || err);
      sendJson(res, 504, { error: { message: msg, type: 'upstream_error' } });
      return;
    }
  }

  sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } });
});

const relay = attachRelay(server, { secret: RELAY_SECRET });

server.listen(PORT, '0.0.0.0', () => {
  console.log('gateway listening on ' + PORT);
  console.log('upstream: ' + UPSTREAM_BASE);
  console.log('auth: ' + (GATEWAY_KEY ? 'enabled' : 'disabled'));
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
