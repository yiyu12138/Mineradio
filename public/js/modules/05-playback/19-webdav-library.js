// ============================================================
//  NAS / WebDAV 音乐库
//  桌面端通过 Electron 主进程扫描 WebDAV 目录并串流播放，
//  不复制音乐文件；曲目会并入本地曲库以便下次启动恢复。
// ============================================================
var webdavState = {
  servers: [],
  editingId: '',
  busy: false,
  progress: null,
  progressUnsubscribe: null
};

function webdavDesktopAvailable() {
  return !!(
    window.desktopWindow &&
    typeof window.desktopWindow.listWebdavServers === 'function' &&
    typeof window.desktopWindow.scanWebdavServer === 'function'
  );
}

function webdavErrorMessage(code, fallback) {
  var messages = {
    UNTRUSTED_SENDER: '桌面通信被拒绝',
    WEBDAV_URL_INVALID: '请输入有效的 WebDAV 地址（http 或 https）',
    WEBDAV_AUTH_FAILED: '登录失败，请检查用户名和密码',
    WEBDAV_FORBIDDEN: '服务器拒绝访问，请检查账号权限',
    WEBDAV_NOT_FOUND: '路径不存在，请检查 WebDAV 地址',
    WEBDAV_METHOD_NOT_ALLOWED: '该地址未启用 WebDAV',
    WEBDAV_TIMEOUT: '连接超时，请检查 NAS 地址和网络',
    WEBDAV_REDIRECT_HOST_MISMATCH: '服务器重定向到了其他主机，已停止',
    WEBDAV_SERVER_NOT_FOUND: '找不到这个 NAS 连接',
    WEBDAV_SCAN_IN_PROGRESS: '这个 NAS 正在扫描中，请稍候',
    WEBDAV_EMPTY_ROOT: '该目录下没有找到内容',
    WEBDAV_PASSWORD_TOO_LONG: '密码过长',
    WEBDAV_INDEX_TOO_LARGE: '曲库索引过大，请连接更小的音乐目录'
  };
  return messages[code] || code || fallback || '操作失败';
}

function setWebdavStatus(message, tone) {
  var el = document.getElementById('webdav-status');
  if (!el) return;
  el.textContent = message || '';
  el.className = 'webdav-status' + (tone ? ' ' + tone : '') + (message ? ' show' : '');
}

function openWebdavModal() {
  if (typeof closeUploadPanel === 'function') closeUploadPanel();
  var modal = document.getElementById('webdav-modal');
  if (!modal) return;
  if (typeof openGsapModal === 'function') openGsapModal(modal);
  else modal.classList.add('show');
  webdavFormReset();
  refreshWebdavServers();
  if (!webdavDesktopAvailable()) {
    setWebdavStatus('WebDAV 串流播放仅支持 Mineradio 桌面版。', 'error');
  }
}

function closeWebdavModal() {
  var modal = document.getElementById('webdav-modal');
  if (!modal) return;
  if (typeof closeGsapModal === 'function') closeGsapModal(modal);
  else modal.classList.remove('show');
}

function webdavFormReset() {
  webdavState.editingId = '';
  ['webdav-name', 'webdav-url', 'webdav-user', 'webdav-pass'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.value = '';
  });
  var insecure = document.getElementById('webdav-insecure');
  if (insecure) insecure.checked = false;
  var pass = document.getElementById('webdav-pass');
  if (pass) pass.placeholder = '密码（可选）';
  var save = document.getElementById('webdav-save-btn');
  if (save) save.textContent = '保存并扫描';
  setWebdavStatus('', '');
}

function webdavFormPayload() {
  return {
    id: webdavState.editingId || '',
    name: (document.getElementById('webdav-name') || {}).value || '',
    url: (document.getElementById('webdav-url') || {}).value || '',
    username: (document.getElementById('webdav-user') || {}).value || '',
    password: (document.getElementById('webdav-pass') || {}).value || '',
    allowInsecureTls: !!(document.getElementById('webdav-insecure') || {}).checked
  };
}

async function refreshWebdavServers() {
  var list = document.getElementById('webdav-server-list');
  if (!list) return;
  if (!webdavDesktopAvailable()) {
    list.innerHTML = '<div class="webdav-empty">桌面版连接 NAS 后可在这里管理曲库。</div>';
    return;
  }
  try {
    var result = await window.desktopWindow.listWebdavServers();
    if (!result || result.ok !== true) {
      list.innerHTML = '<div class="webdav-empty">' + escHtml(webdavErrorMessage(result && result.error)) + '</div>';
      return;
    }
    webdavState.servers = Array.isArray(result.servers) ? result.servers : [];
    renderWebdavServers();
  } catch (e) {
    list.innerHTML = '<div class="webdav-empty">读取 NAS 连接失败</div>';
  }
}

