import {
  AIR_DRAG,
  BALL_RADIUS,
  COURT_FRICTION,
  DRIBBLE_SPEED_FACTOR,
  FLOOR_RESTITUTION,
  GOAL_DEPTH,
  GOAL_HEIGHT,
  GOAL_POST_RADIUS,
  GRAVITY,
  HALF_GOAL_WIDTH,
  HALF_LENGTH,
  HALF_WIDTH,
  PLAYER_ACCEL,
  PLAYER_GK_SPEED,
  PLAYER_RADIUS,
  PLAYER_SPRINT_SPEED,
  PLAYER_WALK_SPEED,
  POST_RESTITUTION,
  STAMINA_DRAIN_PER_SEC,
  STAMINA_REGEN_PER_SEC,
  WALL_RESTITUTION,
} from '../core/constants';
import type { BallEntity, PlayerEntity, TeamSide } from '../types';

export interface PhysicsCallbacks {
  onBounce?: (impactSpeed: number) => void;
  onPostHit?: (impactSpeed: number) => void;
  onGoal?: (scoringSide: TeamSide) => void;
  onPass?: (side: TeamSide) => void;
  onShoot?: (side: TeamSide) => void;
  onTackle?: (side: TeamSide) => void;
}

export function stepPlayerMovement(
  p: PlayerEntity,
  moveX: number,
  moveZ: number,
  wantSprint: boolean,
  hasBall: boolean,
  dt: number
): void {
  if (p.kickTimer > 0) p.kickTimer = Math.max(0, p.kickTimer - dt);
  if (p.tackleTimer > 0) p.tackleTimer = Math.max(0, p.tackleTimer - dt);
  if (p.stunTimer > 0) p.stunTimer = Math.max(0, p.stunTimer - dt);
  if (p.diveTimer > 0) {
    p.diveTimer = Math.max(0, p.diveTimer - dt);
    if (p.diveTimer === 0) p.diveDir = 0;
  }

  const inputMag = Math.hypot(moveX, moveZ);
  const sprinting = wantSprint && inputMag > 0.15 && p.stamina > 6 && p.stunTimer <= 0;

  if (sprinting) {
    p.stamina = Math.max(0, p.stamina - STAMINA_DRAIN_PER_SEC * dt);
  } else {
    p.stamina = Math.min(100, p.stamina + STAMINA_REGEN_PER_SEC * dt);
  }

  let maxSpeed = p.role === 'gk' ? PLAYER_GK_SPEED : sprinting ? PLAYER_SPRINT_SPEED : PLAYER_WALK_SPEED;
  if (hasBall) maxSpeed *= DRIBBLE_SPEED_FACTOR;
  if (p.stunTimer > 0) maxSpeed *= 0.35;

  const targetVx = inputMag > 0.05 ? moveX * maxSpeed : 0;
  const targetVz = inputMag > 0.05 ? moveZ * maxSpeed : 0;

  const accel = Math.min(1, PLAYER_ACCEL * dt);
  p.vel.x += (targetVx - p.vel.x) * accel;
  p.vel.z += (targetVz - p.vel.z) * accel;

  p.pos.x += p.vel.x * dt;
  p.pos.z += p.vel.z * dt;

  // Clamp inside court boards
  const maxX = HALF_LENGTH - PLAYER_RADIUS - 0.1;
  const maxZ = HALF_WIDTH - PLAYER_RADIUS - 0.1;
  p.pos.x = Math.max(-maxX, Math.min(maxX, p.pos.x));
  p.pos.z = Math.max(-maxZ, Math.min(maxZ, p.pos.z));
  p.pos.y = 0;

  const speed = Math.hypot(p.vel.x, p.vel.z);
  p.speedNorm = Math.min(1.4, speed / PLAYER_WALK_SPEED);
  if (speed > 0.25) {
    const targetFacing = Math.atan2(p.vel.x, p.vel.z);
    let diff = targetFacing - p.facing;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    p.facing += diff * Math.min(1, 16 * dt);
    p.animPhase += speed * dt * 2.15;
  } else {
    p.animPhase += dt * 1.4;
  }
}

