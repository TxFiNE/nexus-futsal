import { HALF_GOAL_WIDTH, HALF_LENGTH, HALF_WIDTH, ROLE_ANCHORS } from '../core/constants';
import {
  attemptTackle,
  findBestPassTarget,
  kickBall,
  type PhysicsCallbacks,
} from '../physics/FutsalPhysics';
import type { BallEntity, Difficulty, PlayerEntity } from '../types';

export interface AIDecision {
  moveX: number;
  moveZ: number;
  sprint: boolean;
}

const DIFF_PARAMS: Record<
  Difficulty,
  { speedScale: number; reaction: number; shotAccuracy: number; tackleProb: number }
> = {
  easy: { speedScale: 0.78, reaction: 0.65, shotAccuracy: 0.55, tackleProb: 0.03 },
  normal: { speedScale: 0.92, reaction: 0.85, shotAccuracy: 0.78, tackleProb: 0.065 },
  hard: { speedScale: 1.03, reaction: 1.0, shotAccuracy: 0.92, tackleProb: 0.11 },
};

export function computeAIControl(
  p: PlayerEntity,
  players: PlayerEntity[],
  ball: BallEntity,
  difficulty: Difficulty,
  cb: PhysicsCallbacks
): AIDecision {
  const params = DIFF_PARAMS[difficulty];
  const attackDir = p.side === 'home' ? 1 : -1;
  const enemyGoalX = attackDir * HALF_LENGTH;
  const ownGoalX = -attackDir * HALF_LENGTH;

  // Goalkeeper AI
  if (p.role === 'gk') {
    const hasBall = ball.ownerId === p.id;
    if (hasBall) {
      // Distribute ball quickly to an open teammate
      const target = findBestPassTarget(p, players, attackDir, 0);
      if (target) {
        const dx = target.pos.x - p.pos.x;
        const dz = target.pos.z - p.pos.z;
        const dist = Math.hypot(dx, dz);
        kickBall(p, ball, dx, dz, Math.min(18, 9 + dist * 0.55), 1.4, false, cb);
      } else {
        kickBall(p, ball, attackDir, (Math.random() - 0.5) * 0.5, 16, 2.2, false, cb);
      }
      return { moveX: 0, moveZ: 0, sprint: false };
    }

    // Track ball angle across goal mouth
    const targetX = ownGoalX + attackDir * 1.35;
    const clampedZ = Math.max(-HALF_GOAL_WIDTH + 0.35, Math.min(HALF_GOAL_WIDTH - 0.35, ball.pos.z * 0.68));
    const dx = targetX - p.pos.x;
    const dz = clampedZ - p.pos.z;
    const dist = Math.hypot(dx, dz);

    // Dive trigger if fast shot approaching own goal
    const ballHeadingToGoal = attackDir === 1 ? ball.vel.x < -9.0 : ball.vel.x > 9.0;
    const nearOwnGoal = Math.abs(ball.pos.x - ownGoalX) < 6.5;
    if (ballHeadingToGoal && nearOwnGoal && p.diveTimer <= 0 && Math.abs(ball.pos.z - p.pos.z) > 0.6) {
      p.diveDir = ball.pos.z > p.pos.z ? 1 : -1;
      p.diveTimer = 0.5;
    }

    if (dist < 0.18) {
      p.facing = Math.atan2(ball.pos.x - p.pos.x, ball.pos.z - p.pos.z);
      return { moveX: 0, moveZ: 0, sprint: false };
    }
    return {
      moveX: (dx / dist) * params.speedScale,
      moveZ: (dz / dist) * params.speedScale,
      sprint: dist > 1.2,
    };
  }

  // Outfield player WITH the ball
  if (ball.ownerId === p.id) {
    const distToGoal = Math.hypot(enemyGoalX - p.pos.x, -p.pos.z);

    // Shoot if within range
    if (distToGoal < 12.5 && Math.abs(p.pos.z) < 6.5) {
      const aimZ = (Math.random() - 0.5) * (HALF_GOAL_WIDTH * 1.5) * (1.2 - params.shotAccuracy * 0.4);
      const dx = enemyGoalX - p.pos.x;
      const dz = aimZ - p.pos.z;
      const power = 18.5 + Math.random() * 5.5;
      kickBall(p, ball, dx, dz, power, 2.2 + Math.random() * 1.8, true, cb);
      return { moveX: 0, moveZ: 0, sprint: false };
    }

    // Check if pressured by nearby opponent
    let nearestOppDist = Infinity;
    for (const other of players) {
      if (other.side === p.side) continue;
      const d = Math.hypot(other.pos.x - p.pos.x, other.pos.z - p.pos.z);
      if (d < nearestOppDist) nearestOppDist = d;
    }

    if (nearestOppDist < 2.6 && Math.random() < 0.08 * params.reaction) {
      const mate = findBestPassTarget(p, players, attackDir, 0);
      if (mate) {
        const dx = mate.pos.x - p.pos.x;
        const dz = mate.pos.z - p.pos.z;
        const dist = Math.hypot(dx, dz);
        kickBall(p, ball, dx, dz, Math.min(18, 9.5 + dist * 0.5), 0.7, false, cb);
        return { moveX: 0, moveZ: 0, sprint: false };
      }
    }

    // Dribble toward opponent goal while weaving slightly away from pressure
    const goalDx = enemyGoalX - p.pos.x;
    const goalDz = (p.pos.z > 0 ? -1.5 : 1.5) - p.pos.z;
    const gLen = Math.hypot(goalDx, goalDz) || 1;
    return {
      moveX: (goalDx / gLen) * params.speedScale,
      moveZ: (goalDz / gLen) * params.speedScale,
      sprint: distToGoal > 7.0 && p.stamina > 35,
    };
  }

  // Outfield player WITHOUT the ball
  const ballOwner = ball.ownerId ? players.find((x) => x.id === ball.ownerId) : null;
  const teamHasBall = ballOwner?.side === p.side;

  // Determine if this AI is the closest non-GK teammate to the ball
  let isClosestChaser = true;
  const myBallDist = Math.hypot(ball.pos.x - p.pos.x, ball.pos.z - p.pos.z);
  for (const mate of players) {
    if (mate.side !== p.side || mate.id === p.id || mate.role === 'gk') continue;
    if (mate.isControlled) {
      // Human controls pressing if close
      const d = Math.hypot(ball.pos.x - mate.pos.x, ball.pos.z - mate.pos.z);
      if (d < myBallDist + 1.8) {
        isClosestChaser = false;
        break;
      }
    } else {
      const d = Math.hypot(ball.pos.x - mate.pos.x, ball.pos.z - mate.pos.z);
      if (d < myBallDist - 0.15) {
        isClosestChaser = false;
        break;
      }
    }
  }

  // If defending or loose ball and closest chaser -> press the ball!
  if (!teamHasBall && isClosestChaser) {
    const dx = ball.pos.x - p.pos.x;
    const dz = ball.pos.z - p.pos.z;
    const d = Math.hypot(dx, dz) || 1;

    if (ballOwner && ballOwner.side !== p.side && d < 1.55 && Math.random() < params.tackleProb) {
      attemptTackle(p, players, ball, cb);
    }

    return {
      moveX: (dx / d) * params.speedScale,
      moveZ: (dz / d) * params.speedScale,
      sprint: d > 3.0 && p.stamina > 25,
    };
  }

  // Otherwise hold dynamic tactical formation shifted by ball position
  const base = ROLE_ANCHORS[p.role] ?? { x: -4, z: 0 };
  const anchorX = base.x * attackDir;
  const anchorZ = base.z;

  const shiftX = ball.pos.x * 0.42 + (teamHasBall ? attackDir * 3.8 : -attackDir * 2.4);
  const shiftZ = ball.pos.z * 0.3;

  const targetX = Math.max(-HALF_LENGTH + 2.5, Math.min(HALF_LENGTH - 2.5, anchorX + shiftX * 0.55));
  const targetZ = Math.max(-HALF_WIDTH + 1.8, Math.min(HALF_WIDTH - 1.8, anchorZ + shiftZ));

  const dx = targetX - p.pos.x;
  const dz = targetZ - p.pos.z;
  const dist = Math.hypot(dx, dz);

  if (dist < 0.65) {
    // Face the ball while holding position
    p.facing = Math.atan2(ball.pos.x - p.pos.x, ball.pos.z - p.pos.z);
    return { moveX: 0, moveZ: 0, sprint: false };
  }

  return {
    moveX: (dx / dist) * params.speedScale * 0.88,
    moveZ: (dz / dist) * params.speedScale * 0.88,
    sprint: dist > 6.5 && p.stamina > 45,
  };
}
