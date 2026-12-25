import { loadState, saveState } from '@pillowfort/web-kit/platform';
import * as THREE from 'three';
import { computeAIControl } from '../ai/FutsalAI';
import { AudioController } from '../audio/AudioController';
import {
  BALL_RADIUS,
  DEFAULT_MATCH_DURATION,
  FIXED_DT,
  HALF_LENGTH,
  KICKOFF_POSITIONS,
  REPLAY_MAX_FRAMES,
} from './constants';
import { getTeamById, TEAMS } from './teams';
import { InputManager } from '../input/InputManager';
import {
  attemptTackle,
  findBestPassTarget,
  kickBall,
  resolvePlayerSeparation,
  stepBallPhysics,
  stepPlayerMovement,
  type PhysicsCallbacks,
} from '../physics/FutsalPhysics';
import { ArenaRenderer } from '../rendering/ArenaRenderer';
import type {
  BallEntity,
  Difficulty,
  GameMode,
  GraphicsQuality,
  InputState,
  Language,
  MatchPhase,
  MatchSettings,
  MatchStats,
  PlayerEntity,
  PlayerRole,
  ReplayFrame,
  ScreenState,
  TeamSide,
  TournamentState,
  UserSettings,
} from '../types';

const ROLES: PlayerRole[] = ['gk', 'def_l', 'def_c1', 'def_c2', 'def_r', 'mid_l', 'mid_c', 'mid_r', 'wing_l', 'wing_r', 'fwd'];
const NUMBERS = [1, 3, 4, 5, 2, 6, 8, 10, 11, 7, 9];

const DEFAULT_USER_SETTINGS: UserSettings = {
  language: 'en',
  graphics: 'medium',
  musicVolume: 0.35,
  sfxVolume: 0.8,
  muted: false,
};

export interface EngineCallbacks {
  onScreenChange: (screen: ScreenState) => void;
  onHudTick: () => void;
  onGoalScored: (side: TeamSide, scorerName: string) => void;
  onSettingsChanged: () => void;
  onPhaseChange: (phase: MatchPhase) => void;
}

export class MatchEngine {
  public screen: ScreenState = 'title';
  public previousScreen: ScreenState = 'title';
  public phase: MatchPhase = 'idle';

  public userSettings: UserSettings = { ...DEFAULT_USER_SETTINGS };
  public matchSettings: MatchSettings = {
    mode: 'quick',
    durationSeconds: DEFAULT_MATCH_DURATION,
    difficulty: 'normal',
    homeTeamId: TEAMS[0].id,
    awayTeamId: TEAMS[1].id,
    customHomePrimary: null,
    customHomeSecondary: null,
  };

  public players: PlayerEntity[] = [];
  private localPlayerId: string | null = null;
  private networkPlayerInputs = new Map<string, InputState>();
  private networkPlayerPrevious = new Map<string, { shoot: boolean; pass: boolean }>();
  public ball: BallEntity = {
    pos: { x: 0, y: BALL_RADIUS, z: 0 },
    vel: { x: 0, y: 0, z: 0 },
    spin: { x: 0, y: 0, z: 0 },
    ownerId: null,
    lastTouchSide: null,
    lastTouchPlayerName: '',
    pickupCooldown: 0,
  };

  public stats: MatchStats = this.createEmptyStats();
  public timeRemaining = DEFAULT_MATCH_DURATION;
  public phaseTimer = 0;
  public lastScoringSide: TeamSide = 'home';
  public lastScorerName = '';

  public tournament: TournamentState | null = null;
  public trainingTargetZ = 0;

  private replayBuffer: ReplayFrame[] = [];
  private replayPlayIndex = 0;
  private replayAccumulator = 0;

  private timer = new THREE.Timer();
  private accumulator = 0;
  private rafId = 0;
  private elapsed = 0;
  private hudSyncCounter = 0;
  private ready = false;

  private physicsCallbacks: PhysicsCallbacks;

