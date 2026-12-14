'use strict';
/**
 * VLESS over WebSocket node (zero dependencies, native WS framing).
 * Routes:
 *   GET /     -> "ok"
 *   GET /sub  -> base64 subscription with two vless:// links
 *   WS  /ws   -> VLESS protocol (TCP command) over WebSocket
 * Env:
 *   PORT       listen port (default 8080; Railway injects PORT)
 *   UUID       VLESS user UUID (required in production; set on Railway)
 *   DOMAIN_US  public domain of the US West service   (for /sub)
 *   DOMAIN_SG  public domain of the Singapore service (for /sub)
 *   WS_PATH    websocket path (default /ws)
 */
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const UUID = (process.env.UUID || '').trim().toLowerCase();
const WS_PATH = process.env.WS_PATH || '/ws';
const DOMAIN_US = (process.env.DOMAIN_US || 'us-west-placeholder.up.railway.app').trim();
const DOMAIN_SG = (process.env.DOMAIN_SG || 'singapore-placeholder.up.railway.app').trim();
const DOMAIN_USE = (process.env.DOMAIN_USE || '').trim();
const DOMAIN_EU = (process.env.DOMAIN_EU || '').trim();

function uuidToBytes(uuid) {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}
const UUID_BYTES = uuidToBytes(UUID);

function vlessLink(domain, remark) {
  const q = new URLSearchParams({
    encryption: 'none',
    security: 'tls',
    sni: domain,
    type: 'ws',
    host: domain,
    path: WS_PATH,
  });
  return `vless://${UUID}@${domain}:443?${q.toString()}#${encodeURIComponent(remark)}`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  if (url.pathname === '/sub') {
    const links = [
      vlessLink(DOMAIN_US, '美国加利福尼亚机房'),
      vlessLink(DOMAIN_SG, '新加坡机房'),
      ...(DOMAIN_USE ? [vlessLink(DOMAIN_USE, '美国东部机房')] : []),
      ...(DOMAIN_EU ? [vlessLink(DOMAIN_EU, '欧洲机房')] : []),
    ].join('\n');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(Buffer.from(links, 'utf8').toString('base64'));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

/* ---------- minimal WebSocket (RFC6455) server framing ---------- */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode, server frames unmasked
  return Buffer.concat([header, payload]);
}

/** Incremental parser for client->server frames. Calls onMessage(buf) per complete message. */
class FrameParser {
  constructor(onMessage, onPing, onClose) {
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.onMessage = onMessage;
    this.onPing = onPing;
    this.onClose = onClose;
  }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < offset + 2) return;
        len = this.buf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (this.buf.length < offset + 8) return;
        len = Number(this.buf.readBigUInt64BE(offset));
        offset += 8;
      }
      let maskKey = null;
      if (masked) {
        if (this.buf.length < offset + 4) return;
        maskKey = this.buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buf.length < offset + len) return;
      let payload = Buffer.from(this.buf.subarray(offset, offset + len));
      this.buf = this.buf.subarray(offset + len);
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      }
      if (opcode === 0x8) { this.onClose(); return; }
      if (opcode === 0x9) { this.onPing(payload); continue; }
      if (opcode === 0xa) { continue; } // pong
      // data frame (0x0 continuation, 0x1 text, 0x2 binary)
      this.fragments.push(payload);
      if (fin) {
        const msg = Buffer.concat(this.fragments);
        this.fragments = [];
        this.onMessage(msg);
      }
    }
  }
}

/* ---------- VLESS handling ---------- */
function parseVlessHeader(buf) {
  // version(1) uuid(16) addonLen(1) addons command(1) port(2) addrType(1) addr payload...
  if (buf.length < 18) return null;
  const version = buf[0];
  const uuid = buf.subarray(1, 17);
  if (!UUID_BYTES || !crypto.timingSafeEqual(uuid, UUID_BYTES)) return { error: 'uuid' };
  let offset = 17;
  const addonLen = buf[offset++];
  offset += addonLen;
  if (buf.length < offset + 4) return null;
  const command = buf[offset++];
  const port = buf.readUInt16BE(offset); offset += 2;
  const addrType = buf[offset++];
  let host;
  if (addrType === 1) { // IPv4
    if (buf.length < offset + 4) return null;
    host = [...buf.subarray(offset, offset + 4)].join('.');
    offset += 4;
  } else if (addrType === 2) { // domain
    if (buf.length < offset + 1) return null;
    const dlen = buf[offset++];
    if (buf.length < offset + dlen) return null;
    host = buf.subarray(offset, offset + dlen).toString('utf8');
    offset += dlen;
  } else if (addrType === 3) { // IPv6
    if (buf.length < offset + 16) return null;
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(offset + i).toString(16));
    host = parts.join(':');
    offset += 16;
  } else {
    return { error: 'addrType' };
  }
  return { version, command, port, host, payload: buf.subarray(offset) };
}

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== WS_PATH) { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }

  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${wsAcceptKey(key)}`,
  ];
  // VLESS early data: client may send first chunk base64url in Sec-WebSocket-Protocol
  const proto = req.headers['sec-websocket-protocol'];
  let earlyData = null;
  if (proto) {
    headers.push(`Sec-WebSocket-Protocol: ${proto}`);
    try { earlyData = Buffer.from(proto, 'base64url'); } catch { earlyData = null; }
  }
  socket.write(headers.join('\r\n') + '\r\n\r\n');
  socket.setNoDelay(true);

  let remote = null;
  let headerParsed = false;
  let responseHeaderSent = false;
  let version = 0;
  const pending = [];

  const sendBinary = (buf) => {
    if (socket.destroyed) return;
    // split into <=64KiB frames
    for (let i = 0; i < buf.length; i += 65536) {
      socket.write(encodeFrame(0x2, buf.subarray(i, i + 65536)));
    }
  };
  const closeAll = () => {
    if (remote) remote.destroy();
    if (!socket.destroyed) socket.destroy();
  };

  const handleData = (msg) => {
    if (!headerParsed) {
      const parsed = parseVlessHeader(msg);
      if (!parsed || parsed.error) { closeAll(); return; }
      if (parsed.command !== 1) { closeAll(); return; } // TCP only
      headerParsed = true;
      version = parsed.version;
      remote = net.connect(parsed.port, parsed.host, () => {
        if (parsed.payload.length) remote.write(parsed.payload);
        for (const p of pending) remote.write(p);
        pending.length = 0;
      });
      remote.setNoDelay(true);
      remote.on('data', (data) => {
        if (!responseHeaderSent) {
          responseHeaderSent = true;
          sendBinary(Buffer.concat([Buffer.from([version, 0]), data]));
        } else {
          sendBinary(data);
        }
      });
      remote.on('error', closeAll);
      remote.on('close', () => {
        if (!socket.destroyed) {
          try { socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch {}
          socket.end();
        }
      });
    } else if (remote && remote.writable) {
      remote.write(msg);
    } else {
      pending.push(msg);
    }
  };

  const parser = new FrameParser(
    handleData,
    (payload) => { if (!socket.destroyed) socket.write(encodeFrame(0xa, payload)); },
    closeAll,
  );
  socket.on('data', (chunk) => parser.push(chunk));
  socket.on('error', closeAll);
  socket.on('close', () => { if (remote) remote.destroy(); });

  if (earlyData && earlyData.length) handleData(earlyData);
});

server.listen(PORT, () => {
  console.log(`listening on ${PORT}, ws path ${WS_PATH}, uuid ${UUID ? 'set' : 'MISSING (set UUID env)'}`);
});
