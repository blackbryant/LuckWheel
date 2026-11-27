// Shared by admin.html and join.html: themes, wheel renderer, sound, clock sync, small helpers.

const TAU = Math.PI * 2;

const THEMES = {
  classic: { label: '經典嘉年華', colors: ['#e63946', '#ffb703', '#1d70b8', '#2a9d8f', '#f77f00', '#8338ec'],
    rim: '#c1121f', hub: '#ffb703', pointer: '#1d1d1d', bulbs: '#fff6a8', glow: false },
  neon: { label: '賽博霓虹', colors: ['#00f0ff', '#ff00c8', '#3d5afe', '#7cff00', '#b026ff', '#ff6b00'],
    rim: '#00f0ff', hub: '#ff00c8', pointer: '#ffffff', bulbs: null, glow: true },
  minimal: { label: '極簡商務', colors: ['#7d9cb8', '#2f5d8a', '#4fa3a5', '#a7b8c8', '#1e3a5f', '#86b5a8'],
    rim: '#d4dae1', hub: '#ffffff', pointer: '#1f2933', bulbs: null, glow: false },
  luxury: { label: '奢華金黑', colors: ['#1c1a16', '#d4af37', '#2e2618', '#b8963a', '#111111', '#e6c86e'],
    rim: '#d4af37', hub: '#d4af37', pointer: '#f3e5c0', bulbs: '#fff2c4', glow: false },
  macaron: { label: '柔和馬卡龍', colors: ['#ffb5a7', '#b8e0d2', '#cdb4db', '#fff1a8', '#a2d2ff', '#ffc8dd'],
    rim: '#ffffff', hub: '#ffffff', pointer: '#ff8fa3', bulbs: null, glow: false },
};

const ERROR_TEXT = {
  not_found: '找不到這個房間，可能已結束或代碼錯誤。',
  bad_name: '暱稱需為 1–20 個字。',
  full: '房間已額滿，請稍後再試。',
  locked: '房間已鎖定，暫不開放加入。',
  banned: '您已無法加入此房間。',
};

function $(sel, root = document) { return root.querySelector(sel); }

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function errMsg(e) {
  const m = String(e?.message ?? e);
  const i = m.indexOf('HubException: ');
  return i >= 0 ? m.slice(i + 14) : '連線發生問題，請再試一次';
}