export function resolvePlayerSeparation(players: PlayerEntity[]): void {
  const minDist = PLAYER_RADIUS * 2.05;
  for (let i = 0; i < players.length; i++) {
    for (let j = i + 1; j < players.length; j++) {
      const a = players[i];
      const b = players[j];
      const dx = b.pos.x - a.pos.x;
      const dz = b.pos.z - a.pos.z;
      const d = Math.hypot(dx, dz);
      if (d > 0.0001 && d < minDist) {
        const push = (minDist - d) * 0.5;
        const nx = dx / d;
        const nz = dz / d;
        a.pos.x -= nx * push;
        a.pos.z -= nz * push;
        b.pos.x += nx * push;
        b.pos.z += nz * push;
      }
    }
  }
}

export function kickBall(
  player: PlayerEntity,
  ball: BallEntity,
  dirX: number,
  dirZ: number,
  power: number,
  loftY: number,
  isShot: boolean,
  cb: PhysicsCallbacks
): void {
  const len = Math.hypot(dirX, dirZ) || 1;
  const nx = dirX / len;
  const nz = dirZ / len;

  ball.ownerId = null;
  ball.pickupCooldown = 0.24;
  ball.lastTouchSide = player.side;
  ball.lastTouchPlayerName = player.name;
  ball.pos.x = player.pos.x + nx * (PLAYER_RADIUS + BALL_RADIUS + 0.14);
  ball.pos.z = player.pos.z + nz * (PLAYER_RADIUS + BALL_RADIUS + 0.14);
  ball.pos.y = Math.max(BALL_RADIUS, ball.pos.y);

  ball.vel.x = nx * power + player.vel.x * 0.22;
  ball.vel.z = nz * power + player.vel.z * 0.22;
  ball.vel.y = loftY;

  player.facing = Math.atan2(nx, nz);
  player.kickTimer = 0.28;
  player.shootCharge = 0;

  if (isShot) cb.onShoot?.(player.side);
  else cb.onPass?.(player.side);
}

export function attemptTackle(
  tackler: PlayerEntity,
  players: PlayerEntity[],
  ball: BallEntity,
  cb: PhysicsCallbacks
): boolean {
  if (tackler.tackleTimer > 0 || tackler.stunTimer > 0) return false;
  tackler.tackleTimer = 0.55;

  // Lunge slightly forward
  const fx = Math.sin(tackler.facing);
  const fz = Math.cos(tackler.facing);
  tackler.vel.x += fx * 5.2;
  tackler.vel.z += fz * 5.2;

  const distBall = Math.hypot(ball.pos.x - tackler.pos.x, ball.pos.z - tackler.pos.z);
  if (distBall < 1.65 && ball.pos.y < 1.2) {
    if (ball.ownerId && ball.ownerId !== tackler.id) {
      const prevOwner = players.find((p) => p.id === ball.ownerId);
      if (prevOwner && prevOwner.side !== tackler.side) {
        prevOwner.stunTimer = 0.65;
        ball.ownerId = tackler.id;
        ball.lastTouchSide = tackler.side;
        ball.lastTouchPlayerName = tackler.name;
        ball.pickupCooldown = 0.18;
        cb.onTackle?.(tackler.side);
        return true;
      }
    } else if (!ball.ownerId) {
      ball.ownerId = tackler.id;
      ball.lastTouchSide = tackler.side;
      ball.lastTouchPlayerName = tackler.name;
      cb.onTackle?.(tackler.side);
      return true;
    }
  }
  return false;
}

export function findBestPassTarget(
  passer: PlayerEntity,
  players: PlayerEntity[],
  aimX: number,
  aimZ: number
): PlayerEntity | null {
  const hasAim = Math.hypot(aimX, aimZ) > 0.2;
  const dirX = hasAim ? aimX : Math.sin(passer.facing);
  const dirZ = hasAim ? aimZ : Math.cos(passer.facing);
  const dLen = Math.hypot(dirX, dirZ) || 1;
  const nx = dirX / dLen;
  const nz = dirZ / dLen;

  let best: PlayerEntity | null = null;
  let bestScore = -Infinity;

  for (const mate of players) {
    if (mate.side !== passer.side || mate.id === passer.id) continue;
    const dx = mate.pos.x - passer.pos.x;
    const dz = mate.pos.z - passer.pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 1.2 || dist > 58) continue;
    const dot = (dx / dist) * nx + (dz / dist) * nz;
    if (dot < -0.15) continue;
    const score = dot * 3.0 - dist * 0.026 + (mate.role === 'gk' ? -0.6 : 0.2);
    if (score > bestScore) {
      bestScore = score;
      best = mate;
    }
  }
  return best;
}

