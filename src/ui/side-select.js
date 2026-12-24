(() => {
  const START_BUTTONS = new Map([
    ['btn-play-now', 'quick'],
    ['btn-kickoff', 'quick'],
    ['btn-training', 'training']
  ]);
  let active = false;
  let activeMode = 'quick';

  function openSidePicker(mode) {
    if (active) return;
    const api = window.NexusFutsalAPI;
    if (!api) return;
    active = true;
    activeMode = mode;

    const fa = document.documentElement.lang === 'fa' || document.documentElement.dir === 'rtl';
    const labels = fa ? {
      title: 'انتخاب سمت زمین',
      subtitle: 'قبل از شروع مسابقه، طرفی را که می‌خواهی کنترل کنی انتخاب کن.',
      home: 'تیم میزبان',
      away: 'تیم مهمان',
      homeHint: 'سمت چپ زمین',
      awayHint: 'سمت راست زمین',
      cancel: 'بازگشت',
      training: 'حالت تمرین',
      match: 'شروع مسابقه'
    } : {
      title: 'CHOOSE YOUR SIDE',
      subtitle: 'Select which side you want to control before kickoff.',
      home: 'HOME TEAM',
      away: 'AWAY TEAM',
      homeHint: 'Left side',
      awayHint: 'Right side',
      cancel: 'BACK',
      training: 'TRAINING MODE',
      match: 'MATCH'
    };

    const overlay = document.createElement('div');
    overlay.id = 'nexus-side-picker';
    overlay.dir = fa ? 'rtl' : 'ltr';
    overlay.innerHTML = `
      <style>
        #nexus-side-picker{position:fixed;inset:0;z-index:99999;display:grid;place-items:center;padding:18px;background:rgba(3,7,18,.84);backdrop-filter:blur(14px);font-family:inherit;color:#f8fafc}
        #nexus-side-picker .sp-card{width:min(720px,100%);padding:clamp(22px,4vw,38px);border:1px solid rgba(148,163,184,.24);border-radius:24px;background:linear-gradient(145deg,#111827,#080d18);box-shadow:0 28px 90px #0009}
        #nexus-side-picker .sp-kicker{font-size:11px;letter-spacing:3px;color:#38bdf8;font-weight:900}
        #nexus-side-picker h2{margin:10px 0;font-size:clamp(24px,5vw,36px);font-weight:950}
        #nexus-side-picker p{margin:0 0 24px;color:#9ca3af;line-height:1.8}
        #nexus-side-picker .sp-sides{display:grid;grid-template-columns:1fr 1fr;gap:14px}
        #nexus-side-picker .sp-side{min-height:170px;border:1px solid #334155;border-radius:18px;background:linear-gradient(150deg,#1e293b,#0f172a);color:white;cursor:pointer;padding:22px;text-align:center;transition:.18s}
        #nexus-side-picker .sp-side:hover{transform:translateY(-4px);border-color:#38bdf8;box-shadow:0 12px 35px #0ea5e933}
        #nexus-side-picker .sp-side strong{display:block;font-size:20px;margin:12px 0 6px}
        #nexus-side-picker .sp-side small{color:#94a3b8}
        #nexus-side-picker .sp-pitch{height:42px;width:72px;margin:auto;border:2px solid #94a3b8;border-radius:5px;position:relative;background:repeating-linear-gradient(90deg,#14532d 0 12px,#166534 12px 24px)}
        #nexus-side-picker .sp-pitch:after{content:'';position:absolute;left:50%;top:0;bottom:0;border-left:1px solid #bbf7d0}
        #nexus-side-picker .sp-pitch:before{content:'';position:absolute;left:50%;top:50%;width:13px;height:13px;border:1px solid #bbf7d0;border-radius:50%;transform:translate(-50%,-50%)}
        #nexus-side-picker .sp-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:22px;color:#64748b;font-size:12px}
        #nexus-side-picker .sp-back{border:1px solid #334155;border-radius:10px;padding:10px 16px;background:#111827;color:#e2e8f0;cursor:pointer}
        @media(max-width:520px){#nexus-side-picker .sp-sides{grid-template-columns:1fr}#nexus-side-picker .sp-side{min-height:130px}}
      </style>
      <section class="sp-card" role="dialog" aria-modal="true" aria-labelledby="sp-title">
        <div class="sp-kicker">NEXUS FOOTBALL · ${mode === 'training' ? labels.training : labels.match}</div>
        <h2 id="sp-title">${labels.title}</h2>
        <p>${labels.subtitle}</p>
        <div class="sp-sides">
          <button class="sp-side" data-side="home"><div class="sp-pitch"></div><strong>${labels.home}</strong><small>${labels.homeHint}</small></button>
          <button class="sp-side" data-side="away"><div class="sp-pitch"></div><strong>${labels.away}</strong><small>${labels.awayHint}</small></button>
        </div>
        <div class="sp-footer"><span>${mode === 'training' ? labels.training : labels.match}</span><button class="sp-back" type="button">${labels.cancel}</button></div>
      </section>`;

    const close = () => {
      overlay.remove();
      active = false;
    };
    overlay.querySelector('.sp-back').addEventListener('click', close);
    overlay.addEventListener('click', event => {
      if (event.target === overlay) close();
    });
    overlay.querySelectorAll('[data-side]').forEach(button => {
      button.addEventListener('click', () => {
        const side = button.dataset.side;
        close();
        if (mode === 'training') api.startTraining();
        else api.startQuickMatch();
        const playerId = mode === 'training'
          ? (side === 'home' ? 'home_fwd' : 'away_gk')
          : side + '_fwd';
        api.setLocalPlayerId(playerId);
        window.dispatchEvent(new CustomEvent('nexus:side-selected', { detail: { mode, side, playerId } }));
        if (window.parent !== window) window.parent.postMessage({ type: 'NEXUS_FUTSAL_SIDE_SELECTED', mode, side, playerId }, '*');
      });
    });
    document.body.appendChild(overlay);
  }

  document.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || !START_BUTTONS.has(button.id)) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    openSidePicker(START_BUTTONS.get(button.id));
  }, true);

  window.addEventListener('message', event => {
    const data = event.data;
    if (!data || data.type !== 'NEXUS_PHONE_SIDE_SELECTED' || !['home', 'away'].includes(data.side)) return;
    const api = window.NexusFutsalAPI;
    if (!api) return;
    const state = api.getState?.();
    if (state?.screen !== 'playing') {
      if (data.mode === 'training' || activeMode === 'training') api.startTraining();
      else api.startQuickMatch();
    }
    const hostPlayerId = data.hostPlayerId || (data.side === 'home' ? 'away_fwd' : 'home_fwd');
    api.setLocalPlayerId(hostPlayerId);
    document.getElementById('nexus-side-picker')?.remove();
    active = false;
  });

  window.addEventListener('message', event => {
    const data = event.data;
    if (!data || data.type !== 'NEXUS_FORCE_SIDE' || !['home', 'away'].includes(data.side)) return;
    const api = window.NexusFutsalAPI;
    if (api && data.playerId) api.setLocalPlayerId(data.playerId);
  });

  window.NexusSideSelector = { open: openSidePicker };
})();