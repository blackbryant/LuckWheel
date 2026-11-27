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
  /** Browsers (especially iOS) only allow audio after a tap, so this runs on every tap/keypress. */
  unlock() {
    try {
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state === 'suspended') this.ctx.resume();
    } catch { /* no audio */ }
  },
  ready() { return this.enabled && this.ctx && this.ctx.state === 'running'; },

  beep(freq, dur, type = 'square', vol = 0.06, delay = 0, attack = 0.005) {
    if (!this.ready()) return;
    const t = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator(), gain = this.ctx.createGain();
    osc.type = type; osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(vol, t + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(gain).connect(this.ctx.destination);
    osc.start(t); osc.stop(t + dur + 0.05);
  },

  /** Filtered white noise, used for whooshes and cymbals. */
  noise(dur, vol, delay = 0, filterType = 'highpass', fromHz = 4000, toHz = fromHz) {
    if (!this.ready()) return;
    const c = this.ctx, t = c.currentTime + delay;
    const buf = c.createBuffer(1, Math.ceil(c.sampleRate * dur), c.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    const src = c.createBufferSource(), filter = c.createBiquadFilter(), gain = c.createGain();
    src.buffer = buf;
    filter.type = filterType;
    filter.frequency.setValueAtTime(fromHz, t);
    filter.frequency.exponentialRampToValueAtTime(toHz, t + dur);
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter).connect(gain).connect(c.destination);
    src.start(t); src.stop(t + dur);
  },

  /** Rising sweep + "go" chime when the wheel starts turning. */
  spinStart() {
    if (!this.ready()) return;
    const c = this.ctx, t = c.currentTime;
    const osc = c.createOscillator(), filter = c.createBiquadFilter(), gain = c.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(140, t);
    osc.frequency.exponentialRampToValueAtTime(900, t + 0.55);
    filter.type = 'lowpass'; filter.frequency.value = 1800;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.09, t + 0.08);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
    osc.connect(filter).connect(gain).connect(c.destination);
    osc.start(t); osc.stop(t + 0.65);
    this.noise(0.6, 0.12, 0, 'bandpass', 400, 3000);
    this.beep(880, 0.25, 'triangle', 0.12, 0.5);
    this.beep(1320, 0.4, 'triangle', 0.12, 0.62);
  },

  tick() {
    // At full speed slices pass every frame; cap the rate so it clicks instead of buzzing.
    const now = performance.now();
    if (now - (this.lastTick || 0) < 55) return;
    this.lastTick = now;
    this.beep(1100 + Math.random() * 200, 0.035, 'square', 0.05);
  },

  /** Bell when the wheel stops. */
  stop() {
    this.beep(1568, 0.9, 'sine', 0.16);
    this.beep(2093, 0.7, 'sine', 0.08, 0.01);
    this.beep(3136, 0.4, 'sine', 0.04, 0.02);
  },

  /** Fanfare + cymbal when the winning number is shown. */
  win() {
    const lead = [392, 523, 659, 784];                      // G4 C5 E5 G5
    lead.forEach((f, i) => {
      this.beep(f, 0.18, 'square', 0.07, i * 0.11);
      this.beep(f, 0.18, 'triangle', 0.1, i * 0.11);
    });
    const at = lead.length * 0.11;
    [523, 659, 784, 1047].forEach(f => {                     // sustained C major chord
      this.beep(f, 1.4, 'triangle', 0.09, at, 0.02);
      this.beep(f * 1.003, 1.4, 'sawtooth', 0.025, at, 0.02);
    });
    this.noise(1.2, 0.1, at, 'highpass', 6000, 3000);
  },
};
['pointerdown', 'keydown', 'touchend'].forEach(ev => window.addEventListener(ev, () => Sound.unlock()));