export function stepBallPhysics(
  ball: BallEntity,
  players: PlayerEntity[],
  dt: number,
  allowGoal: boolean,
  cb: PhysicsCallbacks
): void {
  if (ball.pickupCooldown > 0) {
    ball.pickupCooldown = Math.max(0, ball.pickupCooldown - dt);
  }

  // If owned by a player, smoothly glue ball ahead of their feet (dribbling)
  if (ball.ownerId) {
    const owner = players.find((p) => p.id === ball.ownerId);
    if (!owner || owner.stunTimer > 0) {
      ball.ownerId = null;
    } else {
      const fx = Math.sin(owner.facing);
      const fz = Math.cos(owner.facing);
      const dribbleDist = PLAYER_RADIUS + BALL_RADIUS + 0.16;
      const targetX = owner.pos.x + fx * dribbleDist;
      const targetZ = owner.pos.z + fz * dribbleDist;
      ball.pos.x += (targetX - ball.pos.x) * Math.min(1, 24 * dt);
      ball.pos.z += (targetZ - ball.pos.z) * Math.min(1, 24 * dt);
      ball.pos.y = BALL_RADIUS;
      ball.vel.x = owner.vel.x;
      ball.vel.y = 0;
      ball.vel.z = owner.vel.z;
      return;
    }
  }

  // Free-flight / rolling ball physics
  ball.vel.y -= GRAVITY * dt;
  ball.pos.x += ball.vel.x * dt;
  ball.pos.y += ball.vel.y * dt;
  ball.pos.z += ball.vel.z * dt;

  // Floor collision
  if (ball.pos.y <= BALL_RADIUS) {
    ball.pos.y = BALL_RADIUS;
    if (ball.vel.y < -1.8) {
      cb.onBounce?.(-ball.vel.y);
      ball.vel.y = -ball.vel.y * FLOOR_RESTITUTION;
    } else {
      ball.vel.y = 0;
    }
    ball.vel.x *= COURT_FRICTION;
    ball.vel.z *= COURT_FRICTION;
  } else {
    ball.vel.x *= AIR_DRAG;
    ball.vel.z *= AIR_DRAG;
  }

  // Side boards (Z walls)
  const wallZ = HALF_WIDTH - BALL_RADIUS;
  if (ball.pos.z > wallZ) {
    ball.pos.z = wallZ;
    ball.vel.z = -Math.abs(ball.vel.z) * WALL_RESTITUTION;
    cb.onBounce?.(Math.abs(ball.vel.z));
  } else if (ball.pos.z < -wallZ) {
    ball.pos.z = -wallZ;
    ball.vel.z = Math.abs(ball.vel.z) * WALL_RESTITUTION;
    cb.onBounce?.(Math.abs(ball.vel.z));
  }

  // Goalpost & crossbar collisions at both ends (x = -HALF_LENGTH and +HALF_LENGTH)
  for (const sign of [-1, 1]) {
    const gx = sign * HALF_LENGTH;
    // Left and right vertical posts
    for (const pz of [-HALF_GOAL_WIDTH, HALF_GOAL_WIDTH]) {
      if (ball.pos.y <= GOAL_HEIGHT + BALL_RADIUS) {
        const dx = ball.pos.x - gx;
        const dz = ball.pos.z - pz;
        const dist = Math.hypot(dx, dz);
        const minD = BALL_RADIUS + GOAL_POST_RADIUS;
        if (dist < minD && dist > 0.0001) {
          const nx = dx / dist;
          const nz = dz / dist;
          ball.pos.x = gx + nx * minD;
          ball.pos.z = pz + nz * minD;
          const vn = ball.vel.x * nx + ball.vel.z * nz;
          if (vn < 0) {
            ball.vel.x -= (1 + POST_RESTITUTION) * vn * nx;
            ball.vel.z -= (1 + POST_RESTITUTION) * vn * nz;
            cb.onPostHit?.(-vn);
          }
        }
      }
    }
    // Crossbar
    if (Math.abs(ball.pos.z) <= HALF_GOAL_WIDTH + BALL_RADIUS) {
      const dx = ball.pos.x - gx;
      const dy = ball.pos.y - GOAL_HEIGHT;
      const dist = Math.hypot(dx, dy);
      const minD = BALL_RADIUS + GOAL_POST_RADIUS;
      if (dist < minD && dist > 0.0001) {
        const nx = dx / dist;
        const ny = dy / dist;
        ball.pos.x = gx + nx * minD;
        ball.pos.y = GOAL_HEIGHT + ny * minD;
        const vn = ball.vel.x * nx + ball.vel.y * ny;
        if (vn < 0) {
          ball.vel.x -= (1 + POST_RESTITUTION) * vn * nx;
          ball.vel.y -= (1 + POST_RESTITUTION) * vn * ny;
          cb.onPostHit?.(-vn);
        }
      }
    }
  }

  // Check end boards vs goal mouth
  const inGoalMouth =
    Math.abs(ball.pos.z) < HALF_GOAL_WIDTH - BALL_RADIUS * 0.45 &&
    ball.pos.y < GOAL_HEIGHT - BALL_RADIUS * 0.25;

  if (!inGoalMouth) {
    const wallX = HALF_LENGTH - BALL_RADIUS;
    if (ball.pos.x > wallX) {
      ball.pos.x = wallX;
      ball.vel.x = -Math.abs(ball.vel.x) * WALL_RESTITUTION;
      cb.onBounce?.(Math.abs(ball.vel.x));
    } else if (ball.pos.x < -wallX) {
      ball.pos.x = -wallX;
      ball.vel.x = Math.abs(ball.vel.x) * WALL_RESTITUTION;
      cb.onBounce?.(Math.abs(ball.vel.x));
    }
  } else {
    // Inside goal mouth: clamp to net back/sides and trigger goal when crossing line
    const netBackX = HALF_LENGTH + GOAL_DEPTH - BALL_RADIUS;
    if (ball.pos.x > netBackX) {
      ball.pos.x = netBackX;
      ball.vel.x *= -0.18;
      ball.vel.z *= 0.45;
    } else if (ball.pos.x < -netBackX) {
      ball.pos.x = -netBackX;
      ball.vel.x *= -0.18;
      ball.vel.z *= 0.45;
    }

    if (allowGoal) {
      if (ball.pos.x > HALF_LENGTH + BALL_RADIUS * 0.6) {
        cb.onGoal?.('home');
        return;
      } else if (ball.pos.x < -(HALF_LENGTH + BALL_RADIUS * 0.6)) {
        cb.onGoal?.('away');
        return;
      }
    }
  }

  // Player pickup / goalkeeper save collision
  if (ball.pickupCooldown <= 0) {
    for (const p of players) {
      if (p.stunTimer > 0) continue;
      const dx = ball.pos.x - p.pos.x;
      const dz = ball.pos.z - p.pos.z;
      const dist = Math.hypot(dx, dz);
      const reach = p.role === 'gk' ? 1.05 : PLAYER_RADIUS + BALL_RADIUS + 0.26;
      const maxH = p.role === 'gk' ? 1.85 : 1.05;

      if (dist < reach && ball.pos.y <= maxH) {
        const ballSpeed = Math.hypot(ball.vel.x, ball.vel.z);
        if (p.role === 'gk' && ballSpeed > 11.5) {
          // Dramatic GK parry/deflection
          const clearDirX = p.side === 'home' ? 1 : -1;
          ball.vel.x = clearDirX * (6 + Math.random() * 4);
          ball.vel.z = (ball.pos.z - p.pos.z) * 4.5 + (Math.random() - 0.5) * 4;
          ball.vel.y = 2.8;
          ball.pickupCooldown = 0.28;
          ball.lastTouchSide = p.side;
          ball.lastTouchPlayerName = p.name;
          p.diveDir = ball.pos.z >= p.pos.z ? 1 : -1;
          p.diveTimer = 0.55;
          cb.onTackle?.(p.side);
          break;
        } else {
          ball.ownerId = p.id;
          ball.lastTouchSide = p.side;
          ball.lastTouchPlayerName = p.name;
          break;
        }
      }
    }
  }
}