  constructor(
    public readonly renderer: ArenaRenderer,
    public readonly input: InputManager,
    public readonly audio: AudioController,
    private callbacks: EngineCallbacks
  ) {
    this.physicsCallbacks = {
      onBounce: (spd) => {
        if (spd > 2.2) this.audio.playSfx('bounce', Math.min(0.85, spd / 16));
      },
      onPostHit: (spd) => {
        this.audio.playSfx('post_hit', Math.min(1, 0.5 + spd / 20));
      },
      onPass: (side) => {
        this.audio.playSfx('pass', 0.85);
        if (side === 'home') this.stats.homePasses++;
        else this.stats.awayPasses++;
      },
      onShoot: (side) => {
        this.audio.playSfx('shoot', 0.95);
        if (side === 'home') this.stats.homeShots++;
        else this.stats.awayShots++;
      },
      onTackle: (side) => {
        this.audio.playSfx('tackle', 0.8);
        if (side === 'home') this.stats.homeTackles++;
        else this.stats.awayTackles++;
      },
      onGoal: (side) => this.handleGoalScored(side),
    };

    this.input.onFirstGesture = () => {
      this.audio.unlockAndStartBgm();
    };

    this.exposeAPIs();
  }

  private createEmptyStats(): MatchStats {
    return {
      homeGoals: 0,
      awayGoals: 0,
      homeShots: 0,
      awayShots: 0,
      homePasses: 0,
      awayPasses: 0,
      homeTackles: 0,
      awayTackles: 0,
      homePossessionTime: 0,
      awayPossessionTime: 0,
      trainingTargetsHit: 0,
    };
  }