/** Floating "turn sound on" button, shown while the browser is still blocking audio (common on phones). */
function attachSoundButton() {
  const btn = document.createElement('button');
  btn.className = 'sound-btn hidden';
  btn.textContent = '🔇 點我開啟音效';
  btn.addEventListener('click', () => { Sound.unlock(); setTimeout(refresh, 100); });
  document.body.appendChild(btn);
  function refresh() { btn.classList.toggle('hidden', !Sound.enabled || Sound.ctx?.state === 'running'); }
  setInterval(refresh, 1000);
  refresh();
}

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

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
    // While spinning or flashing the result, keep the current slices so the wheel doesn't jump
    // (the server may already have removed the winning number).
    if (!this.spin && !this.highlight) this.items = state.items;
    this.pendingItems = state.items;
    const s = state.spin;
    if (s.isSpinning && s.spinId !== this.finishedSpinId && (!this.spin || this.spin.spinId !== s.spinId)) {
      this.highlight = null;
      this.items = state.items;
      this.spin = { ...s, started: false };
    } else if (!s.isSpinning && !this.spin && !this.highlight) {
      this.rotation = state.rotation;
    }
    this.dirty = true;
  }

  serverNow() { return Date.now() + this.clockOffset; }

  frame() {
    if (this.spin) {
      const s = this.spin;
      const elapsed = this.serverNow() - s.startAt;
      const t = Math.min(1, Math.max(0, elapsed / s.durationMs));
      if (!s.started && elapsed >= 0) {
        s.started = true;
        hideWinner();
        if (t < 0.2) Sound.spinStart(); // skip for devices that joined halfway through
      }
      const ease = 1 - Math.pow(1 - t, 4);
      this.rotation = s.fromRotation + (s.toRotation - s.fromRotation) * ease;
      const seg = this.segmentAtPointer();
      if (t > 0 && seg !== this.lastSegment) { if (this.lastSegment !== -1) Sound.tick(); this.lastSegment = seg; }
      this.draw(true);
      if (t >= 1) {
        this.spin = null;
        this.finishedSpinId = s.spinId;
        this.lastSegment = -1;
        this.highlight = { id: s.winnerId, start: performance.now(), until: performance.now() + 3500 };
        Sound.stop();
        // Let the winning slice flash for a moment before the result pops up.
        setTimeout(() => this.onSpinEnd?.(s), reducedMotion() ? 0 : 900);
      }
    } else if (this.highlight) {
      if (performance.now() >= this.highlight.until) {
        this.highlight = null;
        if (this.pendingItems) this.items = this.pendingItems;
        this.dirty = true;
      }
      this.draw(false);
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
      g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('尚無號碼', 0, 0);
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

      // flash the winning slice after the wheel stops
      if (this.highlight && s.item.id === this.highlight.id) {
        const pulse = 0.5 + 0.5 * Math.sin((performance.now() - this.highlight.start) / 110);
        g.fillStyle = `rgba(255,255,255,${0.15 + pulse * 0.45})`;
        g.fill();
        g.save();
        g.lineWidth = R * 0.035;
        g.strokeStyle = th.bulbs || th.rim;
        g.shadowColor = th.bulbs || '#ffffff'; g.shadowBlur = R * 0.08 * pulse;
        g.stroke();
        g.restore();
      }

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
    m.className = 'modal hidden';
    m.innerHTML = `<div class="card winner-card">
        <div class="winner-label">🎉 開出號碼 🎉</div>
        <div class="bingo-ball"><div class="bingo-face"><span class="winner-name"></span></div></div>
        <div class="muted by"></div>
        <p><button class="primary">關閉</button></p>
      </div>`;
    m.addEventListener('click', e => { if (e.target === m || e.target.tagName === 'BUTTON') hideWinner(); });
    document.body.appendChild(m);
  }
  const el = m.querySelector('.winner-name');
  el.textContent = name;
  // Shrink long text so it still fits on the ball.
  const len = [...String(name)].length;
  el.style.fontSize = len <= 2 ? '' : len <= 3 ? '0.8em' : len <= 5 ? '0.55em' : '0.38em';
  m.querySelector('.by').textContent = by ? `由 ${by} 轉動` : '';

  // Restart the CSS entrance animation every time.
  m.classList.add('hidden');
  void m.offsetWidth;
  m.classList.remove('hidden');
  Sound.win();
  if (!reducedMotion()) confetti();
}

function hideWinner() { document.getElementById('winner-modal')?.classList.add('hidden'); }

/** Full-screen confetti burst in the current theme's colours. */
function confetti() {
  const canvas = document.createElement('canvas');
  canvas.className = 'confetti';
  document.body.appendChild(canvas);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = canvas.width = innerWidth * dpr, H = canvas.height = innerHeight * dpr;
  const g = canvas.getContext('2d');
  const colors = (THEMES[document.body.dataset.theme] || THEMES.classic).colors.concat(['#ffffff', '#ffd700']);
  const parts = [];
  const burst = (x, y, dir, n) => {
    for (let i = 0; i < n; i++) {
      const angle = -Math.PI / 2 + dir * (0.25 + Math.random() * 0.6) + (Math.random() - 0.5) * 0.5;
      const speed = (9 + Math.random() * 11) * dpr;
      parts.push({
        x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
        w: (6 + Math.random() * 6) * dpr, h: (8 + Math.random() * 10) * dpr,
        rot: Math.random() * TAU, vr: (Math.random() - 0.5) * 0.35,
        color: colors[Math.floor(Math.random() * colors.length)], wobble: Math.random() * TAU,
      });
    }
  };
  burst(0, H, 1, 90);        // bottom-left, shooting up and right
  burst(W, H, -1, 90);       // bottom-right, shooting up and left
  burst(W / 2, H * 0.45, 0, 60);
  const start = performance.now(), life = 4000;
  (function step(now) {
    const age = now - start;
    g.clearRect(0, 0, W, H);
    g.globalAlpha = Math.max(0, 1 - Math.max(0, age - life + 1000) / 1000);
    for (const p of parts) {
      p.vy += 0.32 * dpr; p.vx *= 0.99; p.vy *= 0.99;
      p.x += p.vx + Math.sin(p.wobble += 0.1) * dpr; p.y += p.vy; p.rot += p.vr;
      g.save(); g.translate(p.x, p.y); g.rotate(p.rot);
      g.fillStyle = p.color;
      g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.wobble)));
      g.restore();
    }
    if (age < life) requestAnimationFrame(step); else canvas.remove();
  })(start);
}
