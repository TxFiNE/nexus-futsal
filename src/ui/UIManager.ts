import { MatchEngine } from '../core/MatchEngine';
import { COLOR_SWATCHES, getTeamById, TEAMS } from '../core/teams';
import { t } from '../i18n/translations';
import type { Difficulty, GraphicsQuality, MatchPhase, ScreenState, TeamSide } from '../types';

export class UIManager {
  private root: HTMLElement;
  private isTouchDevice: boolean;
  private bannerTimeout = 0;

  // Cached HUD elements
  private hudLayer!: HTMLElement;
  private touchLayer!: HTMLElement;
  private modalContainer!: HTMLElement;
  private titleScreen!: HTMLElement;
  private sbHomeColor!: HTMLElement;
  private sbHomeName!: HTMLElement;
  private sbHomeScore!: HTMLElement;
  private sbAwayColor!: HTMLElement;
  private sbAwayName!: HTMLElement;
  private sbAwayScore!: HTMLElement;
  private sbClock!: HTMLElement;
  private playerNameEl!: HTMLElement;
  private playerNumEl!: HTMLElement;
  private staminaFillEl!: HTMLElement;
  private powerTrackEl!: HTMLElement;
  private powerFillEl!: HTMLElement;
  private centerBannerEl!: HTMLElement;
  private replayBugEl!: HTMLElement;
  private hintEl!: HTMLElement;
  private muteBtnEl!: HTMLElement;

  constructor(private engine: MatchEngine) {
    this.root = document.getElementById('ui-layer')!;
    this.isTouchDevice =
      window.matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
    this.buildShell();
    this.renderAll();
  }

  private clickSfx(): void {
    this.engine.audio.unlockAndStartBgm();
    this.engine.audio.playSfx('ui_click', 0.7, 0.04);
  }

