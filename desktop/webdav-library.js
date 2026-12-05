'use strict';

// WebDAV music library for Mineradio desktop.
//
// Tracks are indexed with PROPFIND (Depth: 1, walked recursively) and played
// through a privileged custom protocol so the renderer can use a plain
// <audio> element without dealing with CORS, Basic auth or self-signed TLS.
// Audio bytes are streamed straight from the NAS, including Range requests,
// so large FLAC files are never copied into user data.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { Readable } = require('stream');
const { decodeLyricBuffer } = require('./local-music-library');

const WEBDAV_SCHEME = 'mineradio-webdav';
const WEBDAV_LIBRARY_VERSION = 1;
const WEBDAV_LIBRARY_FILE = 'webdav-library.json';

const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_XML_BYTES = 32 * 1024 * 1024;
const MAX_LYRIC_BYTES = 512 * 1024;
const MAX_SCAN_TRACKS = 20000;
const MAX_SCAN_DIRECTORIES = 4000;
const SCAN_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 25000;
const PROGRESS_INTERVAL_MS = 250;
const MAX_REDIRECTS = 4;
const MAX_SERVER_NAME = 80;
const MAX_CREDENTIAL_LENGTH = 512;

const AUDIO_MIME = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.flac', 'audio/flac'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/aac'],
  ['.opus', 'audio/ogg'],
]);

const IMAGE_MIME = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
]);

const COVER_PRIORITY = ['cover', 'folder', 'front', 'albumart', 'albumartsmall', 'album', 'poster', 'artwork', 'thumb'];

const TITLE_SEPARATORS = [' - ', ' – ', ' — ', ' － '];

