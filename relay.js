'use strict';

// 自有机器连接（A-Link）：沙箱里的 alink-agent 主动连到网关，
// 网页/APK 只连网关 /relay，不依赖 Railway 随机域名或 SSH。
//
// 协议：
//   /relay?role=agent&machine=<id>&token=<RELAY_SECRET>   沙箱连接端
//   /relay?role=viewer&ch=vnc&machine=<id>                桌面 VNC 二进制透传
//   /relay?role=viewer&ch=ctl&machine=<id>                控制 JSON 请求/响应

const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 16 * 1024 * 1024;

class WS {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null;
    this.closed = false;
    this.lastSeen = Date.now();
    this.onmessage = null;
    this.onclose = null;
    try { socket.setNoDelay(true); socket.setTimeout(0); } catch (e) {}
    socket.on('data', (d) => this._data(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }

  _closed() {
    if (this.closed) return;
    this.closed = true;
    try { if (this.onclose) this.onclose(); } catch (e) {}
  }

  _data(d) {
    this.lastSeen = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : Buffer.from(d);
    if (this.buf.length > MAX_FRAME + 1024) { this.close(1009, 'too big'); return; }
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) { this.close(1009, 'too big'); return; }
        len = Number(big);
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (b.length < off + 4) return;
        mask = b.slice(off, off + 4);
        off += 4;
      }
      if (b.length < off + len) return;
      let payload = b.slice(off, off + len);
      if (masked) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = b.slice(off + len);
      if (op === 0x8) { this.close(1000); return; }
      if (op === 0x9) { this._frame(0xA, payload); continue; }
      if (op === 0xA) { continue; }
      if (op === 0x1 || op === 0x2) {
        if (fin) this._deliver(op, payload);
        else this.frag = { op, chunks: [payload] };
      } else if (op === 0x0) {
        if (this.frag) {
          this.frag.chunks.push(payload);
          if (fin) {
            const f = this.frag;
            this.frag = null;
            this._deliver(f.op, Buffer.concat(f.chunks));
          }
        }
      }
    }
  }

  _deliver(op, payload) {
    if (!this.onmessage) return;
    try {
      this.onmessage(op === 0x1 ? payload.toString('utf8') : payload);
    } catch (e) {}
  }

  _frame(op, payload) {
    if (this.closed) return;
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.alloc(2);
      head[1] = len;
    } else if (len < 65536) {
      head = Buffer.alloc(4);
      head[1] = 126;
      head.writeUInt16BE(len, 2);
    } else {
      head = Buffer.alloc(10);
      head[1] = 127;
      head.writeBigUInt64BE(BigInt(len), 2);
    }
    head[0] = 0x80 | (op & 0x0f);
    try {
      const s = this.socket;
      if (s.destroyed || !s.writable) return;
      if (len === 0) { s.write(head); return; }
      if (head.length + len <= 4096) { s.write(Buffer.concat([head, payload])); return; }
      s.write(head);
      s.write(payload);
    } catch (e) {
      this._closed();
    }
  }

  sendText(s) { this._frame(0x1, Buffer.from(s, 'utf8')); }
  sendBinary(b) { this._frame(0x2, b); }
  ping() { this._frame(0x9, Buffer.from('p')); }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const r = Buffer.from(reason || '', 'utf8');
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this._frame(0x8, p);
    this.closed = true;
    try { this.socket.end(); } catch (e) {}
    setTimeout(() => { try { this.socket.destroy(); } catch (e) {} }, 1000).unref();
    try { if (this.onclose) this.onclose(); } catch (e) {}
  }

  destroy() {
    this.closed = true;
    try { this.socket.destroy(); } catch (e) {}
    try { if (this.onclose) this.onclose(); } catch (e) {}
  }
}

