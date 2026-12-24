export type Language = 'en' | 'fa';
export type GraphicsQuality = 'low' | 'medium' | 'high';
export type GameMode = 'quick' | 'tournament' | 'training';
export type Difficulty = 'easy' | 'normal' | 'hard';
export type TeamSide = 'home' | 'away';
export type PlayerRole = 'gk' | 'def_l' | 'def_c1' | 'def_c2' | 'def_r' | 'mid_l' | 'mid_c' | 'mid_r' | 'wing_l' | 'wing_r' | 'fwd';

export type ScreenState =
  | 'title'
  | 'team_select'
  | 'tournament'
  | 'playing'
  | 'paused'
  | 'results'
  | 'settings';

export type MatchPhase =
  | 'idle'
  | 'kickoff'
  | 'live'
  | 'goal_celebration'
  | 'replay'
  | 'fulltime';

export interface TeamConfig {
  id: string;
  name: string;
  nameFa: string;
  shortName: string;
  primaryColor: string;
  secondaryColor: string;
  gkColor: string;
  rating: number;
  rosterNames: [string, string, string, string, string];
}

export interface MatchSettings {
  mode: GameMode;
  durationSeconds: number;
  difficulty: Difficulty;
  homeTeamId: string;
  awayTeamId: string;
  customHomePrimary: string | null;
  customHomeSecondary: string | null;
}

export interface UserSettings {
  language: Language;
  graphics: GraphicsQuality;
  musicVolume: number;
  sfxVolume: number;
  muted: boolean;
}

export interface InputState {
  moveX: number; // -1..1 (right/left on screen -> +X / -X or camera aligned)
  moveZ: number; // -1..1 (down/up on screen -> +Z / -Z)
  shoot: boolean;
  shootJustPressed: boolean;
  shootJustReleased: boolean;
  pass: boolean;
  passJustPressed: boolean;
  sprint: boolean;
  switchPlayerJustPressed: boolean;
  pauseJustPressed: boolean;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface PlayerEntity {
  id: string;
  side: TeamSide;
  role: PlayerRole;
  number: number;
  name: string;
  pos: Vec3;
  vel: Vec3;
  facing: number; // radians, 0 = +Z, PI/2 = +X
  stamina: number; // 0..100
  isControlled: boolean;
  isNetworkControlled?: boolean;
  kickTimer: number;
  tackleTimer: number;
  stunTimer: number;
  diveDir: number; // -1, 0, 1 for GK dive
  diveTimer: number;
  animPhase: number;
  speedNorm: number;
  shootCharge: number; // 0..1
}

export interface BallEntity {
  pos: Vec3;
  vel: Vec3;
  spin: Vec3;
  ownerId: string | null;
  lastTouchSide: TeamSide | null;
  lastTouchPlayerName: string;
  pickupCooldown: number;
}

export interface ReplayPlayerSnap {
  x: number;
  y: number;
  z: number;
  facing: number;
  animPhase: number;
  speedNorm: number;
  kickTimer: number;
  diveDir: number;
  diveTimer: number;
}

export interface ReplayFrame {
  ball: Vec3;
  ballVel: Vec3;
  players: ReplayPlayerSnap[];
}

export interface MatchStats {
  homeGoals: number;
  awayGoals: number;
  homeShots: number;
  awayShots: number;
  homePasses: number;
  awayPasses: number;
  homeTackles: number;
  awayTackles: number;
  homePossessionTime: number;
  awayPossessionTime: number;
  trainingTargetsHit: number;
}

export interface TournamentMatch {
  homeTeamId: string;
  awayTeamId: string;
  homeScore: number | null;
  awayScore: number | null;
  winnerId: string | null;
}

export interface TournamentState {
  playerTeamId: string;
  round: number; // 0 = Semis, 1 = Final, 2 = Complete
  semis: [TournamentMatch, TournamentMatch];
  final: TournamentMatch | null;
  championId: string | null;
}

export interface ExternalControllerPayload {
  moveX?: number;
  moveZ?: number;
  shoot?: boolean;
  pass?: boolean;
  sprint?: boolean;
  switchPlayer?: boolean;
  pause?: boolean;
}

export interface NexusFutsalAPI {
  version: string;
  setInput(payload: ExternalControllerPayload): void;
  clearInput(): void;
  startQuickMatch(options?: Partial<MatchSettings>): void;
  startTraining(): void;
  pause(): void;
  resume(): void;
  setLanguage(lang: Language): void;
  setGraphicsQuality(quality: GraphicsQuality): void;
  getState(): {
    screen: ScreenState;
    phase: MatchPhase;
    mode: GameMode;
    homeScore: number;
    awayScore: number;
    timeRemaining: number;
    language: Language;
    graphics: GraphicsQuality;
  };
}

export interface GameHandle {
  state: {
    screen: 'title' | 'playing' | 'gameover';
    uiScreen: ScreenState;
    phase: MatchPhase;
    mode: GameMode;
    score: number;
    awayScore: number;
    lives: number;
    timeRemaining: number;
    player: { x: number; y: number; z: number; stamina: number };
    ball: { x: number; y: number; z: number };
  };
  sim(seconds: number): void;
  pause(): void;
  resume(): void;
  startQuickMatch(): void;
}

declare global {
  interface Window {
    game?: GameHandle;
    NexusFutsalAPI?: NexusFutsalAPI;
  }
}