const EXCLUDED_DIRECTORY_RE = /^(?:@eaDir|#recycle|@Recycle|\$RECYCLE\.BIN|System Volume Information|\.Trash(?:-\d+)?|\.@__thumb|\.recycle|\.snapshot|\.stfolder)$/i;

const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop>' +
  '<d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/><d:displayname/>' +
  '</d:prop></d:propfind>';

function opError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function cleanText(value, fallback = '', maxLength = 1000) {
  const text = String(value == null ? '' : value).replace(/\0/g, '').replace(/[\r\n]+/g, ' ').trim();
  return (text || String(fallback || '')).slice(0, maxLength);
}

function normalizedUrl(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  let parsed;
  try { parsed = new URL(text); } catch (_) { return ''; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!parsed.hostname) return '';
  parsed.hash = '';
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/';
  return parsed.toString();
}

function urlKey(value) {
  try {
    const parsed = new URL(value);
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch (_) {
    return String(value || '');
  }
}

function stripExtension(name) {
  return String(name || '').replace(/\.[^./\\]+$/, '');
}

function displayEntryName(entry) {
  let name = cleanText(entry && entry.name, '', 2000);
  if (!name && entry && entry.url) {
    try {
      const parsed = new URL(entry.url);
      const parts = parsed.pathname.split('/').filter(Boolean);
      name = decodeURIComponent(parts[parts.length - 1] || '');
    } catch (_) {}
  }
  if (/%[0-9a-f]{2}/i.test(name)) {
    try { name = decodeURIComponent(name); } catch (_) {}
  }
  return name.replace(/[/\\]+$/g, '');
}

function naturalCompare(left, right) {
  return String(left || '').localeCompare(String(right || ''), 'zh-CN', {
    numeric: true,
    sensitivity: 'base',
  });
}

function decodeXmlText(value) {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/g, '&');
}

function xmlTagText(block, tag) {
  const re = new RegExp('<(?:[\\w.-]+:)?' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + tag + '>', 'i');
  const match = re.exec(String(block || ''));
  return match ? decodeXmlText(match[1]).trim() : '';
}

function parseMultistatus(xml, baseUrl) {
  const entries = [];
  const re = /<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response>/gi;
  let match;
  while ((match = re.exec(String(xml || '')))) {
    const block = match[1];
    const href = xmlTagText(block, 'href');
    if (!href) continue;
    let parsed;
    try { parsed = new URL(href, baseUrl); } catch (_) { continue; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    const resourceTypeMatch = /<(?:[\w.-]+:)?resourcetype\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?resourcetype>/i.exec(block);
    const isDir = !!(resourceTypeMatch && /<(?:[\w.-]+:)?collection\b/i.test(resourceTypeMatch[1]));
    const size = Math.max(0, Number(xmlTagText(block, 'getcontentlength')) || 0);
    const modified = Date.parse(xmlTagText(block, 'getlastmodified')) || 0;
    const etag = xmlTagText(block, 'getetag').replace(/^W\//i, '').replace(/"/g, '');
    entries.push({
      url: parsed.toString(),
      isDir,
      size,
      mtimeMs: modified,
      etag,
      name: displayEntryName({ name: xmlTagText(block, 'displayname'), url: parsed.toString() }),
    });
  }
  return entries;
}

function basicAuthHeader(server) {
  const username = String(server && server.username || '').replace(/[\r\n]/g, '');
  const password = String(server && server.password || '').replace(/[\r\n]/g, '');
  return 'Basic ' + Buffer.from(username + ':' + password, 'utf8').toString('base64');
}

function readStreamBuffer(stream, maxBytes) {  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    stream.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        stream.destroy();
        reject(opError('WEBDAV_RESPONSE_TOO_LARGE', 'WebDAV 响应过大'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function decodeResponseBuffer(buffer, headers) {
  const encoding = String(headers && headers['content-encoding'] || '').toLowerCase();
  try {
    if (encoding === 'gzip') return zlib.gunzipSync(buffer);
    if (encoding === 'deflate') return zlib.inflateSync(buffer);
    if (encoding === 'br') return zlib.brotliDecompressSync(buffer);
  } catch (_) {}
  return buffer;
}

function openWebdavResponse(server, options, redirects = 0) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(String(options.url || '')); } catch (_) {
      reject(opError('WEBDAV_URL_INVALID', 'WebDAV 地址无效'));
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(opError('WEBDAV_URL_INVALID', 'WebDAV 地址必须使用 http 或 https'));
      return;
    }
    const headers = Object.assign({
      'User-Agent': 'Mineradio-WebDAV/1.0',
      'Accept': '*/*',
      'Accept-Encoding': 'identity',
    }, options.headers || {});
    let authHostMatches = true;
    try { authHostMatches = new URL(String(server.url || '')).hostname === target.hostname; } catch (_) {}
    if ((server.username || server.password) && authHostMatches) headers.Authorization = basicAuthHeader(server);
    const transport = target.protocol === 'https:' ? https : http;
    let request;
    request = transport.request(target, {
      method: options.method || 'GET',
      headers,
      rejectUnauthorized: !server.allowInsecureTls,
      agent: false,
    }, (response) => {
      const status = Number(response.statusCode) || 0;
      const location = response.headers && response.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && location && redirects < MAX_REDIRECTS) {
        response.resume();
        let nextUrl;
        try { nextUrl = new URL(location, target).toString(); } catch (_) {
          reject(opError('WEBDAV_REDIRECT_INVALID', 'WebDAV 重定向地址无效'));
          return;
        }
        try {
          if (new URL(nextUrl).hostname !== target.hostname) {
            reject(opError('WEBDAV_REDIRECT_HOST_MISMATCH', 'WebDAV 重定向到了其他主机，已停止'));
            return;
          }
        } catch (_) {
          reject(opError('WEBDAV_REDIRECT_INVALID', 'WebDAV 重定向地址无效'));
          return;
        }
        resolve(openWebdavResponse(server, Object.assign({}, options, {
          url: nextUrl,
          method: status === 303 ? 'GET' : (options.method || 'GET'),
        }), redirects + 1));
        return;
      }
      resolve({ statusCode: status, headers: response.headers || {}, stream: response, url: target.toString() });
    });
    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(opError('WEBDAV_TIMEOUT', 'WebDAV 请求超时'));
    });
    request.on('error', (error) => reject(error));
    if (options.body) request.write(options.body);
    request.end();
  });
}

function statusError(statusCode) {
  if (statusCode === 401) return opError('WEBDAV_AUTH_FAILED', 'WebDAV 登录失败，请检查用户名和密码');
  if (statusCode === 403) return opError('WEBDAV_FORBIDDEN', 'WebDAV 拒绝访问，请检查账号权限');
  if (statusCode === 404) return opError('WEBDAV_NOT_FOUND', 'WebDAV 路径不存在，请检查地址');
  if (statusCode === 405) return opError('WEBDAV_METHOD_NOT_ALLOWED', '服务器未启用 WebDAV 或不允许该操作');
  return opError('WEBDAV_HTTP_' + statusCode, 'WebDAV 服务器返回 HTTP ' + statusCode);
}

function parseTrackMetadata(fileName) {
  let base = stripExtension(cleanText(fileName, '', 2000)).trim();
  base = base.replace(/^\[\s*\d{1,3}\s*\]\s*/, '');
  base = base.replace(/^\d{1,3}\s*[.\-_]\s*/, '');
  base = base.trim();
  let artist = '';
  let title = base;
  for (const separator of TITLE_SEPARATORS) {
    const index = base.indexOf(separator);
    if (index <= 0) continue;
    const left = base.slice(0, index).trim();
    const right = base.slice(index + separator.length).trim();
    if (!left || !right) continue;
    artist = left;
    title = right;
    break;
  }
  if (!title) title = base || stripExtension(fileName);
  return { artist, title };
}

