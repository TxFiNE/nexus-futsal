export const COURT_LENGTH = 100; // Full-size football pitch, X: -50 to +50
export const COURT_WIDTH = 64;  // Full-size football pitch, Z: -32 to +32
export const HALF_LENGTH = COURT_LENGTH / 2;
export const HALF_WIDTH = COURT_WIDTH / 2;

export const GOAL_WIDTH = 7.32;
export const HALF_GOAL_WIDTH = GOAL_WIDTH / 2;
export const GOAL_HEIGHT = 2.44;
export const GOAL_DEPTH = 2.4;
export const GOAL_POST_RADIUS = 0.08;

export const BALL_RADIUS = 0.22;
export const GRAVITY = 22.0;
export const FLOOR_RESTITUTION = 0.56;
export const WALL_RESTITUTION = 0.74;
export const POST_RESTITUTION = 0.82;
export const COURT_FRICTION = 0.991; // per 1/60s step on floor
export const AIR_DRAG = 0.996;

export const PLAYER_RADIUS = 0.42;
export const PLAYER_WALK_SPEED = 12.2;
export const PLAYER_SPRINT_SPEED = 16.8;
export const PLAYER_GK_SPEED = 9.5;
export const PLAYER_ACCEL = 38.0;
export const DRIBBLE_SPEED_FACTOR = 0.94;

export const STAMINA_DRAIN_PER_SEC = 22.0;
export const STAMINA_REGEN_PER_SEC = 16.0;

export const FIXED_DT = 1 / 60;
export const REPLAY_FPS = 60;
export const REPLAY_SECONDS = 3.2;
export const REPLAY_MAX_FRAMES = Math.floor(REPLAY_FPS * REPLAY_SECONDS);

export const DEFAULT_MATCH_DURATION = 180; // 3 minutes

export const ROLE_ANCHORS: Record<string, { x: number; z: number }> = {
  gk: { x: -47, z: 0 },
  def_l: { x: -37, z: -14 },
  def_c1: { x: -39, z: -5 },
  def_c2: { x: -39, z: 5 },
  def_r: { x: -37, z: 14 },
  mid_l: { x: -23, z: -18 },
  mid_c: { x: -25, z: 0 },
  mid_r: { x: -23, z: 18 },
  wing_l: { x: -8, z: -25 },
  wing_r: { x: -8, z: 25 },
  fwd: { x: -5, z: 0 },
};

export const KICKOFF_POSITIONS: Record<string, { x: number; z: number }> = {
  gk: { x: -47, z: 0 },
  def_l: { x: -37, z: -14 },
  def_c1: { x: -40, z: -5 },
  def_c2: { x: -40, z: 5 },
  def_r: { x: -37, z: 14 },
  mid_l: { x: -23, z: -18 },
  mid_c: { x: -25, z: 0 },
  mid_r: { x: -23, z: 18 },
  wing_l: { x: -8, z: -25 },
  wing_r: { x: -8, z: 25 },
  fwd: { x: -5, z: 0 },
};
