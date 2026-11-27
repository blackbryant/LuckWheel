(() => {
  const params = new URLSearchParams(location.search);
  const roomId = (params.get('room') || '').toUpperCase();
  const hashKey = new URLSearchParams(location.hash.slice(1)).get('key');
  if (hashKey) {
    storageSet(`wheel:admin:${roomId}`, hashKey);
    history.replaceState(null, '', location.pathname + location.search); // keep the admin key out of the address bar
  }
  const adminKey = hashKey || storageGet(`wheel:admin:${roomId}`);

  const conn = newConnection();
  const wheel = new WheelView($('#wheel'));
  attachSoundButton();
  let state = null;          // AdminState
  let version = -1;
  const selected = new Set();

  function gate(text) {
    $('#gate-text').textContent = text;
    $('#gate').classList.remove('hidden');
    $('#app').classList.add('hidden');
  }

  async function call(method, ...args) {
    try { return await conn.invoke(method, ...args); }
    catch (e) { toast(errMsg(e)); throw e; }
  }

  // ---------- connection ----------

  async function connectAdmin() {
    const res = await conn.invoke('AdminConnect', roomId, adminKey || '');
    if (!res.ok) { gate('找不到房間或沒有管理權限。伺服器重新啟動後房間會消失，請回首頁建立新房間。'); return false; }
    wheel.clockOffset = await syncClock(conn);
    apply(res.state);
    $('#gate').classList.add('hidden');
    $('#app').classList.remove('hidden');
    return true;
  }

  conn.on('AdminState', apply);
  conn.onreconnecting(() => toast('連線中斷，重新連線中…'));
  conn.onreconnected(() => { version = -1; connectAdmin(); });
  conn.onclose(() => gate('與伺服器的連線已中斷，請重新整理頁面。'));

  wheel.onSpinEnd = s => showWinner(s.winnerName, s.triggeredBy);

  // ---------- render ----------

  function apply(next) {
    if (next.room.version < version) return;
    version = next.room.version;
    state = next;
    const r = next.room;
    applyTheme(r.theme);
    wheel.setTheme(r.theme);
    wheel.setState(r);
    Sound.enabled = r.settings.soundEnabled;

    $('#room-code').textContent = r.roomId;
    $('#top-count').textContent = $('#c-count').textContent = r.onlineCount;
    $('#top-max').textContent = $('#c-max').textContent = r.settings.maxParticipants;
    $('#top-locked').classList.toggle('hidden', !r.settings.isLocked);
    $('#btn-spin').disabled = r.spin.isSpinning || r.items.length === 0;
    $('#host-line').textContent = r.hostName
      ? `目前主持人：${r.hostName}` + (r.settings.hostOnlyMode ? '' : '（開放模式，所有人都可轉動）')
      : (r.settings.hostOnlyMode ? '尚未指定主持人，只有主控台可轉動' : '開放模式，所有連線裝置都可轉動');

    renderItems(r);
    renderConnections(next);
    renderSettings(r);
    renderHistory(r);
    if (!$('#qr-modal').classList.contains('hidden') && qrMode === 'host') showQr('host'); // host key may have changed
  }

  // ---------- items ----------

  let items = [];
  function renderItems(r) {
    // Don't overwrite a row the admin is typing in.
    if ($('#item-list').contains(document.activeElement)) return;
    items = r.items.map(i => ({ ...i }));
    $('#item-count').textContent = items.length;
    $('#item-list').innerHTML = items.map((it, idx) => `
      <li class="item-row" data-idx="${idx}">
        <input type="color" data-f="color" value="${esc(it.color || wheel.segments()[idx]?.color || '#888888')}" title="顏色">
        <input type="text" data-f="name" value="${esc(it.name)}" maxlength="40">
        <input type="number" data-f="weight" value="${it.weight}" min="0.1" step="0.1" title="權重">
        <button class="small danger" data-del>刪除</button>
      </li>`).join('');
  }

  function pushItems() { return call('SetItems', items).catch(() => {}); }

  $('#item-list').addEventListener('change', e => {
    const li = e.target.closest('li'); if (!li) return;
    const it = items[+li.dataset.idx], f = e.target.dataset.f;
    if (f === 'name') it.name = e.target.value;
    if (f === 'weight') it.weight = Math.max(0.1, parseFloat(e.target.value) || 1);
    if (f === 'color') it.color = e.target.value;
    pushItems();
  });
  $('#item-list').addEventListener('click', e => {
    if (!e.target.matches('[data-del]')) return;
    items.splice(+e.target.closest('li').dataset.idx, 1);
    pushItems();
  });
  $('#add-form').addEventListener('submit', e => {
    e.preventDefault();
    const name = $('#add-name').value.trim();
    if (!name) return;
    items.push({ id: '', name, weight: Math.max(0.1, parseFloat($('#add-weight').value) || 1), color: null });
    $('#add-name').value = '';
    pushItems();
  });
  $('#btn-shuffle').addEventListener('click', () => {
    for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
    pushItems();
  });
  $('#btn-clear-items').addEventListener('click', () => {
    if (items.length && confirm('確定要清空所有號碼？')) { items = []; pushItems(); }
  });

  // CSV import: try strict UTF-8 first (with or without BOM), fall back to Big5 for Excel exports.
  async function importCsv(file) {
    const buf = await file.arrayBuffer();
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
    catch { text = new TextDecoder('big5').decode(buf); }
    text = text.replace(/^﻿/, '');
    const parsed = Papa.parse(text, { header: true, skipEmptyLines: true, transformHeader: h => h.trim().toLowerCase() });
    if (!parsed.meta.fields?.includes('name')) { toast('CSV 需要有 name 欄位'); return; }
    const rows = parsed.data
      .map(r => ({
        id: '',
        name: String(r.name ?? '').trim(),
        weight: Math.max(0.1, parseFloat(r.weight) || 1),
        color: /^#[0-9a-f]{6}$/i.test(String(r.color ?? '').trim()) ? r.color.trim() : null,
      }))
      .filter(r => r.name);
    if (!rows.length) { toast('CSV 沒有可匯入的資料'); return; }
    const replace = !items.length || confirm(`讀到 ${rows.length} 筆。按「確定」取代目前號碼，按「取消」附加到號碼後面。`);
    items = replace ? rows : items.concat(rows);
    await pushItems();
    toast(`已匯入 ${rows.length} 筆`);
  }

  $('#csv-file').addEventListener('change', e => { if (e.target.files[0]) importCsv(e.target.files[0]); e.target.value = ''; });
  const drop = $('#drop');
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) importCsv(e.dataTransfer.files[0]); });

  function download(filename, text) {
    const blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: filename });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  $('#btn-sample').addEventListener('click', () =>
    download('wheel-sample.csv', 'name,weight,color\n1,1,\n2,1,\n3,1,\n4,1,\n5,1,\n'));

  // ---------- connections: limit, lock, kick, ban ----------

  function renderConnections(s) {
    const r = s.room;
    if (document.activeElement !== $('#max-input')) $('#max-input').value = r.settings.maxParticipants;
    $('#s-reserve').checked = r.settings.reserveHostSlot;
    $('#s-locked').checked = r.settings.isLocked;

    const over = r.onlineCount > r.settings.maxParticipants;
    $('#over-limit').classList.toggle('hidden', !over);
    if (over) $('#over-limit').textContent =
      `目前在線 ${r.onlineCount} 人，已超過上限 ${r.settings.maxParticipants} 人。不會自動踢人，但在人數降到上限以下前不接受新連線。`;

    const ids = new Set(s.participants.map(p => p.deviceId));
    for (const id of [...selected]) if (!ids.has(id)) selected.delete(id);

    $('#no-participants').classList.toggle('hidden', s.participants.length > 0);
    $('#participant-list').innerHTML = s.participants.map(p => `
      <li data-id="${esc(p.deviceId)}">
        <input type="checkbox" data-sel ${selected.has(p.deviceId) ? 'checked' : ''}>
        <span class="dot ${p.online ? '' : 'away'}" title="${p.online ? '在線' : '重新連線中'}"></span>
        <span class="name">${esc(p.name)} <span class="muted" style="font-size:.8em">#${esc(p.deviceId.slice(-4))}</span>
          ${p.isHost ? '<span class="badge">主持人</span>' : ''}</span>
        <button class="small" data-act="host">${p.isHost ? '解除主持人' : '設為主持人'}</button>
        <button class="small danger" data-act="kick">踢出</button>
        <button class="small danger" data-act="ban">封鎖</button>
      </li>`).join('');
    updateSelCount();

    $('#no-banned').classList.toggle('hidden', s.banned.length > 0);
    $('#banned-list').innerHTML = s.banned.map(b => `
      <li data-id="${esc(b.deviceId)}">
        <span class="name">${esc(b.name)} <span class="muted" style="font-size:.8em">#${esc(b.deviceId.slice(-4))} · ${formatTime(b.bannedAt)}</span></span>
        <button class="small" data-act="unban">解除封鎖</button>
      </li>`).join('');
  }

  function updateSelCount() {
    $('#sel-count').textContent = selected.size;
    $('#btn-kick-selected').disabled = selected.size === 0;
  }

  function participant(id) { return state.participants.find(p => p.deviceId === id); }
  function label(p) { return `「${p.name}」(#${p.deviceId.slice(-4)})`; }

  $('#participant-list').addEventListener('change', e => {
    if (!e.target.matches('[data-sel]')) return;
    const id = e.target.closest('li').dataset.id;
    e.target.checked ? selected.add(id) : selected.delete(id);
    updateSelCount();
  });
  $('#participant-list').addEventListener('click', e => {
    const act = e.target.dataset.act; if (!act) return;
    const p = participant(e.target.closest('li').dataset.id); if (!p) return;
    if (act === 'host') call('SetHost', p.isHost ? null : p.deviceId).catch(() => {});
    if (act === 'kick' && confirm(`確定要踢出 ${label(p)}？\n對方之後仍可重新掃碼加入。`))
      call('Kick', [p.deviceId], false).then(() => toast(`已踢出 ${p.name}`)).catch(() => {});
    if (act === 'ban' && confirm(`確定要踢出並封鎖 ${label(p)}？\n對方將無法再加入此房間。`))
      call('Kick', [p.deviceId], true).then(() => toast(`已封鎖 ${p.name}`)).catch(() => {});
  });
  $('#banned-list').addEventListener('click', e => {
    if (e.target.dataset.act === 'unban') call('Unban', e.target.closest('li').dataset.id).catch(() => {});
  });
  $('#btn-kick-selected').addEventListener('click', () => {
    const ids = [...selected];
    if (!ids.length || !confirm(`確定要踢出選取的 ${ids.length} 位？`)) return;
    call('Kick', ids, false).then(() => { selected.clear(); toast(`已踢出 ${ids.length} 位`); }).catch(() => {});
  });
  $('#btn-kick-all').addEventListener('click', () => {
    const includeHost = $('#kick-all-host').checked;
    if (!confirm(includeHost ? '確定要踢出所有連線裝置（含主持人）？' : '確定要踢出所有參與者（保留主持人）？')) return;
    call('KickAll', includeHost).then(() => toast('已清場')).catch(() => {});
  });

  function updateSettings(patch) { return call('UpdateSettings', { ...state.room.settings, ...patch }).catch(() => {}); }

  $('#max-form').addEventListener('submit', e => {
    e.preventDefault();
    const n = parseInt($('#max-input').value, 10);
    if (!(n >= 1 && n <= 500)) { toast('請輸入 1–500'); return; }
    updateSettings({ maxParticipants: n }).then(() => $('#max-input').blur());
  });
  $('#s-reserve').addEventListener('change', e => updateSettings({ reserveHostSlot: e.target.checked }));
  $('#s-locked').addEventListener('change', e => updateSettings({ isLocked: e.target.checked }));

  // ---------- settings ----------

  $('#theme-grid').innerHTML = Object.entries(THEMES).map(([key, t]) =>
    `<button data-theme-key="${key}">${t.colors.slice(0, 4).map(c => `<span class="dot" style="background:${c}"></span>`).join(' ')}<br>${t.label}</button>`).join('');
  $('#theme-grid').addEventListener('click', e => {
    const b = e.target.closest('[data-theme-key]');
    if (b) call('SetTheme', b.dataset.themeKey).catch(() => {});
  });

  function renderSettings(r) {
    document.querySelectorAll('[data-theme-key]').forEach(b => b.classList.toggle('active', b.dataset.themeKey === r.theme));
    document.querySelector(`input[name=mode][value=${r.settings.hostOnlyMode ? 'host' : 'open'}]`).checked = true;
    $('#s-remove').checked = r.settings.removeWinner;
    $('#s-sound').checked = r.settings.soundEnabled;
  }
  document.querySelectorAll('input[name=mode]').forEach(el =>
    el.addEventListener('change', () => updateSettings({ hostOnlyMode: el.value === 'host' })));
  $('#s-remove').addEventListener('change', e => updateSettings({ removeWinner: e.target.checked }));
  $('#s-sound').addEventListener('change', e => updateSettings({ soundEnabled: e.target.checked }));

  // ---------- history ----------

  function renderHistory(r) {
    $('#no-history').classList.toggle('hidden', r.history.length > 0);
    $('#history-body').innerHTML = [...r.history].reverse().map(h =>
      `<tr><td>${h.round}</td><td>${formatTime(h.timestamp)}</td><td>${esc(h.winnerName)}</td><td>${esc(h.triggeredBy)}</td></tr>`).join('');
  }
  $('#btn-export').addEventListener('click', () => {
    const q = v => `"${String(v).replace(/"/g, '""')}"`;
    const lines = ['輪次,時間,號碼,觸發者', ...state.room.history.map(h =>
      [h.round, formatTime(h.timestamp), h.winnerName, h.triggeredBy].map(q).join(','))];
    download(`wheel-${roomId}-history.csv`, lines.join('\n'));
  });
  $('#btn-clear-history').addEventListener('click', () => {
    if (confirm('確定要清除所有紀錄？')) call('ClearHistory').catch(() => {});
  });

  // ---------- spin, tabs, QR ----------

  $('#btn-spin').addEventListener('click', () => call('Spin').catch(() => {}));

  function openTab(tab) {
    document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('active', x.dataset.tab === tab));
    document.querySelectorAll('[data-panel]').forEach(p => p.classList.toggle('hidden', p.dataset.panel !== tab));
  }
  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => openTab(b.dataset.tab)));
  if (document.querySelector(`[data-panel="${params.get('tab')}"]`)) openTab(params.get('tab'));

  let qrMode = null;
  function showQr(mode) {
    qrMode = mode;
    const base = `${location.origin}/join.html?room=${roomId}`;
    const url = mode === 'host' ? `${base}&host=${state.hostKey}` : base;
    $('#qr-title').textContent = mode === 'host' ? '主持人專屬 QR Code' : `掃碼加入房間 ${roomId}`;
    $('#qr-note').textContent = mode === 'host'
      ? '用這個連結加入的裝置會自動成為主持人，房間額滿或鎖定時也能加入。請勿公開。'
      : '用手機相機掃描即可加入。';
    $('#qr-regen').classList.toggle('hidden', mode !== 'host');
    $('#qr-local-warn').classList.toggle('hidden', !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname));
    $('#qr-url').href = url;
    $('#qr-url').textContent = mode === 'host' ? url.replace(state.hostKey, state.hostKey.slice(0, 4) + '…') : url;
    $('#qr-box').innerHTML = '';
    const size = Math.min(window.innerWidth - 96, window.innerHeight - 320, 420);
    new QRCode($('#qr-box'), { text: url, width: Math.max(160, size), height: Math.max(160, size), correctLevel: QRCode.CorrectLevel.M });
    $('#qr-modal').classList.remove('hidden');
  }
  $('#btn-qr').addEventListener('click', () => showQr('join'));
  $('#btn-host-qr').addEventListener('click', () => showQr('host'));
  $('#qr-close').addEventListener('click', () => { qrMode = null; $('#qr-modal').classList.add('hidden'); });
  $('#qr-copy').addEventListener('click', () => navigator.clipboard?.writeText($('#qr-url').href).then(() => toast('已複製'), () => toast('無法複製')));
  $('#qr-regen').addEventListener('click', () => {
    if (confirm('重新產生後，舊的主持人連結將失效（已成為主持人的裝置不受影響）。')) call('RegenerateHostKey').catch(() => {});
  });

  // ---------- start ----------

  if (!roomId) { gate('網址缺少房間代碼。'); return; }
  conn.start()
    .then(connectAdmin)
    .catch(() => gate('無法連線到伺服器，請稍後重新整理。'));
})();