  async init(): Promise<void> {
    const saved = await loadState<Partial<UserSettings>>('nexus_futsal_settings', {});
    this.userSettings = {
      ...DEFAULT_USER_SETTINGS,
      ...saved,
      musicVolume: Number.isFinite(saved.musicVolume) ? saved.musicVolume! : DEFAULT_USER_SETTINGS.musicVolume,
      sfxVolume: Number.isFinite(saved.sfxVolume) ? saved.sfxVolume! : DEFAULT_USER_SETTINGS.sfxVolume,
    };

    // Audio is optional: never let a stalled audio request block the game.
    const audioLoad = this.audio.preload().catch((err) => console.warn('Audio preload skipped:', err));
    await Promise.race([
      this.renderer.loadAssets(),
      new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error('3D models did not finish loading within 20 seconds. Check the model asset URLs/network.')), 20000)),
    ]);
    await Promise.race([
      audioLoad,
      new Promise<void>((resolve) => window.setTimeout(resolve, 2200)),
    ]);

    this.applyUserSettings(false);
    this.spawnMatchRoster('quick');
    // Shader pre-compilation can stall indefinitely on some mobile WebGL drivers.
    // Start the game after a short best-effort warmup instead of trapping the loading gate.
    await Promise.race([
      this.renderer.warmup().catch((err) => console.warn('Shader warmup skipped:', err)),
      new Promise<void>((resolve) => window.setTimeout(resolve, 1800)),
    ]);

    this.ready = true;
    this.updateWindowGameState();
    this.startLoop();
  }

  applyUserSettings(persist = true): void {
    this.renderer.setGraphicsQuality(this.userSettings.graphics);
    this.audio.setMusicVolume(this.userSettings.musicVolume);
    this.audio.setSfxVolume(this.userSettings.sfxVolume);
    this.audio.setMuted(this.userSettings.muted);
    document.documentElement.dir = this.userSettings.language === 'fa' ? 'rtl' : 'ltr';
    document.documentElement.lang = this.userSettings.language;
    this.callbacks.onSettingsChanged();

    if (persist) {
      saveState('nexus_futsal_settings', this.userSettings).catch(() => {});
    }
  }

  setLanguage(lang: Language): void {
    this.userSettings.language = lang;
    this.applyUserSettings(true);
  }

  setGraphicsQuality(q: GraphicsQuality): void {
    this.userSettings.graphics = q;
    this.applyUserSettings(true);
  }

  setScreen(next: ScreenState): void {
    if (next === 'settings' && this.screen !== 'settings') {
      this.previousScreen = this.screen;
    }
    this.screen = next;
    this.updateWindowGameState();
    this.callbacks.onScreenChange(next);
  }

  private spawnMatchRoster(mode: GameMode): void {
    const homeTeam = getTeamById(this.matchSettings.homeTeamId);
    const awayTeam = getTeamById(this.matchSettings.awayTeamId);
    this.players = [];

    // Home team (always 5 players, or 3 attackers in Training mode)
    const homeRoles: PlayerRole[] = mode === 'training' ? ['gk', 'def_c1', 'mid_l', 'mid_r', 'fwd'] : ROLES;
    homeRoles.forEach((role, idx) => {
      const kp = KICKOFF_POSITIONS[role];
      this.players.push({
        id: `home_${role}`,
        side: 'home',
        role,
        number: NUMBERS[ROLES.indexOf(role)],
        name: homeTeam.rosterNames[ROLES.indexOf(role)] ?? `${homeTeam.shortName} ${NUMBERS[ROLES.indexOf(role)]}`,
        pos: { x: kp.x, y: 0, z: kp.z },
        vel: { x: 0, y: 0, z: 0 },
        facing: Math.PI / 2,
        stamina: 100,
        isControlled: role === 'fwd',
        kickTimer: 0,
        tackleTimer: 0,
        stunTimer: 0,
        diveDir: 0,
        diveTimer: 0,
        animPhase: idx * 1.1,
        speedNorm: 0,
        shootCharge: 0,
      });
    });

    // Away team (5 players in match, GK only in training)
    const awayRoles: PlayerRole[] = mode === 'training' ? ['gk'] : ROLES;
    awayRoles.forEach((role, idx) => {
      const kp = KICKOFF_POSITIONS[role];
      this.players.push({
        id: `away_${role}`,
        side: 'away',
        role,
        number: NUMBERS[ROLES.indexOf(role)],
        name: awayTeam.rosterNames[ROLES.indexOf(role)] ?? `${awayTeam.shortName} ${NUMBERS[ROLES.indexOf(role)]}`,
        pos: { x: -kp.x, y: 0, z: kp.z },
        vel: { x: 0, y: 0, z: 0 },
        facing: -Math.PI / 2,
        stamina: 100,
        isControlled: false,
        kickTimer: 0,
        tackleTimer: 0,
        stunTimer: 0,
        diveDir: 0,
        diveTimer: 0,
        animPhase: idx * 0.9,
        speedNorm: 0,
        shootCharge: 0,
      });
    });

    this.renderer.syncPlayersRoster(
      this.players,
      homeTeam,
      awayTeam,
      this.matchSettings.customHomePrimary,
      this.matchSettings.customHomeSecondary
    );
    this.resetKickoffPositions('home');
  }

  private resetKickoffPositions(kickoffSide: TeamSide): void {
    this.ball.pos = { x: 0, y: BALL_RADIUS, z: 0 };
    this.ball.vel = { x: 0, y: 0, z: 0 };
    this.ball.ownerId = null;
    this.ball.pickupCooldown = 0.25;

    for (const p of this.players) {
      const kp = KICKOFF_POSITIONS[p.role];
      const sign = p.side === 'home' ? 1 : -1;
      const offset = p.role === 'fwd' && p.side !== kickoffSide ? -3.2 * sign : 0;
      p.pos.x = kp.x * sign + offset;
      p.pos.z = kp.z;
      p.pos.y = 0;
      p.vel.x = 0;
      p.vel.z = 0;
      p.facing = p.side === 'home' ? Math.PI / 2 : -Math.PI / 2;
      p.stunTimer = 0;
      p.diveTimer = 0;
      p.diveDir = 0;
      p.shootCharge = 0;
      p.isControlled = p.side === 'home' && p.role === 'fwd';
    }

    if (this.matchSettings.mode === 'training') {
      this.trainingTargetZ = (Math.random() - 0.5) * 2.4;
      this.renderer.setTrainingTarget(true, this.trainingTargetZ, 1.15);
    } else {
      this.renderer.setTrainingTarget(false);
    }
  }

  startMatch(mode: GameMode, overrides?: Partial<MatchSettings>): void {
    if (overrides) {
      this.matchSettings = { ...this.matchSettings, ...overrides };
    }
    this.matchSettings.mode = mode;

    // Ensure home and away teams differ
    if (this.matchSettings.homeTeamId === this.matchSettings.awayTeamId) {
      const alt = TEAMS.find((t) => t.id !== this.matchSettings.homeTeamId) ?? TEAMS[1];
      this.matchSettings.awayTeamId = alt.id;
    }

    this.stats = this.createEmptyStats();
    this.timeRemaining = mode === 'training' ? 999 : this.matchSettings.durationSeconds;
    this.replayBuffer = [];
    this.spawnMatchRoster(mode);

    this.phase = mode === 'training' ? 'live' : 'kickoff';
    this.phaseTimer = mode === 'training' ? 0 : 1.2;
    this.setScreen('playing');
    this.callbacks.onPhaseChange(this.phase);
    this.audio.unlockAndStartBgm();
    this.audio.playSfx('whistle_start', 0.85);
  }

  startNewTournament(playerTeamId: string): void {
    const others = TEAMS.filter((t) => t.id !== playerTeamId).sort(() => Math.random() - 0.5);
    const semi1 = {
      homeTeamId: playerTeamId,
      awayTeamId: others[0].id,
      homeScore: null,
      awayScore: null,
      winnerId: null,
    };
    const semi2 = {
      homeTeamId: others[1].id,
      awayTeamId: others[2].id,
      homeScore: null,
      awayScore: null,
      winnerId: null,
    };
    this.tournament = {
      playerTeamId,
      round: 0,
      semis: [semi1, semi2],
      final: null,
      championId: null,
    };
    this.matchSettings.homeTeamId = playerTeamId;
    this.setScreen('tournament');
  }

  playNextTournamentMatch(): void {
    if (!this.tournament) {
      this.startNewTournament(this.matchSettings.homeTeamId);
      return;
    }
    if (this.tournament.round === 0) {
      const m = this.tournament.semis[0];
      this.startMatch('tournament', {
        homeTeamId: m.homeTeamId,
        awayTeamId: m.awayTeamId,
        difficulty: 'normal',
      });
    } else if (this.tournament.round === 1 && this.tournament.final) {
      const m = this.tournament.final;
      this.startMatch('tournament', {
        homeTeamId: m.homeTeamId,
        awayTeamId: m.awayTeamId,
        difficulty: 'hard',
      });
    }
  }

  private recordTournamentResult(): void {
    if (!this.tournament) return;
    let h = this.stats.homeGoals;
    let a = this.stats.awayGoals;
    // Sudden-death tiebreaker in knockout bracket if tied
    if (h === a) {
      h += 1;
      this.stats.homeGoals = h;
    }
    const playerWon = h > a;

    if (this.tournament.round === 0) {
      const m1 = this.tournament.semis[0];
      m1.homeScore = h;
      m1.awayScore = a;
      m1.winnerId = playerWon ? m1.homeTeamId : m1.awayTeamId;

      // Simulate other semifinal
      const m2 = this.tournament.semis[1];
      m2.homeScore = 1 + Math.floor(Math.random() * 4);
      m2.awayScore = Math.floor(Math.random() * 4);
      if (m2.homeScore === m2.awayScore) m2.homeScore++;
      m2.winnerId = m2.homeScore > m2.awayScore ? m2.homeTeamId : m2.awayTeamId;

      if (playerWon) {
        this.tournament.round = 1;
        this.tournament.final = {
          homeTeamId: m1.winnerId,
          awayTeamId: m2.winnerId,
          homeScore: null,
          awayScore: null,
          winnerId: null,
        };
      } else {
        this.tournament.round = 2;
        this.tournament.championId = m2.winnerId;
      }
    } else if (this.tournament.round === 1 && this.tournament.final) {
      const f = this.tournament.final;
      f.homeScore = h;
      f.awayScore = a;
      f.winnerId = playerWon ? f.homeTeamId : f.awayTeamId;
      this.tournament.round = 2;
      this.tournament.championId = f.winnerId;
    }
  }

  pause(): void {
    if (this.screen === 'playing') {
      this.setScreen('paused');
    }
  }

  resume(): void {
    if (this.screen === 'paused') {
      this.setScreen('playing');
    }
  }

  restartMatch(): void {
    this.startMatch(this.matchSettings.mode);
  }

  skipReplay(): void {
    if (this.phase === 'replay' || this.phase === 'goal_celebration') {
      this.finishGoalSequence();
    }
  }

  private handleGoalScored(scoringSide: TeamSide): void {
    if (this.phase !== 'live') return;

    this.lastScoringSide = scoringSide;
    this.lastScorerName =
      this.ball.lastTouchPlayerName ||
      (scoringSide === 'home'
        ? getTeamById(this.matchSettings.homeTeamId).shortName
        : getTeamById(this.matchSettings.awayTeamId).shortName);

    if (this.matchSettings.mode === 'training') {
      this.stats.trainingTargetsHit++;
      this.stats.homeGoals++;
      this.audio.playSfx('goal_cheer', 0.85);
      this.renderer.triggerGoalEffect();
      this.callbacks.onGoalScored(scoringSide, this.lastScorerName);
      this.phase = 'goal_celebration';
      this.phaseTimer = 1.4;
      this.callbacks.onPhaseChange(this.phase);
      return;
    }

    if (scoringSide === 'home') this.stats.homeGoals++;
    else this.stats.awayGoals++;

    this.audio.playSfx('goal_cheer', 1.0);
    this.renderer.triggerGoalEffect();
    this.callbacks.onGoalScored(scoringSide, this.lastScorerName);

    this.phase = 'goal_celebration';
    this.phaseTimer = 1.6;
    this.callbacks.onPhaseChange(this.phase);
  }

  private finishGoalSequence(): void {
    const kickoffSide: TeamSide = this.lastScoringSide === 'home' ? 'away' : 'home';
    this.resetKickoffPositions(kickoffSide);
    this.replayBuffer = [];
    this.phase = this.matchSettings.mode === 'training' ? 'live' : 'kickoff';
    this.phaseTimer = this.matchSettings.mode === 'training' ? 0 : 1.0;
    this.callbacks.onPhaseChange(this.phase);
    if (this.matchSettings.mode !== 'training') {
      this.audio.playSfx('whistle_start', 0.75);
    }
  }

  private switchControlledPlayer(preferBallProximity = true): void {
    const homeOutfield = this.players.filter((p) => p.side === 'home' && p.role !== 'gk');
    if (homeOutfield.length === 0) return;

    const current = homeOutfield.find((p) => p.isControlled);
    let next: PlayerEntity | null = null;

    if (preferBallProximity) {
      let bestDist = Infinity;
      for (const p of homeOutfield) {
        if (p.id === current?.id) continue;
        const d = Math.hypot(this.ball.pos.x - p.pos.x, this.ball.pos.z - p.pos.z);
        if (d < bestDist) {
          bestDist = d;
          next = p;
        }
      }
    }
    if (!next) {
      const idx = current ? homeOutfield.indexOf(current) : -1;
      next = homeOutfield[(idx + 1) % homeOutfield.length];
    }

    for (const p of this.players) {
      p.isControlled = p.id === next.id;
    }
  }

  private recordReplayFrame(): void {
    this.replayBuffer.push({
      ball: { x: this.ball.pos.x, y: this.ball.pos.y, z: this.ball.pos.z },
      ballVel: { x: this.ball.vel.x, y: this.ball.vel.y, z: this.ball.vel.z },
      players: this.players.map((p) => ({
        x: p.pos.x,
        y: p.pos.y,
        z: p.pos.z,
        facing: p.facing,
        animPhase: p.animPhase,
        speedNorm: p.speedNorm,
        kickTimer: p.kickTimer,
        diveDir: p.diveDir,
        diveTimer: p.diveTimer,
      })),
    });
    if (this.replayBuffer.length > REPLAY_MAX_FRAMES) {
      this.replayBuffer.shift();
    }
  }

  public setLocalPlayerId(playerId: string | null): void {
    this.localPlayerId = playerId;
    if (playerId) for (const p of this.players) p.isControlled = p.id === playerId;
  }

  public setNetworkPlayerInput(playerId: string, payload: Partial<InputState>): void {
    // Validate against the live roster so every 11-a-side role can be controlled.
    if (!this.players.some((player) => player.id === playerId)) return;
    const prev = this.networkPlayerPrevious.get(playerId) ?? { shoot: false, pass: false };
    const shoot = Boolean(payload.shoot);
    const pass = Boolean(payload.pass);
    const moveX = Number.isFinite(payload.moveX) ? Math.max(-1, Math.min(1, payload.moveX!)) : 0;
    const moveZ = Number.isFinite(payload.moveZ) ? Math.max(-1, Math.min(1, payload.moveZ!)) : 0;
    const networkPlayer = this.players.find((p) => p.id === playerId);
    if (networkPlayer) networkPlayer.isNetworkControlled = true;
    this.networkPlayerInputs.set(playerId, {
      moveX, moveZ, shoot,
      shootJustPressed: shoot && !prev.shoot,
      shootJustReleased: !shoot && prev.shoot,
      pass, passJustPressed: pass && !prev.pass,
      sprint: Boolean(payload.sprint),
      switchPlayerJustPressed: false,
      pauseJustPressed: false,
    });
    this.networkPlayerPrevious.set(playerId, { shoot, pass });
  }

  public clearNetworkPlayerInput(playerId?: string): void {
    if (playerId) {
      const networkPlayer = this.players.find((p) => p.id === playerId);
      if (networkPlayer) networkPlayer.isNetworkControlled = false;
      this.networkPlayerInputs.delete(playerId);
      this.networkPlayerPrevious.delete(playerId);
    } else {
      for (const p of this.players) p.isNetworkControlled = false;
      this.networkPlayerInputs.clear();
      this.networkPlayerPrevious.clear();
    }
  }

  public stepSimulation(dt: number, inputState: InputState): void {
    if (this.screen !== 'playing') return;

    if (inputState.pauseJustPressed) {
      this.pause();
      return;
    }

    if (this.phase === 'kickoff') {
      this.phaseTimer -= dt;
      if (this.phaseTimer <= 0) {
        this.phase = 'live';
        this.callbacks.onPhaseChange('live');
      }
      return;
    }

    if (this.phase === 'goal_celebration') {
      this.phaseTimer -= dt;
      // Keep ball rolling gently inside net
      stepBallPhysics(this.ball, this.players, dt, false, this.physicsCallbacks);
      if (this.phaseTimer <= 0) {
        if (this.matchSettings.mode === 'training' || this.replayBuffer.length < 30) {
          this.finishGoalSequence();
        } else {
          this.phase = 'replay';
          this.replayPlayIndex = 0;
          this.replayAccumulator = 0;
          this.callbacks.onPhaseChange('replay');
        }
      }
      return;
    }

    if (this.phase === 'replay') {
      if (inputState.shootJustPressed || inputState.passJustPressed) {
        this.finishGoalSequence();
        return;
      }
      // 0.55x cinematic slow-mo replay playback
      this.replayAccumulator += dt * 60 * 0.58;
      while (this.replayAccumulator >= 1) {
        this.replayAccumulator -= 1;
        this.replayPlayIndex++;
      }
      if (this.replayPlayIndex >= this.replayBuffer.length) {
        this.finishGoalSequence();
      }
      return;
    }

    if (this.phase !== 'live') return;

    // Match clock
    if (this.matchSettings.mode !== 'training') {
      this.timeRemaining = Math.max(0, this.timeRemaining - dt);
      if (this.timeRemaining <= 0) {
        this.phase = 'fulltime';
        this.audio.playSfx('whistle_end', 0.9);
        if (this.matchSettings.mode === 'tournament') {
          this.recordTournamentResult();
        }
        this.callbacks.onPhaseChange('fulltime');
        this.setScreen('results');
        return;
      }
    }

    // Auto-switch to home outfield player who just won the ball
    if (this.ball.ownerId) {
      const owner = this.players.find((p) => p.id === this.ball.ownerId);
      if (!this.localPlayerId && owner && owner.side === 'home' && owner.role !== 'gk' && !owner.isControlled && !this.networkPlayerInputs.has(owner.id)) {
        for (const p of this.players) p.isControlled = p.id === owner.id;
      }
      if (owner?.side === 'home') this.stats.homePossessionTime += dt;
      else if (owner?.side === 'away') this.stats.awayPossessionTime += dt;
    }

    if (inputState.switchPlayerJustPressed && !this.localPlayerId) {
      this.switchControlledPlayer(true);
    }

    const controlled = this.players.find((p) => p.id === this.localPlayerId) ?? this.players.find((p) => p.isControlled) ?? this.players[0];

    // Process each player
    for (const p of this.players) {
      const hasBall = this.ball.ownerId === p.id;
      const playerInput = p.id === controlled.id ? inputState : this.networkPlayerInputs.get(p.id);
      if (playerInput) {
        // Local or network-controlled player
        stepPlayerMovement(p, playerInput.moveX, playerInput.moveZ, playerInput.sprint, hasBall, dt);

        if (hasBall) {
          // Charge shot while holding Space
          if (playerInput.shoot) {
            p.shootCharge = Math.min(1, p.shootCharge + dt * 1.65);
          } else if (playerInput.shootJustReleased || (p.shootCharge > 0 && !playerInput.shoot)) {
            const charge = Math.max(0.25, p.shootCharge);
            const hasAim = Math.hypot(playerInput.moveX, playerInput.moveZ) > 0.15;
            const aimX = hasAim ? playerInput.moveX : Math.sin(p.facing);
            const aimZ = hasAim ? playerInput.moveZ : Math.cos(p.facing);
            // Subtle goal-assist blend when facing right goal
            const toGoalX = HALF_LENGTH - p.pos.x;
            const toGoalZ = (this.matchSettings.mode === 'training' ? this.trainingTargetZ : 0) - p.pos.z;
            const gLen = Math.hypot(toGoalX, toGoalZ) || 1;
            const dirX = aimX > 0.15 ? aimX * 0.72 + (toGoalX / gLen) * 0.28 : aimX;
            const dirZ = aimX > 0.15 ? aimZ * 0.72 + (toGoalZ / gLen) * 0.28 : aimZ;
            const power = 25 + charge * 16;
            const loft = 1.6 + charge * 3.4;
            kickBall(p, this.ball, dirX, dirZ, power, loft, true, this.physicsCallbacks);
          }

          if (playerInput.passJustPressed) {
            const target = findBestPassTarget(p, this.players, playerInput.moveX, playerInput.moveZ);
            if (target) {
              const dx = target.pos.x - p.pos.x;
              const dz = target.pos.z - p.pos.z;
              const dist = Math.hypot(dx, dz);
              kickBall(p, this.ball, dx, dz, Math.min(34, 18 + dist * 0.42), 0.75, false, this.physicsCallbacks);
              // Switch control to receiver for crisp one-two passing!
              if (target.role !== 'gk') {
                for (const pl of this.players) pl.isControlled = pl.id === target.id;
              }
            } else {
              const ax = Math.hypot(playerInput.moveX, playerInput.moveZ) > 0.15 ? playerInput.moveX : Math.sin(p.facing);
              const az = Math.hypot(playerInput.moveX, playerInput.moveZ) > 0.15 ? playerInput.moveZ : Math.cos(p.facing);
              kickBall(p, this.ball, ax, az, 23, 0.9, false, this.physicsCallbacks);
            }
          }
        } else {
          p.shootCharge = 0;
          // Without ball: X or Space performs tackle/steal lunge
          if (playerInput.passJustPressed || playerInput.shootJustPressed) {
            attemptTackle(p, this.players, this.ball, this.physicsCallbacks);
          }
        }
      } else {
        // AI controlled player
        const aiDiff: Difficulty =
          p.side === 'home' ? 'normal' : this.matchSettings.difficulty;
        const dec = computeAIControl(p, this.players, this.ball, aiDiff, this.physicsCallbacks);
        stepPlayerMovement(p, dec.moveX, dec.moveZ, dec.sprint, hasBall, dt);
      }
    }

    resolvePlayerSeparation(this.players);
    stepBallPhysics(this.ball, this.players, dt, true, this.physicsCallbacks);
    this.recordReplayFrame();
  }

  private startLoop(): void {
    const tick = (nowMs: number) => {
      this.rafId = requestAnimationFrame(tick);
      this.timer.update(nowMs);
      const rawDt = Math.min(0.05, this.timer.getDelta());
      this.elapsed += rawDt;

      const inputState = this.input.poll();

      if (this.screen === 'playing') {
        this.accumulator += rawDt;
        while (this.accumulator >= FIXED_DT) {
          this.stepSimulation(FIXED_DT, inputState);
          // Clear edge triggers after first sub-step
          inputState.shootJustPressed = false;
          inputState.shootJustReleased = false;
          inputState.passJustPressed = false;
          inputState.switchPlayerJustPressed = false;
          inputState.pauseJustPressed = false;
          this.accumulator -= FIXED_DT;
        }
      }

      const replayFrame =
        this.phase === 'replay'
          ? this.replayBuffer[Math.min(this.replayPlayIndex, this.replayBuffer.length - 1)] ?? null
          : null;

      this.renderer.renderFrame(
        rawDt,
        this.elapsed,
        this.phase,
        this.screen !== 'playing' && this.screen !== 'paused',
        this.players,
        this.ball,
        replayFrame,
        this.lastScoringSide
      );

      this.hudSyncCounter++;
      if (this.hudSyncCounter % 3 === 0) {
        this.updateWindowGameState();
        if (this.screen === 'playing') {
          this.callbacks.onHudTick();
        }
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private updateWindowGameState(): void {
    const controlled = this.players.find((p) => p.isControlled) ?? this.players[0];
    const mappedScreen: 'title' | 'playing' | 'gameover' =
      this.screen === 'playing' || this.screen === 'paused'
        ? 'playing'
        : this.screen === 'results'
          ? 'gameover'
          : 'title';

    if (window.game) {
      window.game.state = {
        screen: mappedScreen,
        uiScreen: this.screen,
        phase: this.phase,
        mode: this.matchSettings.mode,
        score: this.stats.homeGoals,
        awayScore: this.stats.awayGoals,
        lives: 1,
        timeRemaining: Math.ceil(this.timeRemaining),
        player: controlled
          ? {
              x: Math.round(controlled.pos.x * 100) / 100,
              y: Math.round(controlled.pos.y * 100) / 100,
              z: Math.round(controlled.pos.z * 100) / 100,
              stamina: Math.round(controlled.stamina),
            }
          : { x: 0, y: 0, z: 0, stamina: 100 },
        ball: {
          x: Math.round(this.ball.pos.x * 100) / 100,
          y: Math.round(this.ball.pos.y * 100) / 100,
          z: Math.round(this.ball.pos.z * 100) / 100,
        },
      };
    }
  }

  private exposeAPIs(): void {
    window.game = {
      state: {
        screen: 'title',
        uiScreen: 'title',
        phase: 'idle',
        mode: 'quick',
        score: 0,
        awayScore: 0,
        lives: 1,
        timeRemaining: DEFAULT_MATCH_DURATION,
        player: { x: 0, y: 0, z: 0, stamina: 100 },
        ball: { x: 0, y: BALL_RADIUS, z: 0 },
      },
      sim: (seconds: number) => {
        const steps = Math.max(1, Math.round(seconds / FIXED_DT));
        for (let i = 0; i < steps; i++) {
          const inp = this.input.poll();
          this.stepSimulation(FIXED_DT, inp);
        }
        this.updateWindowGameState();
        this.callbacks.onHudTick();
      },
      pause: () => this.pause(),
      resume: () => this.resume(),
      startQuickMatch: () => this.startMatch('quick'),
    };

    window.NexusFutsalAPI = {
      version: '1.0.0',
      setInput: (payload) => this.input.setExternalInput(payload),
      clearInput: () => this.input.clearExternalInput(),
      startQuickMatch: (opts) => this.startMatch('quick', opts),
      startTraining: () => this.startMatch('training'),
      pause: () => this.pause(),
      resume: () => this.resume(),
      setLanguage: (lang) => this.setLanguage(lang),
      setGraphicsQuality: (q) => this.setGraphicsQuality(q),
      setLocalPlayerId: (playerId) => this.setLocalPlayerId(playerId),
      setNetworkPlayerInput: (playerId, payload) => this.setNetworkPlayerInput(playerId, payload),
      clearNetworkPlayerInput: (playerId) => this.clearNetworkPlayerInput(playerId),
      getState: () => ({
        screen: this.screen,
        phase: this.phase,
        mode: this.matchSettings.mode,
        homeScore: this.stats.homeGoals,
        awayScore: this.stats.awayGoals,
        timeRemaining: Math.ceil(this.timeRemaining),
        language: this.userSettings.language,
        graphics: this.userSettings.graphics,
      }),
    };

    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'NEXUS_NETWORK_PLAYER_INPUT' && typeof data.playerId === 'string') {
        this.setNetworkPlayerInput(data.playerId, data.state ?? {});
      } else if (data.type === 'NEXUS_CLEAR_NETWORK_INPUT') {
        this.clearNetworkPlayerInput(data.playerId);
      }
    });
    // Broadcast readiness to parent iframe (NEXUS PLAY host)
    window.parent?.postMessage({ type: 'NEXUS_FUTSAL_READY', version: '1.1.0' }, '*');
  }

  isReady(): boolean {
    return this.ready;
  }

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.input.dispose();
    this.audio.dispose();
    this.renderer.dispose();
  }
}