  private buildShell(): void {
    this.root.innerHTML = `
      <div id="screen-title" class="interactive"></div>
      <div id="hud-layer" class="hidden">
        <div class="hud-top">
          <div class="scoreboard">
            <div class="sb-team">
              <span class="sb-color" id="sb-home-color"></span>
              <span id="sb-home-name">NXS</span>
              <span class="sb-score" id="sb-home-score">0</span>
            </div>
            <div class="sb-clock" id="sb-clock">03:00</div>
            <div class="sb-team">
              <span class="sb-score" id="sb-away-score">0</span>
              <span id="sb-away-name">OBS</span>
              <span class="sb-color" id="sb-away-color"></span>
            </div>
          </div>
          <div class="hud-top-actions">
            <button class="nx-btn nx-btn-sm" id="hud-btn-mute" aria-label="Mute">🔊</button>
            <button class="nx-btn nx-btn-sm" id="hud-btn-pause" aria-label="Pause">❚❚</button>
          </div>
        </div>

        <div class="replay-bug hidden" id="replay-bug">
          <div class="replay-pill"><span class="nx-badge-dot"></span><span id="replay-badge-text"></span></div>
          <div class="replay-skip" id="replay-skip-text"></div>
        </div>

        <div class="center-banner hidden" id="center-banner"></div>

        <div class="hud-bottom">
          <div class="player-hud-card">
            <div class="player-hud-name">
              <span id="hud-player-name">K. VANCE</span>
              <span id="hud-player-num">#9</span>
            </div>
            <div class="bar-track"><div class="bar-fill-stamina" id="hud-stamina-fill" style="width:100%"></div></div>
            <div class="bar-track hidden" id="hud-power-track"><div class="bar-fill-power" id="hud-power-fill" style="width:0%"></div></div>
          </div>
          <div class="hud-controls-hint" id="hud-controls-hint"></div>
        </div>
      </div>

      <div id="touch-controls" class="hidden">
        <div class="joy-zone" id="joy-zone">
          <div class="joy-knob" id="joy-knob"></div>
        </div>
        <div class="touch-actions">
          <button class="touch-btn" id="tbtn-switch">SWITCH</button>
          <button class="touch-btn" id="tbtn-sprint">SPRINT</button>
          <button class="touch-btn" id="tbtn-pass">PASS</button>
          <button class="touch-btn primary" id="tbtn-shoot">SHOOT</button>
        </div>
      </div>

      <div id="modal-container" class="hidden"></div>
    `;

    this.titleScreen = document.getElementById('screen-title')!;
    this.hudLayer = document.getElementById('hud-layer')!;
    this.touchLayer = document.getElementById('touch-controls')!;
    this.modalContainer = document.getElementById('modal-container')!;
    this.sbHomeColor = document.getElementById('sb-home-color')!;
    this.sbHomeName = document.getElementById('sb-home-name')!;
    this.sbHomeScore = document.getElementById('sb-home-score')!;
    this.sbAwayColor = document.getElementById('sb-away-color')!;
    this.sbAwayName = document.getElementById('sb-away-name')!;
    this.sbAwayScore = document.getElementById('sb-away-score')!;
    this.sbClock = document.getElementById('sb-clock')!;
    this.playerNameEl = document.getElementById('hud-player-name')!;
    this.playerNumEl = document.getElementById('hud-player-num')!;
    this.staminaFillEl = document.getElementById('hud-stamina-fill')!;
    this.powerTrackEl = document.getElementById('hud-power-track')!;
    this.powerFillEl = document.getElementById('hud-power-fill')!;
    this.centerBannerEl = document.getElementById('center-banner')!;
    this.replayBugEl = document.getElementById('replay-bug')!;
    this.hintEl = document.getElementById('hud-controls-hint')!;
    this.muteBtnEl = document.getElementById('hud-btn-mute')!;

    document.getElementById('hud-btn-pause')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.pause();
    });

    this.muteBtnEl.addEventListener('click', () => {
      const muted = this.engine.audio.toggleMute();
      this.engine.userSettings.muted = muted;
      this.muteBtnEl.textContent = muted ? '🔇' : '🔊';
    });

    this.replayBugEl.addEventListener('click', () => {
      this.engine.skipReplay();
    });

    this.wireTouchControls();
  }

  private wireTouchControls(): void {
    const zone = document.getElementById('joy-zone')!;
    const knob = document.getElementById('joy-knob')!;
    let joyPointerId: number | null = null;
    const maxR = 44;

    const updateJoy = (clientX: number, clientY: number) => {
      const rect = zone.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      let dx = clientX - cx;
      let dy = clientY - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > maxR) {
        dx = (dx / dist) * maxR;
        dy = (dy / dist) * maxR;
      }
      knob.style.transform = `translate(${dx}px, ${dy}px)`;
      this.engine.input.setTouchAxis(dx / maxR, dy / maxR);
    };

    zone.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      joyPointerId = e.pointerId;
      zone.setPointerCapture(e.pointerId);
      updateJoy(e.clientX, e.clientY);
    });
    zone.addEventListener('pointermove', (e) => {
      if (e.pointerId !== joyPointerId) return;
      updateJoy(e.clientX, e.clientY);
    });
    const endJoy = (e: PointerEvent) => {
      if (e.pointerId !== joyPointerId) return;
      joyPointerId = null;
      knob.style.transform = 'translate(0px, 0px)';
      this.engine.input.setTouchAxis(0, 0);
    };
    zone.addEventListener('pointerup', endJoy);
    zone.addEventListener('pointercancel', endJoy);

    const bindBtn = (id: string, key: 'shoot' | 'pass' | 'sprint' | 'switch') => {
      const btn = document.getElementById(id)!;
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        btn.classList.add('pressed');
        this.engine.input.setTouchButton(key, true);
      });
      const release = () => {
        btn.classList.remove('pressed');
        this.engine.input.setTouchButton(key, false);
      };
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
      btn.addEventListener('pointerleave', release);
    };

    bindBtn('tbtn-shoot', 'shoot');
    bindBtn('tbtn-pass', 'pass');
    bindBtn('tbtn-sprint', 'sprint');
    bindBtn('tbtn-switch', 'switch');
  }

  public onScreenChange(screen: ScreenState): void {
    this.renderAll();
    if (screen === 'playing') {
      this.updateHud();
    }
  }

  public onPhaseChange(phase: MatchPhase): void {
    const lang = this.engine.userSettings.language;
    if (phase === 'replay') {
      document.getElementById('replay-badge-text')!.textContent = t(lang, 'replayBadge');
      document.getElementById('replay-skip-text')!.textContent = t(lang, 'skipReplay');
      this.replayBugEl.classList.remove('hidden');
      this.centerBannerEl.classList.add('hidden');
    } else {
      this.replayBugEl.classList.add('hidden');
    }

    if (phase === 'kickoff') {
      this.showBanner(t(lang, 'kickoff'), '', 1100);
    }
  }

  public onGoalScored(_side: TeamSide, scorerName: string): void {
    const lang = this.engine.userSettings.language;
    this.showBanner(t(lang, 'goalBanner'), scorerName, 1600);
    this.updateHud();
  }

  private showBanner(title: string, sub: string, durationMs: number): void {
    window.clearTimeout(this.bannerTimeout);
    this.centerBannerEl.innerHTML = `
      <div class="goal-text">${title}</div>
      ${sub ? `<div class="goal-sub">${sub}</div>` : ''}
    `;
    this.centerBannerEl.classList.remove('hidden');
    this.bannerTimeout = window.setTimeout(() => {
      this.centerBannerEl.classList.add('hidden');
    }, durationMs);
  }

  public renderAll(): void {
    const screen = this.engine.screen;
    const lang = this.engine.userSettings.language;

    this.titleScreen.classList.toggle('hidden', screen !== 'title');
    this.hudLayer.classList.toggle('hidden', screen !== 'playing' && screen !== 'paused');
    const showTouch = screen === 'playing' && (this.isTouchDevice || window.innerWidth <= 900);
    this.touchLayer.classList.toggle('hidden', !showTouch);
    this.modalContainer.classList.toggle(
      'hidden',
      screen === 'title' || screen === 'playing'
    );

    // Update touch button labels for active language
    document.getElementById('tbtn-shoot')!.textContent = t(lang, 'btnShoot');
    document.getElementById('tbtn-pass')!.textContent = t(lang, 'btnPass');
    document.getElementById('tbtn-sprint')!.textContent = t(lang, 'btnSprint');
    document.getElementById('tbtn-switch')!.textContent = t(lang, 'btnSwitch');
    this.hintEl.textContent = this.isTouchDevice ? t(lang, 'hintMobile') : t(lang, 'hintDesktop');
    this.muteBtnEl.textContent = this.engine.audio.isMuted() ? 'MUTE' : 'SFX';

    if (screen === 'title') this.renderTitleScreen();
    else if (screen === 'team_select') this.renderTeamSelect();
    else if (screen === 'tournament') this.renderTournament();
    else if (screen === 'paused') this.renderPauseModal();
    else if (screen === 'results') this.renderResultsModal();
    else if (screen === 'settings') this.renderSettingsModal();
  }

  private renderTitleScreen(): void {
    const lang = this.engine.userSettings.language;
    const nextLang = lang === 'en' ? 'fa' : 'en';
    const langBtnLabel = lang === 'en' ? 'فارسی (FA)' : 'ENGLISH (EN)';

    this.titleScreen.innerHTML = `
      <div class="title-top-bar">
        <div class="nx-badge"><span class="nx-badge-dot"></span>${t(lang, 'platformBadge')}</div>
        <button class="nx-btn nx-btn-sm" id="btn-lang-toggle">${langBtnLabel}</button>
      </div>

      <div class="title-hero">
        <div class="title-logo">NEXUS <span>FOOTBALL</span></div>
        <div class="title-sub">${t(lang, 'subtitle')}</div>
        <div class="title-menu-stack">
          <button class="nx-btn nx-btn-primary" id="btn-play-now">${t(lang, 'quickMatch')}</button>
          <button class="nx-btn" id="btn-match-setup">${t(lang, 'teamSelectTitle')}</button>
          <button class="nx-btn" id="btn-tournament">${t(lang, 'tournament')}</button>
          <button class="nx-btn" id="btn-training">${t(lang, 'training')}</button>
          <button class="nx-btn" id="btn-settings">${t(lang, 'settings')}</button>
        </div>
      </div>

      <div class="title-footer">${this.isTouchDevice ? t(lang, 'hintMobile') : t(lang, 'hintDesktop')}</div>
    `;

    document.getElementById('btn-lang-toggle')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setLanguage(nextLang);
    });
    document.getElementById('btn-play-now')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.startMatch('quick');
    });
    document.getElementById('btn-match-setup')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setScreen('team_select');
    });
    document.getElementById('btn-tournament')!.addEventListener('click', () => {
      this.clickSfx();
      if (!this.engine.tournament || this.engine.tournament.round === 2) {
        this.engine.startNewTournament(this.engine.matchSettings.homeTeamId);
      } else {
        this.engine.setScreen('tournament');
      }
    });
    document.getElementById('btn-training')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.startMatch('training');
    });
    document.getElementById('btn-settings')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setScreen('settings');
    });
  }

  private renderTeamSelect(): void {
    const lang = this.engine.userSettings.language;
    const ms = this.engine.matchSettings;
    const homeTeam = getTeamById(ms.homeTeamId);
    const activePrimary = ms.customHomePrimary ?? homeTeam.primaryColor;
    const activeSecondary = ms.customHomeSecondary ?? homeTeam.secondaryColor;

    const renderTeamButtons = (selectedId: string, side: 'home' | 'away') =>
      TEAMS.map(
        (tm) => `
          <button class="team-card ${tm.id === selectedId ? 'selected' : ''}" data-side="${side}" data-team="${tm.id}">
            <span class="team-swatch" style="background:linear-gradient(135deg, ${tm.primaryColor} 55%, ${tm.secondaryColor} 55%)"></span>
            <div>
              <div class="team-name">${lang === 'fa' ? tm.nameFa : tm.name}</div>
              <div class="team-meta">${tm.shortName} · OVR ${tm.rating}</div>
            </div>
          </button>
        `
      ).join('');

    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card">
          <div class="modal-header">
            <div class="modal-title">${t(lang, 'teamSelectTitle')}</div>
            <button class="nx-btn nx-btn-sm" id="btn-setup-back">${t(lang, 'back')}</button>
          </div>

          <div class="setup-grid">
            <div>
              <div class="section-label">${t(lang, 'homeTeam')}</div>
              <div class="team-list">${renderTeamButtons(ms.homeTeamId, 'home')}</div>
            </div>
            <div>
              <div class="section-label">${t(lang, 'awayTeam')}</div>
              <div class="team-list">${renderTeamButtons(ms.awayTeamId, 'away')}</div>
            </div>
          </div>

          <div class="setup-grid">
            <div>
              <div class="section-label">${t(lang, 'customColors')} — ${t(lang, 'primaryColor')}</div>
              <div class="color-row">
                ${COLOR_SWATCHES.map(
                  (c) => `<button class="color-dot ${c.toLowerCase() === activePrimary.toLowerCase() ? 'active' : ''}" data-cpart="primary" data-color="${c}" style="background:${c}"></button>`
                ).join('')}
              </div>
              <div class="section-label" style="margin-top:10px">${t(lang, 'secondaryColor')}</div>
              <div class="color-row">
                ${COLOR_SWATCHES.map(
                  (c) => `<button class="color-dot ${c.toLowerCase() === activeSecondary.toLowerCase() ? 'active' : ''}" data-cpart="secondary" data-color="${c}" style="background:${c}"></button>`
                ).join('')}
                <button class="nx-btn nx-btn-sm" id="btn-reset-colors">${t(lang, 'resetColors')}</button>
              </div>
            </div>

            <div>
              <div class="section-label">${t(lang, 'matchDuration')}</div>
              <div class="pill-group">
                ${[120, 180, 300]
                  .map(
                    (sec) =>
                      `<button class="pill-btn ${ms.durationSeconds === sec ? 'active' : ''}" data-dur="${sec}">${sec / 60} ${t(lang, 'minutes')}</button>`
                  )
                  .join('')}
              </div>
              <div class="section-label" style="margin-top:12px">${t(lang, 'difficulty')}</div>
              <div class="pill-group">
                ${(['easy', 'normal', 'hard'] as Difficulty[])
                  .map(
                    (d) =>
                      `<button class="pill-btn ${ms.difficulty === d ? 'active' : ''}" data-diff="${d}">${t(lang, d)}</button>`
                  )
                  .join('')}
              </div>
            </div>
          </div>

          <div class="modal-actions">
            <button class="nx-btn nx-btn-primary" id="btn-kickoff">${t(lang, 'startMatch')}</button>
          </div>
        </div>
      </div>
    `;

    document.getElementById('btn-setup-back')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setScreen('title');
    });

    this.modalContainer.querySelectorAll<HTMLElement>('.team-card').forEach((el) => {
      el.addEventListener('click', () => {
        this.clickSfx();
        const side = el.dataset.side;
        const id = el.dataset.team!;
        if (side === 'home') {
          this.engine.matchSettings.homeTeamId = id;
          this.engine.matchSettings.customHomePrimary = null;
          this.engine.matchSettings.customHomeSecondary = null;
        } else {
          this.engine.matchSettings.awayTeamId = id;
        }
        this.renderTeamSelect();
      });
    });

    this.modalContainer.querySelectorAll<HTMLElement>('.color-dot').forEach((el) => {
      el.addEventListener('click', () => {
        this.clickSfx();
        const part = el.dataset.cpart;
        const col = el.dataset.color!;
        if (part === 'primary') this.engine.matchSettings.customHomePrimary = col;
        else this.engine.matchSettings.customHomeSecondary = col;
        this.renderTeamSelect();
      });
    });

    document.getElementById('btn-reset-colors')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.matchSettings.customHomePrimary = null;
      this.engine.matchSettings.customHomeSecondary = null;
      this.renderTeamSelect();
    });

    this.modalContainer.querySelectorAll<HTMLElement>('[data-dur]').forEach((el) => {
      el.addEventListener('click', () => {
        this.clickSfx();
        this.engine.matchSettings.durationSeconds = Number(el.dataset.dur);
        this.renderTeamSelect();
      });
    });

    this.modalContainer.querySelectorAll<HTMLElement>('[data-diff]').forEach((el) => {
      el.addEventListener('click', () => {
        this.clickSfx();
        this.engine.matchSettings.difficulty = el.dataset.diff as Difficulty;
        this.renderTeamSelect();
      });
    });

    document.getElementById('btn-kickoff')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.startMatch('quick');
    });
  }

  private renderTournament(): void {
    const lang = this.engine.userSettings.language;
    const tr = this.engine.tournament;
    if (!tr) return;

    const teamLabel = (id: string) => {
      const tm = getTeamById(id);
      return lang === 'fa' ? tm.nameFa : tm.name;
    };

    const renderMatchBox = (m: {
      homeTeamId: string;
      awayTeamId: string;
      homeScore: number | null;
      awayScore: number | null;
    }) => `
      <div class="bracket-match">
        <div class="bracket-row">
          <span>${teamLabel(m.homeTeamId)}</span>
          <span>${m.homeScore ?? '-'}</span>
        </div>
        <div class="bracket-row">
          <span>${teamLabel(m.awayTeamId)}</span>
          <span>${m.awayScore ?? '-'}</span>
        </div>
      </div>
    `;

    const isDone = tr.round === 2;
    const isChamp = isDone && tr.championId === tr.playerTeamId;

    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card">
          <div class="modal-header">
            <div class="modal-title">${t(lang, 'tournamentTitle')}</div>
            <button class="nx-btn nx-btn-sm" id="btn-tr-back">${t(lang, 'mainMenu')}</button>
          </div>

          ${
            isDone
              ? `<div style="text-align:center;font-size:22px;font-weight:700;color:${isChamp ? '#10b981' : '#f43f5e'}">
                  ${isChamp ? `🏆 ${t(lang, 'champion')}` : t(lang, 'eliminated')}
                </div>`
              : ''
          }

          <div class="bracket-grid">
            <div style="display:flex;flex-direction:column;gap:12px">
              <div class="section-label">${t(lang, 'semifinals')}</div>
              ${renderMatchBox(tr.semis[0])}
              ${renderMatchBox(tr.semis[1])}
            </div>
            <div>
              <div class="section-label">${t(lang, 'finalRound')}</div>
              ${
                tr.final
                  ? renderMatchBox(tr.final)
                  : `<div class="bracket-match"><div class="bracket-row"><span>TBD</span><span>-</span></div><div class="bracket-row"><span>TBD</span><span>-</span></div></div>`
              }
            </div>
          </div>

          <div class="modal-actions">
            ${
              isDone
                ? `<button class="nx-btn nx-btn-primary" id="btn-tr-new">${t(lang, 'newTournament')}</button>`
                : `<button class="nx-btn nx-btn-primary" id="btn-tr-play">${t(lang, 'startMatch')}</button>`
            }
          </div>
        </div>
      </div>
    `;

    document.getElementById('btn-tr-back')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setScreen('title');
    });
    document.getElementById('btn-tr-play')?.addEventListener('click', () => {
      this.clickSfx();
      this.engine.playNextTournamentMatch();
    });
    document.getElementById('btn-tr-new')?.addEventListener('click', () => {
      this.clickSfx();
      this.engine.startNewTournament(this.engine.matchSettings.homeTeamId);
    });
  }

  private renderPauseModal(): void {
    const lang = this.engine.userSettings.language;
    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card modal-card-sm">
          <div class="modal-header">
            <div class="modal-title">${t(lang, 'paused')}</div>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px">
            <button class="nx-btn nx-btn-primary" id="btn-pause-resume">${t(lang, 'resume')}</button>
            <button class="nx-btn" id="btn-pause-restart">${t(lang, 'restart')}</button>
            <button class="nx-btn" id="btn-pause-settings">${t(lang, 'settings')}</button>
            <button class="nx-btn" id="btn-pause-menu">${t(lang, 'mainMenu')}</button>
          </div>
        </div>
      </div>
    `;

    document.getElementById('btn-pause-resume')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.resume();
    });
    document.getElementById('btn-pause-restart')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.restartMatch();
    });
    document.getElementById('btn-pause-settings')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setScreen('settings');
    });
    document.getElementById('btn-pause-menu')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setScreen('title');
    });
  }

  private renderResultsModal(): void {
    const lang = this.engine.userSettings.language;
    const s = this.engine.stats;
    const home = getTeamById(this.engine.matchSettings.homeTeamId);
    const away = getTeamById(this.engine.matchSettings.awayTeamId);
    const totalPoss = Math.max(0.01, s.homePossessionTime + s.awayPossessionTime);
    const homePoss = Math.round((s.homePossessionTime / totalPoss) * 100);
    const awayPoss = 100 - homePoss;

    const headline =
      s.homeGoals > s.awayGoals
        ? t(lang, 'victory')
        : s.homeGoals < s.awayGoals
          ? t(lang, 'defeat')
          : t(lang, 'draw');
    const headColor =
      s.homeGoals > s.awayGoals ? '#10b981' : s.homeGoals < s.awayGoals ? '#f43f5e' : '#f59e0b';

    const isTournament = this.engine.matchSettings.mode === 'tournament';

    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card modal-card-sm">
          <div class="modal-header">
            <div class="modal-title">${t(lang, 'matchResults')}</div>
            <div style="font-weight:700;color:${headColor};letter-spacing:0.08em">${headline}</div>
          </div>

          <div style="display:flex;justify-content:space-around;align-items:center;padding:8px 0;font-size:26px;font-weight:700">
            <span>${home.shortName}</span>
            <span style="color:var(--accent-red)">${s.homeGoals} — ${s.awayGoals}</span>
            <span>${away.shortName}</span>
          </div>

          <div class="stats-table">
            <div class="stat-row"><span>${s.homeShots}</span><span class="stat-label">${t(lang, 'shots')}</span><span>${s.awayShots}</span></div>
            <div class="stat-row"><span>${s.homePasses}</span><span class="stat-label">${t(lang, 'passes')}</span><span>${s.awayPasses}</span></div>
            <div class="stat-row"><span>${s.homeTackles}</span><span class="stat-label">${t(lang, 'tackles')}</span><span>${s.awayTackles}</span></div>
            <div class="stat-row"><span>${homePoss}%</span><span class="stat-label">${t(lang, 'possession')}</span><span>${awayPoss}%</span></div>
          </div>

          <div class="modal-actions">
            <button class="nx-btn" id="btn-res-menu">${t(lang, 'mainMenu')}</button>
            ${
              isTournament
                ? `<button class="nx-btn nx-btn-primary" id="btn-res-tr">${t(lang, 'nextMatch')}</button>`
                : `<button class="nx-btn nx-btn-primary" id="btn-res-rematch">${t(lang, 'rematch')}</button>`
            }
          </div>
        </div>
      </div>
    `;

    document.getElementById('btn-res-menu')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setScreen('title');
    });
    document.getElementById('btn-res-rematch')?.addEventListener('click', () => {
      this.clickSfx();
      this.engine.restartMatch();
    });
    document.getElementById('btn-res-tr')?.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setScreen('tournament');
    });
  }

  private renderSettingsModal(): void {
    const lang = this.engine.userSettings.language;
    const us = this.engine.userSettings;

    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card">
          <div class="modal-header">
            <div class="modal-title">${t(lang, 'settingsTitle')}</div>
            <button class="nx-btn nx-btn-sm" id="btn-set-back">${t(lang, 'back')}</button>
          </div>

          <div class="setup-grid">
            <div style="display:flex;flex-direction:column;gap:14px">
              <div class="settings-row">
                <div class="section-label">${t(lang, 'graphicsQuality')}</div>
                <div class="pill-group">
                  ${(['low', 'medium', 'high'] as GraphicsQuality[])
                    .map(
                      (q) =>
                        `<button class="pill-btn ${us.graphics === q ? 'active' : ''}" data-gfx="${q}">${t(lang, q)}</button>`
                    )
                    .join('')}
                </div>
              </div>

              <div class="settings-row">
                <div class="section-label">${t(lang, 'languageLabel')}</div>
                <div class="pill-group">
                  <button class="pill-btn ${us.language === 'en' ? 'active' : ''}" data-lang="en">ENGLISH</button>
                  <button class="pill-btn ${us.language === 'fa' ? 'active' : ''}" data-lang="fa">فارسی</button>
                </div>
              </div>
            </div>

            <div style="display:flex;flex-direction:column;gap:14px">
              <div class="settings-row">
                <div class="section-label">${t(lang, 'musicVolume')} (${Math.round(us.musicVolume * 100)}%)</div>
                <input class="range-input" id="rng-music" type="range" min="0" max="100" value="${Math.round(us.musicVolume * 100)}" />
              </div>
              <div class="settings-row">
                <div class="section-label">${t(lang, 'sfxVolume')} (${Math.round(us.sfxVolume * 100)}%)</div>
                <input class="range-input" id="rng-sfx" type="range" min="0" max="100" value="${Math.round(us.sfxVolume * 100)}" />
              </div>
            </div>
          </div>

          <div>
            <div class="section-label">${t(lang, 'controlsTitle')}</div>
            <div class="controls-list">
              <div>${t(lang, 'ctrlMove')}</div>
              <div>${t(lang, 'ctrlShoot')}</div>
              <div>${t(lang, 'ctrlPass')}</div>
              <div>${t(lang, 'ctrlSprint')}</div>
              <div>${t(lang, 'ctrlSwitch')}</div>
              <div>${t(lang, 'ctrlPause')}</div>
            </div>
          </div>
        </div>
      </div>
    `;

    document.getElementById('btn-set-back')!.addEventListener('click', () => {
      this.clickSfx();
      this.engine.setScreen(this.engine.previousScreen);
    });

    this.modalContainer.querySelectorAll<HTMLElement>('[data-gfx]').forEach((el) => {
      el.addEventListener('click', () => {
        this.clickSfx();
        this.engine.setGraphicsQuality(el.dataset.gfx as GraphicsQuality);
        this.renderSettingsModal();
      });
    });

    this.modalContainer.querySelectorAll<HTMLElement>('[data-lang]').forEach((el) => {
      el.addEventListener('click', () => {
        this.clickSfx();
        this.engine.setLanguage(el.dataset.lang as 'en' | 'fa');
        this.renderSettingsModal();
      });
    });

    document.getElementById('rng-music')!.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value) / 100;
      this.engine.userSettings.musicVolume = val;
      this.engine.applyUserSettings(true);
    });

    document.getElementById('rng-sfx')!.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value) / 100;
      this.engine.userSettings.sfxVolume = val;
      this.engine.applyUserSettings(true);
    });
  }

  public updateHud(): void {
    const ms = this.engine.matchSettings;
    const home = getTeamById(ms.homeTeamId);
    const away = getTeamById(ms.awayTeamId);
    const lang = this.engine.userSettings.language;

    this.sbHomeColor.style.background = ms.customHomePrimary ?? home.primaryColor;
    this.sbAwayColor.style.background = away.primaryColor;
    this.sbHomeName.textContent = home.shortName;
    this.sbAwayName.textContent = ms.mode === 'training' ? t(lang, 'training') : away.shortName;
    this.sbHomeScore.textContent = String(this.engine.stats.homeGoals);
    this.sbAwayScore.textContent = String(this.engine.stats.awayGoals);

    if (ms.mode === 'training') {
      this.sbClock.textContent = '∞';
    } else {
      const sec = Math.ceil(this.engine.timeRemaining);
      const m = Math.floor(sec / 60);
      const r = sec % 60;
      this.sbClock.textContent = `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    }

    const controlled = this.engine.players.find((p) => p.isControlled);
    if (controlled) {
      this.playerNameEl.textContent = controlled.name;
      this.playerNumEl.textContent = `#${controlled.number}`;
      this.staminaFillEl.style.width = `${Math.round(controlled.stamina)}%`;
      const showPower = controlled.shootCharge > 0.02;
      this.powerTrackEl.classList.toggle('hidden', !showPower);
      if (showPower) {
        this.powerFillEl.style.width = `${Math.round(controlled.shootCharge * 100)}%`;
      }
    }
  }
}