function webdavServerSubline(server) {
  var bits = [];
  try { bits.push(new URL(server.url).host); } catch (e) { bits.push(server.url || ''); }
  if (server.trackCount) bits.push(server.trackCount + ' 首');
  else bits.push('尚未扫描');
  if (server.allowInsecureTls) bits.push('忽略证书');
  return bits.join(' · ');
}

function renderWebdavServers() {
  var list = document.getElementById('webdav-server-list');
  if (!list) return;
  var servers = webdavState.servers || [];
  if (!servers.length) {
    list.innerHTML = '<div class="webdav-empty">还没有连接 NAS。填写下方信息即可添加。</div>';
    return;
  }
  list.innerHTML = servers.map(function (server) {
    var id = escHtml(server.id || '');
    var busy = webdavState.busy && webdavState.progress && webdavState.progress.serverId === server.id;
    return '<div class="webdav-server-item' + (busy ? ' busy' : '') + '" data-server-id="' + id + '">' +
      '<div class="webdav-server-copy">' +
        '<div class="webdav-server-name">' + escHtml(server.name || 'NAS') + '</div>' +
        '<div class="webdav-server-sub">' + escHtml(webdavServerSubline(server)) + '</div>' +
      '</div>' +
      '<div class="webdav-server-actions">' +
        '<button type="button" class="webdav-mini-btn primary" onclick="playWebdavServer(\'' + id + '\')">播放曲库</button>' +
        '<button type="button" class="webdav-mini-btn" onclick="scanWebdavServerById(\'' + id + '\')">重新扫描</button>' +
        '<button type="button" class="webdav-mini-btn" onclick="editWebdavServer(\'' + id + '\')">编辑</button>' +
        '<button type="button" class="webdav-mini-btn danger" onclick="deleteWebdavServer(\'' + id + '\')">删除</button>' +
      '</div>' +
    '</div>';
  }).join('');
}

function editWebdavServer(id) {
  var server = (webdavState.servers || []).filter(function (item) { return item.id === id; })[0];
  if (!server) return;
  webdavState.editingId = server.id;
  var name = document.getElementById('webdav-name');
  var url = document.getElementById('webdav-url');
  var user = document.getElementById('webdav-user');
  var pass = document.getElementById('webdav-pass');
  var insecure = document.getElementById('webdav-insecure');
  if (name) name.value = server.name || '';
  if (url) url.value = server.url || '';
  if (user) user.value = server.username || '';
  if (pass) {
    pass.value = '';
    pass.placeholder = server.hasPassword ? '留空保持原密码' : '密码（可选）';
  }
  if (insecure) insecure.checked = !!server.allowInsecureTls;
  var save = document.getElementById('webdav-save-btn');
  if (save) save.textContent = '保存并重新扫描';
  setWebdavStatus('正在编辑「' + (server.name || 'NAS') + '」', '');
}

async function testWebdavConnectionFromForm() {
  if (!webdavDesktopAvailable()) {
    setWebdavStatus('WebDAV 串流播放仅支持 Mineradio 桌面版。', 'error');
    return;
  }
  var payload = webdavFormPayload();
  if (!payload.url) {
    setWebdavStatus('请先填写 WebDAV 地址', 'error');
    return;
  }
  setWebdavStatus('正在连接…', '');
  try {
    var result = await window.desktopWindow.testWebdavConnection(payload);
    if (result && result.ok === true) {
      setWebdavStatus('连接成功 · ' + (result.latencyMs || 0) + ' ms' + (result.rootName ? ' · ' + result.rootName : ''), 'success');
    } else {
      var code = result && result.error;
      var message = result && result.message;
      setWebdavStatus(message && message !== code ? message : webdavErrorMessage(code, '连接失败'), 'error');
    }
  } catch (e) {
    setWebdavStatus('连接测试失败', 'error');
  }
}

async function saveWebdavServerFromForm() {
  if (!webdavDesktopAvailable()) {
    setWebdavStatus('WebDAV 串流播放仅支持 Mineradio 桌面版。', 'error');
    return;
  }
  var payload = webdavFormPayload();
  if (!payload.url) {
    setWebdavStatus('请先填写 WebDAV 地址', 'error');
    return;
  }
  setWebdavStatus('正在保存…', '');
  try {
    var saved = await window.desktopWindow.saveWebdavServer(payload);
    if (!saved || saved.ok !== true) {
      setWebdavStatus(webdavErrorMessage(saved && saved.error, '保存失败'), 'error');
      return;
    }
    webdavState.editingId = saved.server.id;
    var pass = document.getElementById('webdav-pass');
    if (pass) {
      pass.value = '';
      pass.placeholder = saved.server.hasPassword ? '留空保持原密码' : '密码（可选）';
    }
    await refreshWebdavServers();
    await scanWebdavServerById(saved.server.id, { afterSave: true });
  } catch (e) {
    setWebdavStatus('保存失败', 'error');
  }
}

