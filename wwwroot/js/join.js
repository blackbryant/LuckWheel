(() => {
  const params = new URLSearchParams(location.search);
  const roomId = (params.get('room') || '').toUpperCase();

  // Host link: remember the key for this tab, then drop it from the address bar so it isn't shown or shared.
  const hostKeyStore = `wheel:hostkey:${roomId}`;
  let hostKey = params.get('host');
  try {
    if (hostKey) { sessionStorage.setItem(hostKeyStore, hostKey); history.replaceState(null, '', `join.html?room=${roomId}`); }
    else hostKey = sessionStorage.getItem(hostKeyStore);
  } catch { /* private mode */ }

  const tokenKey = `wheel:token:${roomId}`;
  let name = storageGet('wheel:name') || '';
  let deviceId = null;
  let state = null;
  let version = -1;
  let stopped = false;   // set when kicked/replaced so we don't auto-rejoin

  const conn = newConnection();
  const wheel = new WheelView($('#wheel'));
  attachSoundButton();
  wheel.onSpinEnd = s => showWinner(s.winnerName, s.triggeredBy);

  function view(id) {
    ['v-name', 'v-status', 'v-room'].forEach(v => $('#' + v).classList.toggle('hidden', v !== id));
  }

  function status(icon, title, text, retryLabel) {
    $('#st-icon').textContent = icon;
    $('#st-title').textContent = title;
    $('#st-text').textContent = text || '';
    $('#st-retry').classList.toggle('hidden', !retryLabel);
    if (retryLabel) $('#st-retry').textContent = retryLabel;
    view('v-status');
  }

  function askName() {
    $('#name-room').textContent = roomId;
    $('#name-input').value = name;
    $('#name-host-note').textContent = hostKey ? '你將以主持人身分加入，請輸入暱稱' : '請輸入你的暱稱';
    view('v-name');
    $('#name-input').focus();
  }

  async function join() {
    status('⏳', '連線中…');
    try {
      if (conn.state === signalR.HubConnectionState.Disconnected) await conn.start();
      const res = await conn.invoke('Join', roomId, name, storageGet(tokenKey), hostKey);
      if (!res.ok) return showJoinError(res);
      stopped = false;
      storageSet(tokenKey, res.token ?? storageGet(tokenKey));
      deviceId = res.deviceId;
      wheel.clockOffset = await syncClock(conn);
      version = -1;
      apply(res.state);
      view('v-room');
    } catch {
      status('📶', '無法連線', '請確認網路後再試一次。', '重新嘗試');
    }
  }

  function showJoinError(res) {
    switch (res.error) {
      case 'full': return status('🈵', '房間已額滿', `目前 ${res.onlineCount} / ${res.maxParticipants} 人，有人離開後就能加入。`, '重新嘗試');
      case 'locked': return status('🔒', '房間已鎖定', ERROR_TEXT.locked, '重新嘗試');
      case 'banned': return status('⛔', '無法加入', ERROR_TEXT.banned);
      case 'bad_name': return askName();
      default: return status('❓', '找不到房間', ERROR_TEXT.not_found);
    }
  }

  conn.on('State', apply);
  conn.on('Kicked', ({ reason }) => {
    stopped = true;
    conn.stop();
    if (reason === 'banned') status('⛔', '您已被移出房間', '管理員已將您封鎖，無法再加入此房間。');
    else if (reason === 'replaced') status('📱', '已在其他分頁開啟', '這個房間已在另一個分頁或視窗中開啟。', '在這裡繼續');
    else status('👋', '您已被管理員移出房間', '如有需要，可以重新加入。', '重新加入');
  });
  conn.onreconnecting(() => { if (!stopped) toast('連線中斷，重新連線中…'); });
  conn.onreconnected(() => { if (!stopped) join(); });
  conn.onclose(() => { if (!stopped) status('📶', '連線已中斷', '可能是網路不穩或伺服器重新啟動。', '重新連線'); });

  function apply(next) {
    if (next.version < version) return;
    version = next.version;
    state = next;
    applyTheme(next.theme);
    wheel.setTheme(next.theme);
    wheel.setState(next);
    Sound.enabled = next.settings.soundEnabled;

    const isHost = next.hostDeviceId === deviceId;
    const canSpin = isHost || !next.settings.hostOnlyMode;
    $('#r-code').textContent = next.roomId;
    $('#r-host').classList.toggle('hidden', !isHost);
    $('#r-count').textContent = next.onlineCount;
    $('#r-max').textContent = next.settings.maxParticipants;
    $('#r-name').textContent = name;
    $('#r-spin').classList.toggle('hidden', !canSpin);
    $('#r-spin').disabled = next.spin.isSpinning || next.items.length === 0;
    $('#r-hint').textContent = next.spin.isSpinning ? '轉動中…'
      : next.items.length === 0 ? '等待主控台準備號碼'
      : canSpin ? '' : (next.hostName ? `等待主持人 ${next.hostName} 轉動` : '等待主控台轉動');

    $('#r-no-history').classList.toggle('hidden', next.history.length > 0);
    $('#r-history').innerHTML = [...next.history].reverse().slice(0, 20).map(h =>
      `<li><span class="muted">#${h.round}</span><span class="name">${esc(h.winnerName)}</span><span class="muted" style="font-size:.8em">${formatTime(h.timestamp).slice(11)}</span></li>`).join('');
  }

  $('#r-spin').addEventListener('click', () => conn.invoke('Spin').catch(e => toast(errMsg(e))));
  $('#st-retry').addEventListener('click', join);
  $('#name-form').addEventListener('submit', e => {
    e.preventDefault();
    name = $('#name-input').value.trim();
    if (!name) return;
    storageSet('wheel:name', name);
    join();
  });
  $('#r-rename').addEventListener('click', e => {
    e.preventDefault();
    const n = prompt('新的暱稱（1–20 字）', name)?.trim();
    if (n && n.length <= 20) { name = n; storageSet('wheel:name', n); join(); }
  });

  if (!roomId) status('❓', '缺少房間代碼', '請重新掃描 QR Code。');
  else if (!name) askName();
  else join();
})();