function attachRelay(server, opts) {
  const secret = opts.secret || '';
  const machines = new Map();
  let vseq = 0;

  function attachAgent(machine, ws) {
    const old = machines.get(machine);
    if (old) {
      try { old.agent.close(4000, 'replaced'); } catch (e) {}
      for (const v of old.viewers.values()) { try { v.ws.close(4001, 'agent replaced'); } catch (e) {} }
    }
    const entry = { machine, agent: ws, viewers: new Map(), vnc: null };
    machines.set(machine, entry);
    ws.onmessage = (data) => {
      if (typeof data === 'string') {
        let o;
        try { o = JSON.parse(data); } catch (e) { return; }
        if (o && o.viewer) {
          const v = entry.viewers.get(o.viewer);
          if (v) { delete o.viewer; v.ws.sendText(JSON.stringify(o)); }
          return;
        }
      } else {
        const v = entry.vnc ? entry.viewers.get(entry.vnc) : null;
        if (v) v.ws.sendBinary(data);
      }
    };
    ws.onclose = () => {
      if (machines.get(machine) === entry) machines.delete(machine);
      for (const v of entry.viewers.values()) { try { v.ws.close(4001, 'agent offline'); } catch (e) {} }
    };
    try { ws.sendText(JSON.stringify({ type: 'welcome', machine })); } catch (e) {}
  }

  function attachVncViewer(machine, ws) {
    const entry = machines.get(machine);
    if (!entry) { ws.close(4004, 'machine offline'); return; }
    const vid = 'v' + (++vseq);
    if (entry.vnc && entry.viewers.get(entry.vnc)) {
      const old = entry.viewers.get(entry.vnc);
      entry.viewers.delete(entry.vnc);
      try { old.ws.close(4002, 'replaced'); } catch (e) {}
      try { entry.agent.sendText(JSON.stringify({ type: 'close', stream: 'vnc', viewer: entry.vnc })); } catch (e) {}
    }
    entry.vnc = vid;
    entry.viewers.set(vid, { ws, ch: 'vnc' });
    try { entry.agent.sendText(JSON.stringify({ type: 'open', stream: 'vnc', viewer: vid })); } catch (e) {}
    ws.onmessage = (data) => {
      try {
        if (typeof data === 'string') return;
        if (entry.agent && !entry.agent.closed) entry.agent.sendBinary(data);
      } catch (e) {}
    };
    ws.onclose = () => {
      entry.viewers.delete(vid);
      if (entry.vnc === vid) entry.vnc = null;
      try { if (entry.agent && !entry.agent.closed) entry.agent.sendText(JSON.stringify({ type: 'close', stream: 'vnc', viewer: vid })); } catch (e) {}
    };
  }

  function attachCtlViewer(machine, ws) {
    const entry = machines.get(machine);
    if (!entry) { ws.close(4004, 'machine offline'); return; }
    const vid = 'c' + (++vseq);
    entry.viewers.set(vid, { ws, ch: 'ctl' });
    ws.onmessage = (data) => {
      try {
        if (typeof data !== 'string') return;
        if (entry.agent && !entry.agent.closed) entry.agent.sendText(JSON.stringify({ type: 'msg', viewer: vid, msg: data }));
      } catch (e) {}
    };
    ws.onclose = () => { entry.viewers.delete(vid); };
  }

  server.on('upgrade', (req, socket) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/relay') { socket.destroy(); return; }
      const key = req.headers['sec-websocket-key'];
      if (!key) { socket.destroy(); return; }
      const machine = String(url.searchParams.get('machine') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
      const role = url.searchParams.get('role') || 'viewer';
      const ch = url.searchParams.get('ch') || 'ctl';
      const token = url.searchParams.get('token') || '';
      if (!machine) { socket.destroy(); return; }
      if (role === 'agent' && token !== secret) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
      const proto = req.headers['sec-websocket-protocol'];
      let head = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n';
      if (proto) head += 'Sec-WebSocket-Protocol: ' + String(proto).split(',')[0].trim() + '\r\n';
      head += '\r\n';
      socket.write(head);
      const ws = new WS(socket);
      if (role === 'agent') attachAgent(machine, ws);
      else if (ch === 'vnc') attachVncViewer(machine, ws);
      else attachCtlViewer(machine, ws);
    } catch (e) {
      try { socket.destroy(); } catch (_) {}
    }
  });

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [mid, entry] of machines) {
      const socks = [entry.agent];
      for (const v of entry.viewers.values()) socks.push(v.ws);
      for (const s of socks) {
        if (!s || s.closed) continue;
        if (now - s.lastSeen > 65000) { s.destroy(); continue; }
        try { s.ping(); } catch (e) {}
      }
      if (entry.agent.closed) machines.delete(mid);
    }
  }, 25000);
  if (timer.unref) timer.unref();

  return {
    machines,
    isOnline(machine) { return machines.has(machine); },
    status() {
      const out = {};
      for (const [mid, entry] of machines) {
        out[mid] = { online: true, viewers: entry.viewers.size, vnc: !!entry.vnc, agentSeen: entry.agent.lastSeen };
      }
      return out;
    },
  };
}

module.exports = { attachRelay };