function webdavProgressText(progress) {
  if (!progress) return '正在扫描…';
  var bits = ['已扫描 ' + (progress.dirs || 0) + ' 个文件夹', '找到 ' + (progress.tracks || 0) + ' 首'];
  if (progress.currentPath) bits.push(progress.currentPath);
  return bits.join(' · ');
}

async function scanWebdavServerById(id, opts) {
  opts = opts || {};
  if (!webdavDesktopAvailable()) return null;
  if (webdavState.busy) {
    setWebdavStatus('已有扫描正在进行，请稍候', 'error');
    return null;
  }
  webdavState.busy = true;
  webdavState.progress = { serverId: id, dirs: 0, tracks: 0, currentPath: '' };
  renderWebdavServers();
  setWebdavStatus('正在扫描 NAS 曲库…', '');
  try {
    var result = await window.desktopWindow.scanWebdavServer(id);
    if (!result || result.ok !== true) {
      var code = result && result.error;
      var message = result && result.message;
      setWebdavStatus(message && message !== code ? message : webdavErrorMessage(code, '扫描失败'), 'error');
      showToast('NAS 扫描失败：' + webdavErrorMessage(code, '请检查连接'));
      return result;
    }
    var detail = '扫描完成：' + (result.count || 0) + ' 首';
    if (result.truncated) detail += '（达到数量上限，结果可能不完整）';
    if (result.warnings) detail += ' · ' + result.warnings + ' 个目录读取失败';
    setWebdavStatus(detail, result.count ? 'success' : 'error');
    showToast(result.count ? ('NAS 曲库已更新：' + result.count + ' 首') : 'NAS 目录里没有找到支持的音频');
    await refreshWebdavServers();
    if (result.count && !opts.afterSave && !opts.silent) {
      // 扫描后不自动替换当前队列，用户点击「播放曲库」再载入。
    }
    return result;
  } catch (e) {
    setWebdavStatus('扫描失败', 'error');
    return null;
  } finally {
    webdavState.busy = false;
    webdavState.progress = null;
    renderWebdavServers();
  }
}

async function playWebdavServer(id) {
  if (!webdavDesktopAvailable()) return;
  setWebdavStatus('正在载入曲库…', '');
  try {
    var result = await window.desktopWindow.listWebdavTracks(id);
    if (!result || result.ok !== true || !Array.isArray(result.tracks) || !result.tracks.length) {
      setWebdavStatus(result && result.error ? webdavErrorMessage(result.error, '曲库为空') : '曲库为空，请先扫描', 'error');
      return;
    }
    closeWebdavModal();
    if (typeof importLocalAudioSongs === 'function') {
      importLocalAudioSongs(result.tracks, { mode: 'webdav-library' });
    }
  } catch (e) {
    setWebdavStatus('载入曲库失败', 'error');
  }
}

async function deleteWebdavServer(id) {
  var server = (webdavState.servers || []).filter(function (item) { return item.id === id; })[0];
  if (!server) return;
  if (!window.confirm('删除 NAS 连接「' + (server.name || 'NAS') + '」及其曲库索引？\n不会删除 NAS 上的音乐文件。')) return;
  try {
    var result = await window.desktopWindow.deleteWebdavServer(id);
    if (!result || result.ok !== true) {
      setWebdavStatus(webdavErrorMessage(result && result.error, '删除失败'), 'error');
      return;
    }
    if (webdavState.editingId === id) webdavFormReset();
    setWebdavStatus('已删除连接', 'success');
    await refreshWebdavServers();
    showToast('已删除 NAS 连接');
  } catch (e) {
    setWebdavStatus('删除失败', 'error');
  }
}

function bindWebdavScanProgress() {
  if (!window.desktopWindow || typeof window.desktopWindow.onWebdavScanProgress !== 'function') return;
  if (webdavState.progressUnsubscribe) webdavState.progressUnsubscribe();
  webdavState.progressUnsubscribe = window.desktopWindow.onWebdavScanProgress(function (payload) {
    if (!webdavState.busy || !payload) return;
    webdavState.progress = payload;
    var text = payload.phase === 'done'
      ? ('扫描完成：' + (payload.tracks || 0) + ' 首')
      : webdavProgressText(payload);
    setWebdavStatus(text, payload.phase === 'done' ? 'success' : '');
    var active = document.querySelector('#webdav-server-list .webdav-server-item.busy .webdav-server-sub');
    if (active) active.textContent = webdavProgressText(payload);
  });
}
bindWebdavScanProgress();