function chooseCover(images) {
  if (!images.length) return null;
  const rank = (item) => {
    const base = stripExtension(item.name).toLowerCase();
    const index = COVER_PRIORITY.indexOf(base);
    return index >= 0 ? index : COVER_PRIORITY.length;
  };
  return images.slice().sort((a, b) => {
    const priority = rank(a) - rank(b);
    return priority || naturalCompare(a.name, b.name);
  })[0];
}

function trackIdFor(serverId, trackUrl) {
  return crypto.createHash('sha256')
    .update(String(serverId) + '\n' + String(trackUrl))
    .digest('hex')
    .slice(0, 24);
}

function revisionFor(entry) {
  const etag = String(entry && entry.etag || '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
  if (etag) return etag;
  const mtime = Math.max(0, Math.round(Number(entry && entry.mtimeMs) || 0));
  const size = Math.max(0, Math.round(Number(entry && entry.size) || 0));
  return mtime.toString(36) + '-' + size.toString(36);
}

function coverMimeFor(urlValue) {
  try {
    const extension = path.extname(decodeURIComponent(new URL(urlValue).pathname)).toLowerCase();
    return IMAGE_MIME.get(extension) || 'application/octet-stream';
  } catch (_) {
    return 'application/octet-stream';
  }
}

class WebdavMusicLibrary {
  constructor(options = {}) {
    this.userDataPath = path.resolve(String(options.userDataPath || process.cwd()));
    this.indexPath = path.join(this.userDataPath, WEBDAV_LIBRARY_FILE);
    this.safeStorage = options.safeStorage || null;
    this.servers = new Map();
    this.tracks = new Map();
    this.order = [];
    this.mediaToken = crypto.randomBytes(24).toString('hex');
    this.protocolInstalled = false;
    this.mutation = Promise.resolve();
    this.scanningServers = new Set();
    this.loadIndex();
  }

  loadIndex() {
    try {
      const stat = fs.statSync(this.indexPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_INDEX_BYTES) return;
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
      if (!parsed || parsed.version !== WEBDAV_LIBRARY_VERSION || !Array.isArray(parsed.servers) || !Array.isArray(parsed.tracks)) return;
      if (/^[a-f0-9]{48}$/i.test(String(parsed.mediaToken || ''))) this.mediaToken = String(parsed.mediaToken).toLowerCase();
      const servers = new Map();
      for (const source of parsed.servers) {
        const id = cleanText(source && source.id, '', 32).toLowerCase();
        const url = normalizedUrl(source && source.url);
        if (!/^[a-f0-9]{12}$/.test(id) || !url || servers.has(id)) continue;
        servers.set(id, {
          id,
          name: cleanText(source.name, source.hostname || 'NAS', MAX_SERVER_NAME),
          url,
          username: cleanText(source.username, '', MAX_CREDENTIAL_LENGTH),
          password: cleanText(source.password, '', MAX_CREDENTIAL_LENGTH),
          allowInsecureTls: source.allowInsecureTls === true,
          createdAt: Math.max(0, Number(source.createdAt) || 0),
          updatedAt: Math.max(0, Number(source.updatedAt) || 0),
          lastScanAt: Math.max(0, Number(source.lastScanAt) || 0),
        });
      }
      const tracks = new Map();
      const order = [];
      for (const source of parsed.tracks.slice(0, MAX_SCAN_TRACKS)) {
        const id = cleanText(source && source.id, '', 24).toLowerCase();
        const serverId = cleanText(source && source.serverId, '', 32).toLowerCase();
        if (!/^[a-f0-9]{24}$/.test(id) || !servers.has(serverId) || tracks.has(id)) continue;
        let trackUrl;
        try { trackUrl = new URL(String(source.url || '')).toString(); } catch (_) { continue; }
        if (!/^https?:$/.test(new URL(trackUrl).protocol)) continue;
        const coverUrl = String(source.coverPath || '').trim();
        const lyricUrl = String(source.lyricPath || '').trim();
        tracks.set(id, {
          id,
          serverId,
          url: trackUrl,
          relativePath: cleanText(source.relativePath, stripExtension(displayEntryName({ url: trackUrl })), 2000),
          name: cleanText(source.name, stripExtension(displayEntryName({ url: trackUrl })), 1000),
          artist: cleanText(source.artist, 'NAS 音乐', 1000),
          album: cleanText(source.album, '', 1000),
          duration: Math.max(0, Number(source.duration) || 0),
          size: Math.max(0, Number(source.size) || 0),
          mtimeMs: Math.max(0, Number(source.mtimeMs) || 0),
          revision: cleanText(source.revision, '', 100),
          coverPath: /^https?:\/\//i.test(coverUrl) ? coverUrl : '',
          lyricPath: /^https?:\/\//i.test(lyricUrl) ? lyricUrl : '',
          importedAt: Math.max(0, Number(source.importedAt) || 0),
        });
        order.push(id);
      }
      this.servers = servers;
      this.tracks = tracks;
      this.order = order;
    } catch (_) {}
  }

  encryptPassword(password) {
    const text = String(password || '');
    if (!text) return '';
    if (this.safeStorage && typeof this.safeStorage.isEncryptionAvailable === 'function' && this.safeStorage.isEncryptionAvailable()) {
      try {
        return 'enc:' + this.safeStorage.encryptString(text).toString('base64');
      } catch (_) {}
    }
    return 'plain:' + Buffer.from(text, 'utf8').toString('base64');
  }

  decryptPassword(stored) {
    const value = String(stored || '');
    if (!value) return '';
    if (value.startsWith('enc:')) {
      if (!this.safeStorage || typeof this.safeStorage.decryptString !== 'function') return '';
      try {
        return this.safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'));
      } catch (_) {
        return '';
      }
    }
    if (value.startsWith('plain:')) {
      try { return Buffer.from(value.slice(6), 'base64').toString('utf8'); } catch (_) { return ''; }
    }
    return value;
  }

  connectionConfig(server) {
    return Object.assign({}, server, { password: this.decryptPassword(server.password) });
  }

  publicServer(server) {
    return {
      id: server.id,
      name: server.name,
      url: server.url,
      username: server.username,
      hasPassword: !!server.password,
      allowInsecureTls: !!server.allowInsecureTls,
      createdAt: server.createdAt,
      updatedAt: server.updatedAt,
      lastScanAt: server.lastScanAt,
      trackCount: this.order.reduce((count, id) => {
        const record = this.tracks.get(id);
        return record && record.serverId === server.id ? count + 1 : count;
      }, 0),
    };
  }

  async persist() {
    const servers = Array.from(this.servers.values());
    const tracks = this.order.map((id) => this.tracks.get(id)).filter(Boolean);
    const payload = {
      version: WEBDAV_LIBRARY_VERSION,
      updatedAt: Date.now(),
      mediaToken: this.mediaToken,
      servers,
      tracks,
    };
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text, 'utf8') > MAX_INDEX_BYTES) {
      throw opError('WEBDAV_INDEX_TOO_LARGE', 'WebDAV 曲库索引过大');
    }
    await fs.promises.mkdir(path.dirname(this.indexPath), { recursive: true });
    const temporary = `${this.indexPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.promises.writeFile(temporary, text, 'utf8');
      await fs.promises.rename(temporary, this.indexPath);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch (_) {}
      throw error;
    }
  }

  queueMutation(operation) {
    const pending = this.mutation.then(operation, operation);
    this.mutation = pending.catch(() => {});
    return pending;
  }

  listServers() {
    const servers = Array.from(this.servers.values())
      .sort((a, b) => naturalCompare(a.name, b.name))
      .map((server) => this.publicServer(server));
    return { ok: true, count: servers.length, servers };
  }

  async testConnection(payload = {}) {
    try {
      const existing = payload.id ? this.servers.get(String(payload.id || '').toLowerCase()) : null;
      const config = this.connectionFromPayload(payload, existing);
      const started = Date.now();
      const entries = await this.propfind(config, config.url, '0');
      const rootEntry = entries.find((entry) => urlKey(entry.url) === urlKey(config.url)) || entries[0] || null;
      return {
        ok: true,
        latencyMs: Date.now() - started,
        rootName: rootEntry ? rootEntry.name : '',
        auth: config.username ? 'basic' : 'anonymous',
      };
    } catch (error) {
      return {
        ok: false,
        error: String(error && (error.code || error.message) || 'WEBDAV_TEST_FAILED'),
        message: cleanText(error && error.message, '连接失败', 500),
      };
    }
  }

  connectionFromPayload(payload, existing) {
    const merged = Object.assign({}, existing || {}, {
      name: cleanText(payload.name, existing && existing.name || 'NAS', MAX_SERVER_NAME),
      url: normalizedUrl(payload.url || (existing && existing.url)),
      username: cleanText(payload.username != null ? payload.username : (existing && existing.username), '', MAX_CREDENTIAL_LENGTH),
      allowInsecureTls: payload.allowInsecureTls != null ? payload.allowInsecureTls === true : !!(existing && existing.allowInsecureTls),
    });
    if (!merged.url) throw opError('WEBDAV_URL_INVALID', '请输入有效的 WebDAV 地址（http 或 https）');
    if (payload.password != null && String(payload.password).length) {
      merged.password = String(payload.password);
    } else if (existing) {
      merged.password = this.decryptPassword(existing.password);
    } else {
      merged.password = '';
    }
    if (merged.password.length > MAX_CREDENTIAL_LENGTH) throw opError('WEBDAV_PASSWORD_TOO_LONG', '密码过长');
    return merged;
  }

  async saveServer(payload = {}) {
    return this.queueMutation(async () => {
      const requestedId = cleanText(payload.id, '', 32).toLowerCase();
      const existing = requestedId ? this.servers.get(requestedId) : null;
      if (requestedId && !existing) return { ok: false, error: 'WEBDAV_SERVER_NOT_FOUND' };
      const config = this.connectionFromPayload(payload, existing);
      const providedPassword = payload.password != null && String(payload.password).length > 0;
      const now = Date.now();
      const server = {
        id: existing ? existing.id : crypto.randomBytes(6).toString('hex'),
        name: config.name || 'NAS',
        url: config.url,
        username: config.username,
        password: providedPassword
          ? this.encryptPassword(String(payload.password))
          : (existing ? existing.password : ''),
        allowInsecureTls: !!config.allowInsecureTls,
        createdAt: existing ? existing.createdAt : now,
        updatedAt: now,
        lastScanAt: existing ? existing.lastScanAt : 0,
      };
      this.servers.set(server.id, server);
      await this.persist();
      return { ok: true, server: this.publicServer(server) };
    });
  }

  async deleteServer(idValue) {
    return this.queueMutation(async () => {
      const id = cleanText(idValue, '', 32).toLowerCase();
      if (!this.servers.has(id)) return { ok: false, error: 'WEBDAV_SERVER_NOT_FOUND' };
      this.servers.delete(id);
      this.order = this.order.filter((trackId) => {
        const record = this.tracks.get(trackId);
        if (!record || record.serverId !== id) return true;
        this.tracks.delete(trackId);
        return false;
      });
      await this.persist();
      return { ok: true, deletedServerId: id, count: this.order.length };
    });
  }

  async propfind(server, rawUrl, depth) {
    const body = Buffer.from(PROPFIND_BODY, 'utf8');
    const response = await openWebdavResponse(server, {
      method: 'PROPFIND',
      url: rawUrl,
      headers: {
        Depth: depth,
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Length': String(body.length),
      },
      body,
    });
    if (response.statusCode !== 207 && response.statusCode !== 200) {
      response.stream.resume();
      throw statusError(response.statusCode);
    }
    const buffer = await readStreamBuffer(response.stream, MAX_XML_BYTES);
    const text = decodeResponseBuffer(buffer, response.headers).toString('utf8');
    const entries = parseMultistatus(text, response.url);
    if (!entries.length && !/<(?:[\w.-]+:)?multistatus\b/i.test(text)) {
      throw opError('WEBDAV_INVALID_RESPONSE', '该地址没有返回 WebDAV 目录信息，请确认 NAS 已开启 WebDAV 服务');
    }
    return entries;
  }

  async scanServer(idValue, options = {}) {
    const id = cleanText(idValue, '', 32).toLowerCase();
    const serverRecord = this.servers.get(id);
    if (!serverRecord) return { ok: false, error: 'WEBDAV_SERVER_NOT_FOUND' };
    if (this.scanningServers.has(id)) return { ok: false, error: 'WEBDAV_SCAN_IN_PROGRESS', message: '这个 NAS 正在扫描中' };
    this.scanningServers.add(id);
    try {
      const server = this.connectionConfig(serverRecord);
      const progress = typeof options.onProgress === 'function' ? options.onProgress : null;
      const started = Date.now();
      const entries = await this.propfind(server, server.url, '1');
      if (!entries.length) throw opError('WEBDAV_EMPTY_ROOT', '该 WebDAV 目录下没有内容');
      const raw = await this.scanTree(server, entries, progress);
      const records = raw.tracks.map((item) => this.rawTrackToRecord(serverRecord, item));
      records.sort((a, b) => naturalCompare(a.relativePath, b.relativePath));
      await this.queueMutation(async () => {
        if (!this.servers.has(id)) return;
        for (const trackId of this.order.slice()) {
          const old = this.tracks.get(trackId);
          if (old && old.serverId === id) this.tracks.delete(trackId);
        }
        const keptOrder = this.order.filter((trackId) => this.tracks.has(trackId));
        const nextOrder = keptOrder.slice();
        for (const record of records) {
          if (this.tracks.has(record.id)) {
            const existingIndex = nextOrder.indexOf(record.id);
            if (existingIndex >= 0) nextOrder.splice(existingIndex, 1);
          }
          this.tracks.set(record.id, record);
          nextOrder.push(record.id);
        }
        this.order = nextOrder;
        const latest = this.servers.get(id);
        if (latest) {
          latest.lastScanAt = Date.now();
          latest.updatedAt = latest.lastScanAt;
        }
        await this.persist();
      });
      const tracks = records.map((record) => this.serializeTrack(record)).filter(Boolean);
      if (progress) {
        progress({
          phase: 'done',
          serverId: id,
          dirs: raw.dirs,
          tracks: tracks.length,
          warnings: raw.warnings,
          truncated: raw.truncated,
        });
      }
      return {
        ok: true,
        serverId: id,
        count: tracks.length,
        dirs: raw.dirs,
        warnings: raw.warnings,
        truncated: raw.truncated,
        elapsedMs: Date.now() - started,
        tracks,
      };
    } catch (error) {
      return {
        ok: false,
        error: String(error && (error.code || error.message) || 'WEBDAV_SCAN_FAILED'),
        message: cleanText(error && error.message, '扫描失败', 500),
      };
    } finally {
      this.scanningServers.delete(id);
    }
  }

  async scanTree(server, rootEntries, progress) {
    const context = {
      pending: [],
      visited: new Set(),
      tracks: [],
      dirs: 0,
      warnings: 0,
      truncated: false,
      fatal: null,
      lastProgressAt: 0,
    };
    const rootKey = urlKey(server.url);
    context.visited.add(rootKey);
    this.collectChildren(context, '', rootEntries, rootKey);

    await new Promise((resolve) => {
      let active = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const report = (currentPath = '') => {
        if (!progress) return;
        const now = Date.now();
        if (context.lastProgressAt && now - context.lastProgressAt < PROGRESS_INTERVAL_MS) return;
        context.lastProgressAt = now;
        progress({
          phase: 'scanning',
          serverId: server.id,
          dirs: context.dirs,
          tracks: context.tracks.length,
          pending: context.pending.length,
          currentPath,
        });
      };
      const pump = () => {
        if (done) return;
        if (context.fatal) return finish();
        while (active < SCAN_CONCURRENCY && context.pending.length && !context.truncated) {
          if (context.dirs >= MAX_SCAN_DIRECTORIES) {
            context.truncated = true;
            context.pending.length = 0;
            break;
          }
          const directory = context.pending.shift();
          context.dirs += 1;
          active += 1;
          this.propfind(server, directory.url, '1')
            .then((entries) => {
              if (context.truncated) return;
              this.collectChildren(context, directory.relativePath, entries, urlKey(directory.url));
            })
            .catch((error) => {
              const code = String(error && (error.code || error.message) || '');
              if (!directory.relativePath || /^WEBDAV_AUTH_|^WEBDAV_FORBIDDEN|^WEBDAV_URL_/.test(code)) {
                context.fatal = error;
                return;
              }
              context.warnings += 1;
            })
            .finally(() => {
              active -= 1;
              report(directory.relativePath);
              pump();
            });
        }
        if (!active && (!context.pending.length || context.truncated)) finish();
      };
      report('');
      pump();
    });

    if (context.fatal) throw context.fatal;
    return {
      tracks: context.tracks.slice(),
      dirs: context.dirs,
      warnings: context.warnings,
      truncated: context.truncated,
    };
  }

  collectChildren(context, parentRelativePath, entries, parentUrlKey) {
    const folders = [];
    const audioFiles = [];
    const images = [];
    const lyrics = new Map();
    for (const entry of entries) {
      if (urlKey(entry.url) === parentUrlKey) continue;
      const name = displayEntryName(entry);
      if (!name) continue;
      const relativePath = parentRelativePath ? parentRelativePath + '/' + name : name;
      if (entry.isDir) {
        if (EXCLUDED_DIRECTORY_RE.test(name) || name.startsWith('.')) continue;
        folders.push({ url: entry.url, relativePath });
        continue;
      }
      const extension = path.extname(name).toLowerCase();
      if (AUDIO_MIME.has(extension)) {
        audioFiles.push({ entry, name, relativePath });
      } else if (IMAGE_MIME.has(extension)) {
        images.push({ entry, name });
      } else if (extension === '.lrc') {
        lyrics.set(stripExtension(name).toLowerCase(), entry.url);
      }
    }
    for (const folder of folders) {
      const key = urlKey(folder.url);
      if (context.visited.has(key)) continue;
      context.visited.add(key);
      context.pending.push(folder);
    }
    const cover = chooseCover(images);
    for (const item of audioFiles) {
      if (context.tracks.length >= MAX_SCAN_TRACKS) {
        context.truncated = true;
        return;
      }
      context.tracks.push({
        entry: item.entry,
        name: item.name,
        relativePath: item.relativePath,
        coverPath: cover ? cover.entry.url : '',
        lyricPath: lyrics.get(stripExtension(item.name).toLowerCase()) || '',
      });
    }
  }

  rawTrackToRecord(server, item) {
    const metadata = parseTrackMetadata(item.name);
    const directory = item.relativePath.includes('/') ? item.relativePath.slice(0, item.relativePath.lastIndexOf('/')) : '';
    const album = directory ? directory.split('/').pop() : '';
    const id = trackIdFor(server.id, item.entry.url);
    return {
      id,
      serverId: server.id,
      url: item.entry.url,
      relativePath: item.relativePath,
      name: metadata.title,
      artist: metadata.artist || 'NAS 音乐',
      album,
      duration: 0,
      size: Math.max(0, Number(item.entry.size) || 0),
      mtimeMs: Math.max(0, Number(item.entry.mtimeMs) || 0),
      revision: revisionFor(item.entry),
      coverPath: item.coverPath || '',
      lyricPath: item.lyricPath || '',
      importedAt: Date.now(),
    };
  }

  serializeTrack(record) {
    if (!record) return null;
    const server = this.servers.get(record.serverId);
    if (!server) return null;
    const revision = encodeURIComponent(record.revision || '0');
    const capability = this.mediaToken;
    const audioUrl = `${WEBDAV_SCHEME}://audio/${record.id}?v=${revision}&cap=${capability}`;
    const coverUrl = record.coverPath
      ? `${WEBDAV_SCHEME}://cover/${record.id}?v=${revision}&cap=${capability}`
      : '';
    return {
      type: 'local',
      source: 'local',
      provider: 'local',
      webdav: true,
      webdavServerId: server.id,
      webdavServerName: server.name,
      id: `webdav:${record.id}`,
      localFileId: record.id,
      localKey: `webdav:${record.id}`,
      localUrl: audioUrl,
      localPath: `${server.name} / ${record.relativePath}`,
      localMissing: false,
      name: record.name,
      title: record.name,
      artist: record.artist || 'NAS 音乐',
      album: record.album || '',
      duration: Math.max(0, Number(record.duration) || 0),
      cover: coverUrl,
      hasLyric: !!record.lyricPath,
      lyricSource: record.lyricPath ? 'sidecar' : '',
    };
  }

  async listTracks() {
    const tracks = [];
    for (let index = 0; index < this.order.length; index += 1) {
      const record = this.tracks.get(this.order[index]);
      const track = this.serializeTrack(record);
      if (track) tracks.push(track);
      if (index > 0 && index % 400 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    return { ok: true, version: WEBDAV_LIBRARY_VERSION, count: tracks.length, tracks };
  }

  async listTracksForServer(idValue) {
    const id = cleanText(idValue, '', 32).toLowerCase();
    if (!this.servers.has(id)) return { ok: false, error: 'WEBDAV_SERVER_NOT_FOUND', count: 0, tracks: [] };
    const tracks = [];
    for (const trackId of this.order) {
      const record = this.tracks.get(trackId);
      if (!record || record.serverId !== id) continue;
      const track = this.serializeTrack(record);
      if (track) tracks.push(track);
    }
    return { ok: true, version: WEBDAV_LIBRARY_VERSION, serverId: id, count: tracks.length, tracks };
  }

  async lyricForTrack(idValue) {
    const id = cleanText(idValue, '', 24).replace(/^webdav:/, '').toLowerCase();
    if (!/^[a-f0-9]{24}$/.test(id)) return { ok: false, localFileId: '', lyric: '', lyricSource: '', error: 'WEBDAV_TRACK_INVALID' };
    const record = this.tracks.get(id);
    if (!record) return { ok: false, localFileId: id, lyric: '', lyricSource: '', error: 'WEBDAV_TRACK_NOT_FOUND' };
    if (!record.lyricPath) return { ok: true, localFileId: id, lyric: '', lyricSource: '' };
    const serverRecord = this.servers.get(record.serverId);
    if (!serverRecord) return { ok: false, localFileId: id, lyric: '', lyricSource: '', error: 'WEBDAV_SERVER_NOT_FOUND' };
    try {
      const server = this.connectionConfig(serverRecord);
      const response = await openWebdavResponse(server, { method: 'GET', url: record.lyricPath });
      if (response.statusCode !== 200 && response.statusCode !== 206) {
        response.stream.resume();
        throw statusError(response.statusCode);
      }
      const buffer = await readStreamBuffer(response.stream, MAX_LYRIC_BYTES);
      const lyric = decodeLyricBuffer(decodeResponseBuffer(buffer, response.headers)).slice(0, MAX_LYRIC_BYTES);
      return { ok: true, localFileId: id, lyric, lyricSource: lyric ? 'sidecar' : '' };
    } catch (error) {
      return {
        ok: false,
        localFileId: id,
        lyric: '',
        lyricSource: '',
        error: String(error && (error.code || error.message) || 'WEBDAV_LYRIC_READ_FAILED'),
      };
    }
  }

  recordForRequest(requestUrl) {
    try {
      const url = new URL(requestUrl);
      const kind = url.hostname === 'audio' ? 'audio' : (url.hostname === 'cover' ? 'cover' : '');
      const id = decodeURIComponent(url.pathname.replace(/^\/+/, '').split('/')[0] || '').toLowerCase();
      if (!kind || !/^[a-f0-9]{24}$/.test(id) || url.searchParams.get('cap') !== this.mediaToken) return null;
      const record = this.tracks.get(id);
      const server = record && this.servers.get(record.serverId);
      if (!record || !server) return null;
      const targetUrl = kind === 'audio' ? record.url : record.coverPath;
      if (!targetUrl) return null;
      let extension = '';
      try { extension = path.extname(decodeURIComponent(new URL(targetUrl).pathname)).toLowerCase(); } catch (_) {}
      if (kind === 'audio' && !AUDIO_MIME.has(extension)) return null;
      if (kind === 'cover' && !IMAGE_MIME.has(extension)) return null;
      return { record, server, kind, targetUrl, extension };
    } catch (_) {
      return null;
    }
  }

  async mediaResponse(request) {
    const method = String(request && request.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: { Allow: 'GET, HEAD', 'X-Content-Type-Options': 'nosniff' },
      });
    }
    const target = this.recordForRequest(request && request.url);
    if (!target) return new Response('Not found', { status: 404, headers: { 'X-Content-Type-Options': 'nosniff' } });
    const range = request.headers && typeof request.headers.get === 'function' ? request.headers.get('range') : '';
    const server = this.connectionConfig(target.server);
    let upstream;
    try {
      upstream = await openWebdavResponse(server, {
        method,
        url: target.targetUrl,
        headers: range ? { Range: String(range) } : {},
      });
    } catch (error) {
      return new Response('WebDAV upstream unavailable', {
        status: 502,
        headers: { 'X-Content-Type-Options': 'nosniff' },
      });
    }
    if (method === 'HEAD' && (upstream.statusCode === 405 || upstream.statusCode === 501)) {
      upstream.stream.resume();
      try {
        upstream = await openWebdavResponse(server, {
          method: 'GET',
          url: target.targetUrl,
          headers: { Range: 'bytes=0-0' },
        });
      } catch (_) {
        return new Response('WebDAV upstream unavailable', { status: 502 });
      }
    }
    if (upstream.statusCode !== 200 && upstream.statusCode !== 206 && upstream.statusCode !== 304 && upstream.statusCode !== 416) {
      upstream.stream.resume();
      return new Response('WebDAV request failed', {
        status: upstream.statusCode === 416 ? 416 : 502,
        headers: { 'X-Content-Type-Options': 'nosniff' },
      });
    }
    const headersOut = {
      'Content-Type': target.kind === 'audio'
        ? (AUDIO_MIME.get(target.extension) || 'application/octet-stream')
        : (IMAGE_MIME.get(target.extension) || 'application/octet-stream'),
      'Accept-Ranges': upstream.headers['accept-ranges'] || 'bytes',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    };
    for (const header of ['content-length', 'content-range', 'last-modified', 'etag']) {
      if (upstream.headers[header]) headersOut[header.replace(/(^|-)([a-z])/g, (_, dash, char) => dash + char.toUpperCase())] = upstream.headers[header];
    }
    const origin = request.headers && typeof request.headers.get === 'function'
      ? String(request.headers.get('origin') || '')
      : '';
    if (/^http:\/\/127\.0\.0\.1:\d+$/i.test(origin)) {
      headersOut['Access-Control-Allow-Origin'] = origin;
      headersOut.Vary = 'Origin';
    }
    const status = upstream.statusCode === 206 ? 206 : (upstream.statusCode === 200 ? 200 : 304);
    if (method === 'HEAD' || upstream.statusCode === 304) {
      upstream.stream.resume();
      return new Response(null, { status, headers: headersOut });
    }
    if (request.signal && typeof request.signal.addEventListener === 'function') {
      request.signal.addEventListener('abort', () => {
        try { upstream.stream.destroy(); } catch (_) {}
      });
    }
    return new Response(Readable.toWeb(upstream.stream), { status, headers: headersOut });
  }

  async installProtocol(protocol) {
    if (this.protocolInstalled) return;
    await protocol.handle(WEBDAV_SCHEME, (request) => this.mediaResponse(request));
    this.protocolInstalled = true;
  }
}

function registerWebdavScheme(protocol) {
  protocol.registerSchemesAsPrivileged([{
    scheme: WEBDAV_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  }]);
}

module.exports = {
  WEBDAV_SCHEME,
  WebdavMusicLibrary,
  parseMultistatus,
  registerWebdavScheme,
};
