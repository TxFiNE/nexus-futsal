export const COURT_LENGTH = 36; // X: -18 to +18
export const COURT_WIDTH = 20;  // Z: -10 to +10
export const HALF_LENGTH = COURT_LENGTH / 2;
export const HALF_WIDTH = COURT_WIDTH / 2;

export const GOAL_WIDTH = 3.8;
export const HALF_GOAL_WIDTH = GOAL_WIDTH / 2;
export const GOAL_HEIGHT = 2.15;
export const GOAL_DEPTH = 1.25;
export const GOAL_POST_RADIUS = 0.08;

export const BALL_RADIUS = 0.22;
export const GRAVITY = 22.0;
export const FLOOR_RESTITUTION = 0.56;
export const WALL_RESTITUTION = 0.74;
export const POST_RESTITUTION = 0.82;
export const COURT_FRICTION = 0.982; // per 1/60s step on floor
export const AIR_DRAG = 0.996;

export const PLAYER_RADIUS = 0.42;
export const PLAYER_WALK_SPEED = 7.4;
export const PLAYER_SPRINT_SPEED = 10.6;
export const PLAYER_GK_SPEED = 6.6;
export const PLAYER_ACCEL = 26.0;
export const DRIBBLE_SPEED_FACTOR = 0.91;

export const STAMINA_DRAIN_PER_SEC = 28.0;
export const STAMINA_REGEN_PER_SEC = 18.0;

export const FIXED_DT = 1 / 60;
export const REPLAY_FPS = 60;
export const REPLAY_SECONDS = 3.2;
export const REPLAY_MAX_FRAMES = Math.floor(REPLAY_FPS * REPLAY_SECONDS);

export const DEFAULT_MATCH_DURATION = 180; // 3 minutes

export const ROLE_ANCHORS: Record<string, { x: number; z: number }> = {
  gk: { x: -16.7, z: 0 },
  def: { x: -9.5, z: 0 },
  mid_l: { x: -3.2, z: -5.4 },
  mid_r: { x: -3.2, z: 5.4 },
  fwd: { x: -1.1, z: 0 },
};

export const KICKOFF_POSITIONS: Record<string, { x: number; z: number }> = {
  gk: { x: -16.8, z: 0 },
  def: { x: -10.0, z: 0 },
  mid_l: { x: -4.2, z: -5.2 },
  mid_r: { x: -4.2, z: 5.2 },
  fwd: { x: -1.2, z: 0 },
};