let toastTimer;
function toast(text) {
  let el = document.getElementById('toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

function storageGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function storageSet(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode */ } }
function storageDel(key) { try { localStorage.removeItem(key); } catch { /* private mode */ } }

function formatTime(ms) {
  const d = new Date(ms), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function newConnection() {
  return new signalR.HubConnectionBuilder()
    .withUrl('/hub/room')
    .withAutomaticReconnect([0, 1000, 2000, 5000, 5000, 10000, 10000, 15000])
    .build();
}

/** Estimates (server clock − local clock) in ms, using the lowest-latency of a few samples. */
async function syncClock(conn) {
  let best = { rtt: Infinity, offset: 0 };
  for (let i = 0; i < 4; i++) {
    const t0 = Date.now();
    const server = await conn.invoke('Now');
    const t1 = Date.now();
    if (t1 - t0 < best.rtt) best = { rtt: t1 - t0, offset: server - (t0 + t1) / 2 };
  }
  return best.offset;
}

// ---------- sound ----------

const Sound = {
  ctx: null,
  enabled: true,
  unlock() {
    if (this.ctx) return;
    try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { /* no audio */ }
  },
  beep(freq, dur, type = 'square', vol = 0.06, delay = 0) {
    if (!this.enabled || !this.ctx) return;
    const t = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator(), gain = this.ctx.createGain();
    osc.type = type; osc.frequency.value = freq;
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(gain).connect(this.ctx.destination);
    osc.start(t); osc.stop(t + dur);
  },
  tick() { this.beep(1200, 0.03); },
  win() { [523, 659, 784, 1047].forEach((f, i) => this.beep(f, 0.35, 'triangle', 0.12, i * 0.12)); },
};
['pointerdown', 'keydown'].forEach(ev => window.addEventListener(ev, () => Sound.unlock(), { once: true }));

// ---------- wheel ----------

class WheelView {
  constructor(canvas) {
    this.canvas = canvas;
    this.g = canvas.getContext('2d');
    this.items = [];
    this.theme = THEMES.classic;
    this.rotation = 0;
    this.spin = null;          // { spinId, fromRotation, toRotation, startAt, durationMs, winnerName }
    this.clockOffset = 0;
    this.onSpinEnd = null;
    this.lastSegment = -1;
    this.finishedSpinId = 0;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    requestAnimationFrame(t => this.frame(t));
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.dirty = true;
  }

  setTheme(key) { this.theme = THEMES[key] || THEMES.classic; this.dirty = true; }

  /** Applies room state. While an animation runs, the wheel keeps its current items so it doesn't jump. */
  setState(state) {
    if (!this.spin) this.items = state.items;
    this.pendingItems = state.items;
    const s = state.spin;
    if (s.isSpinning && s.spinId !== this.finishedSpinId && (!this.spin || this.spin.spinId !== s.spinId)) {
      this.items = state.items;
      this.spin = { ...s };
    } else if (!s.isSpinning && !this.spin) {
      this.rotation = state.rotation;
    }
    this.dirty = true;
  }

  serverNow() { return Date.now() + this.clockOffset; }

  frame() {
    if (this.spin) {
      const s = this.spin;
      const t = Math.min(1, Math.max(0, (this.serverNow() - s.startAt) / s.durationMs));
      const ease = 1 - Math.pow(1 - t, 4);
      this.rotation = s.fromRotation + (s.toRotation - s.fromRotation) * ease;
      const seg = this.segmentAtPointer();
      if (t > 0 && seg !== this.lastSegment) { if (this.lastSegment !== -1) Sound.tick(); this.lastSegment = seg; }
      this.draw(true);
      if (t >= 1) {
        this.spin = null;
        this.finishedSpinId = s.spinId;
        this.lastSegment = -1;
        if (this.pendingItems) this.items = this.pendingItems;
        this.dirty = true;
        this.onSpinEnd?.(s);
      }
    } else if (this.dirty) {
      this.draw(false);
    }
    requestAnimationFrame(t => this.frame(t));
  }

  segments() {
    const total = this.items.reduce((a, i) => a + i.weight, 0);
    let acc = 0;
    return this.items.map((item, i) => {
      const start = acc / total * TAU;
      acc += item.weight;
      let color = item.color || this.theme.colors[i % this.theme.colors.length];
      if (!item.color && i === this.items.length - 1 && i > 0 && i % this.theme.colors.length === 0)
        color = this.theme.colors[1]; // avoid same colour next to the first slice
      return { item, start, end: acc / total * TAU, color };
    });
  }

  segmentAtPointer() {
    const a = ((-this.rotation % TAU) + TAU) % TAU;
    return this.segments().findIndex(s => a >= s.start && a < s.end);
  }

  draw(spinning) {
    this.dirty = false;
    const g = this.g, W = this.canvas.width, th = this.theme;
    const cx = W / 2, cy = W / 2, R = W / 2 * 0.86;
    g.clearRect(0, 0, W, this.canvas.height);

    g.save();
    g.translate(cx, cy);

    // rim
    g.beginPath(); g.arc(0, 0, R + R * 0.06, 0, TAU);
    g.fillStyle = th.rim;
    if (th.glow) { g.shadowColor = th.rim; g.shadowBlur = R * 0.12; }
    g.fill();
    g.shadowBlur = 0;

    g.rotate(this.rotation);
    if (this.items.length === 0) {
      g.beginPath(); g.arc(0, 0, R, 0, TAU); g.fillStyle = '#bbb'; g.fill();
      g.rotate(-this.rotation);
      g.fillStyle = '#fff'; g.font = `600 ${R * 0.1}px ${getComputedStyle(document.body).fontFamily}`;
      g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('尚無名單', 0, 0);
      g.restore();
      this.drawPointer(cx, cy, R);
      return;
    }

    const font = getComputedStyle(document.body).fontFamily;
    for (const s of this.segments()) {
      const a0 = s.start - Math.PI / 2, a1 = s.end - Math.PI / 2;
      g.beginPath(); g.moveTo(0, 0); g.arc(0, 0, R, a0, a1); g.closePath();
      g.fillStyle = s.color; g.fill();
      g.lineWidth = Math.max(1, R * 0.006);
      g.strokeStyle = th.glow ? '#07070d' : 'rgba(255,255,255,.55)';
      g.stroke();

      // label
      const mid = (a0 + a1) / 2, arc = (s.end - s.start) * R * 0.6;
      const size = Math.max(9, Math.min(R * 0.085, arc * 0.55));
      g.save();
      g.rotate(mid);
      g.fillStyle = textColorFor(s.color);
      g.font = `700 ${size}px ${font}`;
      g.textAlign = 'right'; g.textBaseline = 'middle';
      g.fillText(fitText(g, s.item.name, R * 0.68), R * 0.92, 0);
      g.restore();
    }
    g.rotate(-this.rotation);

    // marquee bulbs
    if (th.bulbs) {
      const n = 24, phase = spinning ? Math.floor(performance.now() / 120) % 2 : 0;
      for (let i = 0; i < n; i++) {
        const a = i / n * TAU;
        g.beginPath(); g.arc(Math.cos(a) * R * 1.03, Math.sin(a) * R * 1.03, R * 0.018, 0, TAU);
        g.fillStyle = (i + phase) % 2 ? th.bulbs : 'rgba(255,255,255,.35)';
        g.fill();
      }
    }

    // hub
    g.beginPath(); g.arc(0, 0, R * 0.12, 0, TAU);
    g.fillStyle = th.hub; g.fill();
    g.lineWidth = R * 0.02; g.strokeStyle = th.rim; g.stroke();
    g.restore();

    this.drawPointer(cx, cy, R);
  }

  drawPointer(cx, cy, R) {
    const g = this.g, th = this.theme;
    g.save();
    g.translate(cx, cy - R - R * 0.02);
    g.beginPath();
    g.moveTo(-R * 0.07, -R * 0.08); g.lineTo(R * 0.07, -R * 0.08); g.lineTo(0, R * 0.1); g.closePath();
    g.fillStyle = th.pointer;
    g.shadowColor = 'rgba(0,0,0,.35)'; g.shadowBlur = R * 0.03;
    g.fill();
    g.restore();
  }
}

function textColorFor(hex) {
  const n = parseInt(hex.slice(1), 16), r = n >> 16 & 255, g = n >> 8 & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 160 ? '#1d1d1d' : '#ffffff';
}

function fitText(g, text, maxWidth) {
  if (g.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && g.measureText(t + '…').width > maxWidth) t = t.slice(0, -1);
  return t + '…';
}

function applyTheme(key) { document.body.dataset.theme = THEMES[key] ? key : 'classic'; }

function showWinner(name, by) {
  let m = document.getElementById('winner-modal');
  if (!m) {
    m = document.createElement('div');
    m.id = 'winner-modal';
    m.className = 'modal';
    m.innerHTML = `<div class="card"><div class="muted">🎉 恭喜中獎 🎉</div><div class="winner-name"></div>
      <div class="muted by"></div><p><button class="primary">關閉</button></p></div>`;
    m.addEventListener('click', e => { if (e.target === m || e.target.tagName === 'BUTTON') m.classList.add('hidden'); });
    document.body.appendChild(m);
  }
  m.querySelector('.winner-name').textContent = name;
  m.querySelector('.by').textContent = by ? `由 ${by} 轉動` : '';
  m.classList.remove('hidden');
  Sound.win();
}
