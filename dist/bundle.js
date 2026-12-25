// ../opt/pillowfort/web-kit/platform.ts
var HOST_STORAGE_TIMEOUT_MS = 2e3;
var timedOutStorages = /* @__PURE__ */ new WeakSet();
function getPillowfort() {
  return globalThis.pillowfort;
}
function callHostStorage(storage, fn) {
  if (timedOutStorages.has(storage)) {
    return Promise.reject(new Error("Host storage timed out"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOutStorages.add(storage);
      console.warn(
        "[web-kit] host storage timed out; falling back to localStorage for this session."
      );
      reject(new Error("Host storage timed out"));
    }, HOST_STORAGE_TIMEOUT_MS);
    Promise.resolve().then(fn).then(
      (value) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}
function readLocalStorage(key, defaultValue) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === void 0) return defaultValue;
    return JSON.parse(raw);
  } catch {
    return defaultValue;
  }
}
function writeLocalStorage(key, value) {
  try {
    if (value === void 0) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== void 0) {
      globalThis.localStorage?.setItem(key, serialized);
    }
  } catch {
  }
}
async function loadState(key, defaultValue) {
  const storage = getPillowfort()?.storage;
  if (storage?.get) {
    try {
      const value = await callHostStorage(
        storage,
        () => storage.get(key, defaultValue)
      );
      return value === null || value === void 0 ? defaultValue : value;
    } catch {
    }
  }
  return readLocalStorage(key, defaultValue);
}
async function saveState(key, value) {
  const storage = getPillowfort()?.storage;
  if (storage?.set) {
    try {
      return await callHostStorage(storage, () => storage.set(key, value));
    } catch {
    }
  }
  writeLocalStorage(key, value);
  return value;
}

// ../opt/pillowfort/web-kit/audio.ts
function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
async function readSavedMute(key) {
  const val = await loadState(key, null);
  return typeof val === "boolean" ? val : null;
}
function writeSavedMute(key, muted) {
  void saveState(key, muted);
}
function createAudio(options = {}) {
  let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
  let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
  let muted = Boolean(options.muted ?? false);
  const muteStorageKey = options.muteStorageKey;
  const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
  const now = options.now ?? (() => performance.now());
  let ctx = null;
  let masterGain = null;
  let bgmGain = null;
  let sfxGain = null;
  let disposed = false;
  let muteExplicitlySet = false;
  const rawBytes = /* @__PURE__ */ new Map();
  const decoded = /* @__PURE__ */ new Map();
  const pendingLoads = /* @__PURE__ */ new Map();
  const registeredKeys = /* @__PURE__ */ new Set();
  const pendingDecodes = /* @__PURE__ */ new Map();
  const lastSfxAt = /* @__PURE__ */ new Map();
  let currentBgm = null;
  let pendingBgm = null;
  let loadingBgmKey = null;
  let bgmGeneration = 0;
  if (muteStorageKey) {
    void readSavedMute(muteStorageKey).then((saved) => {
      if (!disposed && !muteExplicitlySet && saved !== null) {
        muted = saved;
        syncGains();
      }
    });
  }
  function syncGains() {
    if (masterGain) masterGain.gain.value = muted ? 0 : 1;
    if (bgmGain) bgmGain.gain.value = bgmVolume;
    if (sfxGain) sfxGain.gain.value = sfxVolume;
  }
  function ensureContext() {
    if (disposed) return null;
    if (ctx) return ctx;
    const ctor = options.createContext ?? (() => {
      const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioCtx) throw new Error("AudioContext unavailable");
      return new AudioCtx();
    });
    try {
      ctx = ctor();
      masterGain = ctx.createGain();
      bgmGain = ctx.createGain();
      sfxGain = ctx.createGain();
      bgmGain.connect(masterGain);
      sfxGain.connect(masterGain);
      masterGain.connect(ctx.destination);
      syncGains();
      return ctx;
    } catch {
      ctx = null;
      return null;
    }
  }
  async function fetchBytes(url) {
    try {
      const res = await fetch(String(url));
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }
  async function resolveBuffer(keyOrUrl) {
    if (disposed) return null;
    const cached = decoded.get(keyOrUrl);
    if (cached) return cached;
    const inflight = pendingDecodes.get(keyOrUrl);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const pendingLoad = pendingLoads.get(keyOrUrl);
        if (pendingLoad) {
          await pendingLoad;
          if (disposed) return null;
          const afterLoad = decoded.get(keyOrUrl);
          if (afterLoad) return afterLoad;
        }
        const audioCtx = ensureContext();
        if (!audioCtx) return null;
        let bytes = rawBytes.get(keyOrUrl);
        if (!bytes) {
          if (registeredKeys.has(keyOrUrl)) return null;
          const fetched = await fetchBytes(keyOrUrl);
          if (!fetched || disposed) return null;
          bytes = fetched;
        }
        const buf = await audioCtx.decodeAudioData(bytes.slice(0));
        if (disposed) return null;
        rawBytes.delete(keyOrUrl);
        decoded.set(keyOrUrl, buf);
        return buf;
      } catch {
        rawBytes.delete(keyOrUrl);
        return null;
      } finally {
        pendingDecodes.delete(keyOrUrl);
      }
    })();
    pendingDecodes.set(keyOrUrl, task);
    return task;
  }
  function stopBgm(fadeMs = 0) {
    bgmGeneration++;
    pendingBgm = null;
    loadingBgmKey = null;
    if (!currentBgm) return;
    const active = currentBgm;
    currentBgm = null;
    try {
      if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
        const t2 = ctx.currentTime;
        active.gain.gain.cancelScheduledValues?.(t2);
        active.gain.gain.setValueAtTime?.(active.gain.gain.value, t2);
        active.gain.gain.linearRampToValueAtTime(0, t2 + fadeMs / 1e3);
        active.source.stop(t2 + fadeMs / 1e3);
      } else {
        active.source.stop();
      }
    } catch {
    }
  }
  function startBgmNow(key, opts, gen) {
    loadingBgmKey = key;
    void resolveBuffer(key).then((buffer) => {
      if (gen === bgmGeneration && loadingBgmKey === key) {
        loadingBgmKey = null;
      }
      if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
        return;
      }
      if (ctx.state === "suspended") {
        pendingBgm = { key, opts };
        return;
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const targetVol = clamp01(opts.volume ?? 1);
      source.buffer = buffer;
      source.loop = opts.loop ?? true;
      source.connect(gain);
      gain.connect(bgmGain);
      const fadeMs = Math.max(0, opts.fadeMs ?? 0);
      if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
        const t2 = ctx.currentTime;
        gain.gain.setValueAtTime?.(0, t2);
        gain.gain.linearRampToValueAtTime(targetVol, t2 + fadeMs / 1e3);
      } else {
        gain.gain.value = targetVol;
      }
      source.onended = () => {
        if (currentBgm?.source === source) {
          currentBgm = null;
        }
      };
      source.start();
      currentBgm = { key, source, gain };
    });
  }
  function playBgm(keyOrUrl, opts = {}) {
    if (disposed) return;
    if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
    stopBgm(opts.fadeMs ?? 0);
    const gen = ++bgmGeneration;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === "suspended") {
      pendingBgm = { key: keyOrUrl, opts };
      return;
    }
    startBgmNow(keyOrUrl, opts, gen);
  }
  async function unlock() {
    if (disposed) return;
    const audioCtx = ensureContext();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        return;
      }
    }
    if (audioCtx.state === "running") {
      abort.abort();
      if (pendingBgm && !disposed) {
        const { key, opts } = pendingBgm;
        pendingBgm = null;
        startBgmNow(key, opts, bgmGeneration);
      }
    }
  }
  const abort = new AbortController();
  const win = globalThis.window;
  if (win?.addEventListener) {
    const onGesture = () => {
      void unlock();
    };
    win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
    win.addEventListener("keydown", onGesture, { signal: abort.signal });
  }
  return {
    get context() {
      return ctx;
    },
    get bgmGain() {
      return bgmGain;
    },
    get sfxGain() {
      return sfxGain;
    },
    unlock,
    async load(tracks) {
      if (disposed) return { loaded: [], failed: Object.keys(tracks) };
      const loaded = [];
      const failed = [];
      await Promise.all(
        Object.entries(tracks).map(([key, url]) => {
          registeredKeys.add(key);
          const task = (async () => {
            const bytes = await fetchBytes(url);
            if (!bytes || disposed) {
              failed.push(key);
              return;
            }
            if (ctx) {
              try {
                const buf = await ctx.decodeAudioData(bytes.slice(0));
                if (disposed) {
                  failed.push(key);
                  return;
                }
                decoded.set(key, buf);
                loaded.push(key);
                return;
              } catch {
                failed.push(key);
                return;
              }
            }
            rawBytes.set(key, bytes);
            loaded.push(key);
          })();
          const tracked = task.finally(() => {
            if (pendingLoads.get(key) === tracked) {
              pendingLoads.delete(key);
            }
          });
          pendingLoads.set(key, tracked);
          return tracked;
        })
      );
      return { loaded, failed };
    },
    playBgm,
    stopBgm,
    playSfx(keyOrUrl, opts = {}) {
      if (disposed || muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
      const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
      const t2 = now();
      const prev = lastSfxAt.get(keyOrUrl);
      if (minGap > 0 && prev !== void 0 && t2 - prev < minGap) return;
      lastSfxAt.set(keyOrUrl, t2);
      void resolveBuffer(keyOrUrl).then((buffer) => {
        if (disposed || muted || !buffer || !ctx || !sfxGain) return;
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        source.buffer = buffer;
        const baseRate = opts.rate ?? 1;
        const jitter = opts.jitter ?? 0;
        if (source.playbackRate) {
          source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
        }
        gain.gain.value = clamp01(opts.volume ?? 1);
        source.connect(gain);
        gain.connect(sfxGain);
        source.start();
      });
    },
    setMuted(next) {
      muteExplicitlySet = true;
      muted = Boolean(next);
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
    },
    toggleMute() {
      muteExplicitlySet = true;
      muted = !muted;
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      return muted;
    },
    isMuted: () => muted,
    setBgmVolume(volume) {
      bgmVolume = clamp01(volume);
      syncGains();
    },
    setSfxVolume(volume) {
      sfxVolume = clamp01(volume);
      syncGains();
    },
    dispose() {
      disposed = true;
      stopBgm();
      abort.abort();
      const toClose = ctx;
      ctx = null;
      masterGain = null;
      bgmGain = null;
      sfxGain = null;
      void toClose?.close?.().catch(() => {
      });
    }
  };
}

// src/audio/AudioController.ts
var AudioController = class {
  audio;
  loaded = false;
  bgmStarted = false;
  musicVolume = 0.35;
  sfxVolume = 0.8;
  constructor() {
    this.audio = createAudio({
      bgmVolume: this.musicVolume,
      sfxVolume: this.sfxVolume,
      muteStorageKey: "nexus_futsal_muted",
      defaultSfxMinGapMs: 45
    });
  }
  async preload() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      await this.audio.load({
        bgm: "assets/audio/bgm_arena.mp3",
        pass: "assets/audio/pass.wav",
        shoot: "assets/audio/shoot.wav",
        bounce: "assets/audio/bounce.wav",
        post_hit: "assets/audio/post_hit.wav",
        tackle: "assets/audio/tackle.wav",
        whistle_start: "assets/audio/whistle_start.wav",
        whistle_end: "assets/audio/whistle_end.wav",
        goal_cheer: "assets/audio/goal_cheer.wav",
        ui_click: "assets/audio/ui_click.wav"
      });
    } catch {
    }
  }
  unlockAndStartBgm() {
    this.audio.unlock();
    if (!this.bgmStarted) {
      this.bgmStarted = true;
      this.audio.playBgm("bgm", { loop: true, volume: this.musicVolume, fadeMs: 600 });
    }
  }
  playSfx(key, volumeScale = 1, jitter = 0.06) {
    this.audio.playSfx(key, {
      volume: Math.min(1, this.sfxVolume * volumeScale),
      jitter
    });
  }
  setMusicVolume(v) {
    this.musicVolume = Math.max(0, Math.min(1, v));
    this.audio.setBgmVolume(this.musicVolume);
  }
  setSfxVolume(v) {
    this.sfxVolume = Math.max(0, Math.min(1, v));
    this.audio.setSfxVolume(this.sfxVolume);
  }
  setMuted(muted) {
    this.audio.setMuted(muted);
  }
  isMuted() {
    return this.audio.isMuted();
  }
  toggleMute() {
    return this.audio.toggleMute();
  }
  dispose() {
    this.audio.dispose();
  }
};

// src/core/MatchEngine.ts
import * as THREE from "three";

// src/core/constants.ts
var COURT_LENGTH = 100;
var COURT_WIDTH = 64;
var HALF_LENGTH = COURT_LENGTH / 2;
var HALF_WIDTH = COURT_WIDTH / 2;
var GOAL_WIDTH = 7.32;
var HALF_GOAL_WIDTH = GOAL_WIDTH / 2;
var GOAL_HEIGHT = 2.44;
var GOAL_DEPTH = 2.4;
var GOAL_POST_RADIUS = 0.08;
var BALL_RADIUS = 0.22;
var GRAVITY = 22;
var FLOOR_RESTITUTION = 0.56;
var WALL_RESTITUTION = 0.74;
var POST_RESTITUTION = 0.82;
var COURT_FRICTION = 0.991;
var AIR_DRAG = 0.996;
var PLAYER_RADIUS = 0.42;
var PLAYER_WALK_SPEED = 12.2;
var PLAYER_SPRINT_SPEED = 16.8;
var PLAYER_GK_SPEED = 9.5;
var PLAYER_ACCEL = 38;
var DRIBBLE_SPEED_FACTOR = 0.94;
var STAMINA_DRAIN_PER_SEC = 22;
var STAMINA_REGEN_PER_SEC = 16;
var FIXED_DT = 1 / 60;
var REPLAY_FPS = 60;
var REPLAY_SECONDS = 3.2;
var REPLAY_MAX_FRAMES = Math.floor(REPLAY_FPS * REPLAY_SECONDS);
var DEFAULT_MATCH_DURATION = 180;
var ROLE_ANCHORS = {gk:{x:-47,z:0},def_l:{x:-37,z:-14},def_c1:{x:-39,z:-5},def_c2:{x:-39,z:5},def_r:{x:-37,z:14},mid_l:{x:-23,z:-18},mid_c:{x:-25,z:0},mid_r:{x:-23,z:18},wing_l:{x:-8,z:-25},wing_r:{x:-8,z:25},fwd:{x:-5,z:0}};
var KICKOFF_POSITIONS = {gk:{x:-47,z:0},def_l:{x:-37,z:-14},def_c1:{x:-40,z:-5},def_c2:{x:-40,z:5},def_r:{x:-37,z:14},mid_l:{x:-23,z:-18},mid_c:{x:-25,z:0},mid_r:{x:-23,z:18},wing_l:{x:-8,z:-25},wing_r:{x:-8,z:25},fwd:{x:-5,z:0}};

// src/physics/FutsalPhysics.ts
function stepPlayerMovement(p, moveX, moveZ, wantSprint, hasBall, dt) {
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
  let maxSpeed = p.role === "gk" ? PLAYER_GK_SPEED : sprinting ? PLAYER_SPRINT_SPEED : PLAYER_WALK_SPEED;
  if (hasBall) maxSpeed *= DRIBBLE_SPEED_FACTOR;
  if (p.stunTimer > 0) maxSpeed *= 0.35;
  const targetVx = inputMag > 0.05 ? moveX * maxSpeed : 0;
  const targetVz = inputMag > 0.05 ? moveZ * maxSpeed : 0;
  const accel = Math.min(1, PLAYER_ACCEL * dt);
  p.vel.x += (targetVx - p.vel.x) * accel;
  p.vel.z += (targetVz - p.vel.z) * accel;
  p.pos.x += p.vel.x * dt;
  p.pos.z += p.vel.z * dt;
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
function resolvePlayerSeparation(players) {
  const minDist = PLAYER_RADIUS * 2.05;
  for (let i = 0; i < players.length; i++) {
    for (let j = i + 1; j < players.length; j++) {
      const a = players[i];
      const b = players[j];
      const dx = b.pos.x - a.pos.x;
      const dz = b.pos.z - a.pos.z;
      const d = Math.hypot(dx, dz);
      if (d > 1e-4 && d < minDist) {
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
function kickBall(player, ball, dirX, dirZ, power, loftY, isShot, cb) {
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
function attemptTackle(tackler, players, ball, cb) {
  if (tackler.tackleTimer > 0 || tackler.stunTimer > 0) return false;
  tackler.tackleTimer = 0.55;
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
function findBestPassTarget(passer, players, aimX, aimZ) {
  const hasAim = Math.hypot(aimX, aimZ) > 0.2;
  const dirX = hasAim ? aimX : Math.sin(passer.facing);
  const dirZ = hasAim ? aimZ : Math.cos(passer.facing);
  const dLen = Math.hypot(dirX, dirZ) || 1;
  const nx = dirX / dLen;
  const nz = dirZ / dLen;
  let best = null;
  let bestScore = -Infinity;
  for (const mate of players) {
    if (mate.side !== passer.side || mate.id === passer.id) continue;
    const dx = mate.pos.x - passer.pos.x;
    const dz = mate.pos.z - passer.pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 1.2 || dist > 58) continue;
    const dot = dx / dist * nx + dz / dist * nz;
    if (dot < -0.15) continue;
    const score = dot * 3 - dist * 0.026 + (mate.role === "gk" ? -0.6 : 0.2);
    if (score > bestScore) {
      bestScore = score;
      best = mate;
    }
  }
  return best;
}
function stepBallPhysics(ball, players, dt, allowGoal, cb) {
  if (ball.pickupCooldown > 0) {
    ball.pickupCooldown = Math.max(0, ball.pickupCooldown - dt);
  }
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
  ball.vel.y -= GRAVITY * dt;
  ball.pos.x += ball.vel.x * dt;
  ball.pos.y += ball.vel.y * dt;
  ball.pos.z += ball.vel.z * dt;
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
  for (const sign of [-1, 1]) {
    const gx = sign * HALF_LENGTH;
    for (const pz of [-HALF_GOAL_WIDTH, HALF_GOAL_WIDTH]) {
      if (ball.pos.y <= GOAL_HEIGHT + BALL_RADIUS) {
        const dx = ball.pos.x - gx;
        const dz = ball.pos.z - pz;
        const dist = Math.hypot(dx, dz);
        const minD = BALL_RADIUS + GOAL_POST_RADIUS;
        if (dist < minD && dist > 1e-4) {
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
    if (Math.abs(ball.pos.z) <= HALF_GOAL_WIDTH + BALL_RADIUS) {
      const dx = ball.pos.x - gx;
      const dy = ball.pos.y - GOAL_HEIGHT;
      const dist = Math.hypot(dx, dy);
      const minD = BALL_RADIUS + GOAL_POST_RADIUS;
      if (dist < minD && dist > 1e-4) {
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
  const inGoalMouth = Math.abs(ball.pos.z) < HALF_GOAL_WIDTH - BALL_RADIUS * 0.45 && ball.pos.y < GOAL_HEIGHT - BALL_RADIUS * 0.25;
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
        cb.onGoal?.("home");
        return;
      } else if (ball.pos.x < -(HALF_LENGTH + BALL_RADIUS * 0.6)) {
        cb.onGoal?.("away");
        return;
      }
    }
  }
  if (ball.pickupCooldown <= 0) {
    for (const p of players) {
      if (p.stunTimer > 0) continue;
      const dx = ball.pos.x - p.pos.x;
      const dz = ball.pos.z - p.pos.z;
      const dist = Math.hypot(dx, dz);
      const reach = p.role === "gk" ? 1.05 : PLAYER_RADIUS + BALL_RADIUS + 0.26;
      const maxH = p.role === "gk" ? 1.85 : 1.05;
      if (dist < reach && ball.pos.y <= maxH) {
        const ballSpeed = Math.hypot(ball.vel.x, ball.vel.z);
        if (p.role === "gk" && ballSpeed > 11.5) {
          const clearDirX = p.side === "home" ? 1 : -1;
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

// src/ai/FutsalAI.ts
var DIFF_PARAMS = {
  easy: { speedScale: 0.78, reaction: 0.65, shotAccuracy: 0.55, tackleProb: 0.03 },
  normal: { speedScale: 0.92, reaction: 0.85, shotAccuracy: 0.78, tackleProb: 0.065 },
  hard: { speedScale: 1.03, reaction: 1, shotAccuracy: 0.92, tackleProb: 0.11 }
};
function computeAIControl(p, players, ball, difficulty, cb) {
  const params = DIFF_PARAMS[difficulty];
  const attackDir = p.side === "home" ? 1 : -1;
  const enemyGoalX = attackDir * HALF_LENGTH;
  const ownGoalX = -attackDir * HALF_LENGTH;
  if (p.role === "gk") {
    const hasBall = ball.ownerId === p.id;
    if (hasBall) {
      const target = findBestPassTarget(p, players, attackDir, 0);
      if (target) {
        const dx3 = target.pos.x - p.pos.x;
        const dz3 = target.pos.z - p.pos.z;
        const dist3 = Math.hypot(dx3, dz3);
        kickBall(p, ball, dx3, dz3, Math.min(32, 16 + dist3 * 0.4), 1.4, false, cb);
      } else {
        kickBall(p, ball, attackDir, (Math.random() - 0.5) * 0.5, 25, 2.8, false, cb);
      }
      return { moveX: 0, moveZ: 0, sprint: false };
    }
    const targetX2 = ownGoalX + attackDir * 1.35;
    const clampedZ = Math.max(-HALF_GOAL_WIDTH + 0.35, Math.min(HALF_GOAL_WIDTH - 0.35, ball.pos.z * 0.68));
    const dx2 = targetX2 - p.pos.x;
    const dz2 = clampedZ - p.pos.z;
    const dist2 = Math.hypot(dx2, dz2);
    const ballHeadingToGoal = attackDir === 1 ? ball.vel.x < -14 : ball.vel.x > 14;
    const nearOwnGoal = Math.abs(ball.pos.x - ownGoalX) < 12;
    if (ballHeadingToGoal && nearOwnGoal && p.diveTimer <= 0 && Math.abs(ball.pos.z - p.pos.z) > 0.6) {
      p.diveDir = ball.pos.z > p.pos.z ? 1 : -1;
      p.diveTimer = 0.5;
    }
    if (dist2 < 0.18) {
      p.facing = Math.atan2(ball.pos.x - p.pos.x, ball.pos.z - p.pos.z);
      return { moveX: 0, moveZ: 0, sprint: false };
    }
    return {
      moveX: dx2 / dist2 * params.speedScale,
      moveZ: dz2 / dist2 * params.speedScale,
      sprint: dist2 > 2.2
    };
  }
  if (ball.ownerId === p.id) {
    const distToGoal = Math.hypot(enemyGoalX - p.pos.x, -p.pos.z);
    if (distToGoal < 28 && Math.abs(p.pos.z) < 15) {
      const aimZ = (Math.random() - 0.5) * (HALF_GOAL_WIDTH * 1.5) * (1.2 - params.shotAccuracy * 0.4);
      const dx2 = enemyGoalX - p.pos.x;
      const dz2 = aimZ - p.pos.z;
      const power = 27 + Math.random() * 8;
      kickBall(p, ball, dx2, dz2, power, 2.2 + Math.random() * 1.8, true, cb);
      return { moveX: 0, moveZ: 0, sprint: false };
    }
    let nearestOppDist = Infinity;
    for (const other of players) {
      if (other.side === p.side) continue;
      const d = Math.hypot(other.pos.x - p.pos.x, other.pos.z - p.pos.z);
      if (d < nearestOppDist) nearestOppDist = d;
    }
    if (nearestOppDist < 4.2 && Math.random() < 0.08 * params.reaction) {
      const mate = findBestPassTarget(p, players, attackDir, 0);
      if (mate) {
        const dx2 = mate.pos.x - p.pos.x;
        const dz2 = mate.pos.z - p.pos.z;
        const dist2 = Math.hypot(dx2, dz2);
        kickBall(p, ball, dx2, dz2, Math.min(32, 16 + dist2 * 0.4), 0.7, false, cb);
        return { moveX: 0, moveZ: 0, sprint: false };
      }
    }
    const goalDx = enemyGoalX - p.pos.x;
    const goalDz = (p.pos.z > 0 ? -1.5 : 1.5) - p.pos.z;
    const gLen = Math.hypot(goalDx, goalDz) || 1;
    return {
      moveX: goalDx / gLen * params.speedScale,
      moveZ: goalDz / gLen * params.speedScale,
      sprint: distToGoal > 16 && p.stamina > 35
    };
  }
  const ballOwner = ball.ownerId ? players.find((x) => x.id === ball.ownerId) : null;
  const teamHasBall = ballOwner?.side === p.side;
  let isClosestChaser = true;
  const myBallDist = Math.hypot(ball.pos.x - p.pos.x, ball.pos.z - p.pos.z);
  for (const mate of players) {
    if (mate.side !== p.side || mate.id === p.id || mate.role === "gk") continue;
    if (mate.isControlled) {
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
  if (!teamHasBall && isClosestChaser) {
    const dx2 = ball.pos.x - p.pos.x;
    const dz2 = ball.pos.z - p.pos.z;
    const d = Math.hypot(dx2, dz2) || 1;
    if (ballOwner && ballOwner.side !== p.side && d < 1.55 && Math.random() < params.tackleProb) {
      attemptTackle(p, players, ball, cb);
    }
    return {
      moveX: dx2 / d * params.speedScale,
      moveZ: dz2 / d * params.speedScale,
      sprint: d > 3 && p.stamina > 25
    };
  }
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
    p.facing = Math.atan2(ball.pos.x - p.pos.x, ball.pos.z - p.pos.z);
    return { moveX: 0, moveZ: 0, sprint: false };
  }
  return {
    moveX: dx / dist * params.speedScale * 0.88,
    moveZ: dz / dist * params.speedScale * 0.88,
    sprint: dist > 12 && p.stamina > 45
  };
}

// src/core/teams.ts
var TEAMS = [
  {
    id: "nexus_strikers",
    name: "NEXUS STRIKERS",
    nameFa: "\u0646\u06A9\u0633\u0648\u0633 \u0627\u0633\u062A\u0631\u0627\u06CC\u06A9\u0631\u0632",
    shortName: "NXS",
    primaryColor: "#E11D48",
    secondaryColor: "#11131A",
    gkColor: "#F59E0B",
    rating: 88,
    rosterNames: ["K. VANCE", "R. SILVA", "M. AZARI", "D. CHEN", "A. KOVACS"]
  },
  {
    id: "obsidian_fc",
    name: "OBSIDIAN FC",
    nameFa: "\u0627\u0628\u0633\u06CC\u062F\u06CC\u0646 \u0627\u0641\u200C\u0633\u06CC",
    shortName: "OBS",
    primaryColor: "#E2E8F0",
    secondaryColor: "#1E2433",
    gkColor: "#38BDF8",
    rating: 85,
    rosterNames: ["L. MOREAU", "S. PARK", "T. RICHTER", "N. FARHADI", "J. COSTA"]
  },
  {
    id: "crimson_pulse",
    name: "CRIMSON PULSE",
    nameFa: "\u06A9\u0631\u06CC\u0645\u0633\u0648\u0646 \u067E\u0627\u0644\u0633",
    shortName: "CRP",
    primaryColor: "#DC2626",
    secondaryColor: "#F8FAFC",
    gkColor: "#A855F7",
    rating: 87,
    rosterNames: ["E. ROSSI", "H. MORADI", "V. NOVAK", "C. DIAZ", "O. LIND"]
  },
  {
    id: "cyber_united",
    name: "CYBER UNITED",
    nameFa: "\u0633\u0627\u06CC\u0628\u0631 \u06CC\u0648\u0646\u0627\u06CC\u062A\u062F",
    shortName: "CYB",
    primaryColor: "#06B6D4",
    secondaryColor: "#0F172A",
    gkColor: "#F43F5E",
    rating: 86,
    rosterNames: ["Y. SATO", "B. HADDAD", "F. ALVES", "P. WEBER", "K. OSEI"]
  },
  {
    id: "neon_vipers",
    name: "NEON VIPERS",
    nameFa: "\u0646\u0626\u0648\u0646 \u0648\u0627\u06CC\u067E\u0631\u0632",
    shortName: "NVP",
    primaryColor: "#10B981",
    secondaryColor: "#0B1714",
    gkColor: "#FB923C",
    rating: 84,
    rosterNames: ["G. SANTOS", "A. RAHIMI", "I. PETROV", "M. COLE", "R. DUARTE"]
  },
  {
    id: "ironclad",
    name: "IRONCLAD",
    nameFa: "\u0622\u06CC\u0631\u0648\u0646\u200C\u06A9\u0644\u062F",
    shortName: "IRN",
    primaryColor: "#F59E0B",
    secondaryColor: "#1C1917",
    gkColor: "#6366F1",
    rating: 83,
    rosterNames: ["W. VOGEL", "S. KARIMI", "D. MENDEZ", "L. KERR", "T. NAKAMURA"]
  }
];
var COLOR_SWATCHES = [
  "#E11D48",
  "#DC2626",
  "#F97316",
  "#F59E0B",
  "#10B981",
  "#06B6D4",
  "#3B82F6",
  "#8B5CF6",
  "#EC4899",
  "#F8FAFC",
  "#94A3B8",
  "#11131A"
];
function getTeamById(id) {
  return TEAMS.find((t2) => t2.id === id) ?? TEAMS[0];
}

// src/core/MatchEngine.ts
var ROLES = ["gk", "def_l", "def_c1", "def_c2", "def_r", "mid_l", "mid_c", "mid_r", "wing_l", "wing_r", "fwd"];
var NUMBERS = [1, 3, 4, 5, 2, 6, 8, 10, 11, 7, 9];
var DEFAULT_USER_SETTINGS = {
  language: "en",
  graphics: "medium",
  musicVolume: 0.35,
  sfxVolume: 0.8,
  muted: false
};
var MatchEngine = class {
  constructor(renderer, input, audio, callbacks) {
    this.renderer = renderer;
    this.input = input;
    this.audio = audio;
    this.callbacks = callbacks;
    this.physicsCallbacks = {
      onBounce: (spd) => {
        if (spd > 2.2) this.audio.playSfx("bounce", Math.min(0.85, spd / 16));
      },
      onPostHit: (spd) => {
        this.audio.playSfx("post_hit", Math.min(1, 0.5 + spd / 20));
      },
      onPass: (side) => {
        this.audio.playSfx("pass", 0.85);
        if (side === "home") this.stats.homePasses++;
        else this.stats.awayPasses++;
      },
      onShoot: (side) => {
        this.audio.playSfx("shoot", 0.95);
        if (side === "home") this.stats.homeShots++;
        else this.stats.awayShots++;
      },
      onTackle: (side) => {
        this.audio.playSfx("tackle", 0.8);
        if (side === "home") this.stats.homeTackles++;
        else this.stats.awayTackles++;
      },
      onGoal: (side) => this.handleGoalScored(side)
    };
    this.input.onFirstGesture = () => {
      this.audio.unlockAndStartBgm();
    };
    this.exposeAPIs();
  }
  renderer;
  input;
  audio;
  callbacks;
  screen = "title";
  previousScreen = "title";
  phase = "idle";
  userSettings = { ...DEFAULT_USER_SETTINGS };
  matchSettings = {
    mode: "quick",
    durationSeconds: DEFAULT_MATCH_DURATION,
    difficulty: "normal",
    homeTeamId: TEAMS[0].id,
    awayTeamId: TEAMS[1].id,
    customHomePrimary: null,
    customHomeSecondary: null
  };
  players = [];
  localPlayerId = null;
  networkPlayerInputs = /* @__PURE__ */ new Map();
  networkPlayerPrevious = /* @__PURE__ */ new Map();
  ball = {
    pos: { x: 0, y: BALL_RADIUS, z: 0 },
    vel: { x: 0, y: 0, z: 0 },
    spin: { x: 0, y: 0, z: 0 },
    ownerId: null,
    lastTouchSide: null,
    lastTouchPlayerName: "",
    pickupCooldown: 0
  };
  stats = this.createEmptyStats();
  timeRemaining = DEFAULT_MATCH_DURATION;
  phaseTimer = 0;
  lastScoringSide = "home";
  lastScorerName = "";
  tournament = null;
  trainingTargetZ = 0;
  replayBuffer = [];
  replayPlayIndex = 0;
  replayAccumulator = 0;
  timer = new THREE.Timer();
  accumulator = 0;
  rafId = 0;
  elapsed = 0;
  hudSyncCounter = 0;
  ready = false;
  physicsCallbacks;
  createEmptyStats() {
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
      trainingTargetsHit: 0
    };
  }
  async init() {
    const saved = await loadState("nexus_futsal_settings", {});
    this.userSettings = {
      ...DEFAULT_USER_SETTINGS,
      ...saved,
      musicVolume: Number.isFinite(saved.musicVolume) ? saved.musicVolume : DEFAULT_USER_SETTINGS.musicVolume,
      sfxVolume: Number.isFinite(saved.sfxVolume) ? saved.sfxVolume : DEFAULT_USER_SETTINGS.sfxVolume
    };
    const gate = document.getElementById("loading-gate");
    const setStage = (label) => {
      if (!gate) return;
      const status = gate.querySelector(".loader-status") || document.createElement("p");
      status.className = "loader-status";
      status.style.cssText = "color:#cbd5e1;text-align:center;margin:14px auto;font:500 13px system-ui;max-width:85vw";
      status.textContent = label;
      if (!status.parentNode) gate.appendChild(status);
    };
    setStage("Loading 3D stadium assets...");
    const audioTask = this.audio.preload().catch((err) => console.warn("Audio preload skipped:", err));
    await Promise.race([
      this.renderer.loadAssets(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("3D assets timed out after 25 seconds. The model files could not be loaded. Check network access to this site.")), 25000))
    ]);
    setStage("Preparing teams...");
    await Promise.race([
      audioTask,
      new Promise((resolve) => setTimeout(resolve, 2200))
    ]);
    this.applyUserSettings(false);
    this.spawnMatchRoster("quick");
    setStage("Compiling graphics...");
    await Promise.race([
      this.renderer.warmup(),
      new Promise((resolve) => setTimeout(resolve, 9000))
    ]);
    this.ready = true;
    this.updateWindowGameState();
    this.startLoop();
  }
  applyUserSettings(persist = true) {
    this.renderer.setGraphicsQuality(this.userSettings.graphics);
    this.audio.setMusicVolume(this.userSettings.musicVolume);
    this.audio.setSfxVolume(this.userSettings.sfxVolume);
    this.audio.setMuted(this.userSettings.muted);
    document.documentElement.dir = this.userSettings.language === "fa" ? "rtl" : "ltr";
    document.documentElement.lang = this.userSettings.language;
    this.callbacks.onSettingsChanged();
    if (persist) {
      saveState("nexus_futsal_settings", this.userSettings).catch(() => {
      });
    }
  }
  setLanguage(lang) {
    this.userSettings.language = lang;
    this.applyUserSettings(true);
  }
  setGraphicsQuality(q) {
    this.userSettings.graphics = q;
    this.applyUserSettings(true);
  }
  setScreen(next) {
    if (next === "settings" && this.screen !== "settings") {
      this.previousScreen = this.screen;
    }
    this.screen = next;
    this.updateWindowGameState();
    this.callbacks.onScreenChange(next);
  }
  spawnMatchRoster(mode) {
    const homeTeam = getTeamById(this.matchSettings.homeTeamId);
    const awayTeam = getTeamById(this.matchSettings.awayTeamId);
    this.players = [];
    const homeRoles = mode === "training" ? ["gk", "def_c1", "mid_l", "mid_r", "fwd"] : ROLES;
    homeRoles.forEach((role, idx) => {
      const kp = KICKOFF_POSITIONS[role];
      this.players.push({
        id: `home_${role}`,
        side: "home",
        role,
        number: NUMBERS[ROLES.indexOf(role)],
        name: homeTeam.rosterNames[ROLES.indexOf(role)] ?? `${homeTeam.shortName} ${NUMBERS[ROLES.indexOf(role)]}`,
        pos: { x: kp.x, y: 0, z: kp.z },
        vel: { x: 0, y: 0, z: 0 },
        facing: Math.PI / 2,
        stamina: 100,
        isControlled: role === "fwd",
        kickTimer: 0,
        tackleTimer: 0,
        stunTimer: 0,
        diveDir: 0,
        diveTimer: 0,
        animPhase: idx * 1.1,
        speedNorm: 0,
        shootCharge: 0
      });
    });
    const awayRoles = mode === "training" ? ["gk"] : ROLES;
    awayRoles.forEach((role, idx) => {
      const kp = KICKOFF_POSITIONS[role];
      this.players.push({
        id: `away_${role}`,
        side: "away",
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
        shootCharge: 0
      });
    });
    this.renderer.syncPlayersRoster(
      this.players,
      homeTeam,
      awayTeam,
      this.matchSettings.customHomePrimary,
      this.matchSettings.customHomeSecondary
    );
    this.resetKickoffPositions("home");
  }
  resetKickoffPositions(kickoffSide) {
    this.ball.pos = { x: 0, y: BALL_RADIUS, z: 0 };
    this.ball.vel = { x: 0, y: 0, z: 0 };
    this.ball.ownerId = null;
    this.ball.pickupCooldown = 0.25;
    for (const p of this.players) {
      const kp = KICKOFF_POSITIONS[p.role];
      const sign = p.side === "home" ? 1 : -1;
      const offset = p.role === "fwd" && p.side !== kickoffSide ? -3.2 * sign : 0;
      p.pos.x = kp.x * sign + offset;
      p.pos.z = kp.z;
      p.pos.y = 0;
      p.vel.x = 0;
      p.vel.z = 0;
      p.facing = p.side === "home" ? Math.PI / 2 : -Math.PI / 2;
      p.stunTimer = 0;
      p.diveTimer = 0;
      p.diveDir = 0;
      p.shootCharge = 0;
      p.isControlled = p.side === "home" && p.role === "fwd";
    }
    if (this.matchSettings.mode === "training") {
      this.trainingTargetZ = (Math.random() - 0.5) * 2.4;
      this.renderer.setTrainingTarget(true, this.trainingTargetZ, 1.15);
    } else {
      this.renderer.setTrainingTarget(false);
    }
  }
  startMatch(mode, overrides) {
    if (overrides) {
      this.matchSettings = { ...this.matchSettings, ...overrides };
    }
    this.matchSettings.mode = mode;
    if (this.matchSettings.homeTeamId === this.matchSettings.awayTeamId) {
      const alt = TEAMS.find((t2) => t2.id !== this.matchSettings.homeTeamId) ?? TEAMS[1];
      this.matchSettings.awayTeamId = alt.id;
    }
    this.stats = this.createEmptyStats();
    this.timeRemaining = mode === "training" ? 999 : this.matchSettings.durationSeconds;
    this.replayBuffer = [];
    this.spawnMatchRoster(mode);
    this.phase = mode === "training" ? "live" : "kickoff";
    this.phaseTimer = mode === "training" ? 0 : 1.2;
    this.setScreen("playing");
    this.callbacks.onPhaseChange(this.phase);
    this.audio.unlockAndStartBgm();
    this.audio.playSfx("whistle_start", 0.85);
  }
  startNewTournament(playerTeamId) {
    const others = TEAMS.filter((t2) => t2.id !== playerTeamId).sort(() => Math.random() - 0.5);
    const semi1 = {
      homeTeamId: playerTeamId,
      awayTeamId: others[0].id,
      homeScore: null,
      awayScore: null,
      winnerId: null
    };
    const semi2 = {
      homeTeamId: others[1].id,
      awayTeamId: others[2].id,
      homeScore: null,
      awayScore: null,
      winnerId: null
    };
    this.tournament = {
      playerTeamId,
      round: 0,
      semis: [semi1, semi2],
      final: null,
      championId: null
    };
    this.matchSettings.homeTeamId = playerTeamId;
    this.setScreen("tournament");
  }
  playNextTournamentMatch() {
    if (!this.tournament) {
      this.startNewTournament(this.matchSettings.homeTeamId);
      return;
    }
    if (this.tournament.round === 0) {
      const m = this.tournament.semis[0];
      this.startMatch("tournament", {
        homeTeamId: m.homeTeamId,
        awayTeamId: m.awayTeamId,
        difficulty: "normal"
      });
    } else if (this.tournament.round === 1 && this.tournament.final) {
      const m = this.tournament.final;
      this.startMatch("tournament", {
        homeTeamId: m.homeTeamId,
        awayTeamId: m.awayTeamId,
        difficulty: "hard"
      });
    }
  }
  recordTournamentResult() {
    if (!this.tournament) return;
    let h = this.stats.homeGoals;
    let a = this.stats.awayGoals;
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
          winnerId: null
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
  pause() {
    if (this.screen === "playing") {
      this.setScreen("paused");
    }
  }
  resume() {
    if (this.screen === "paused") {
      this.setScreen("playing");
    }
  }
  restartMatch() {
    this.startMatch(this.matchSettings.mode);
  }
  skipReplay() {
    if (this.phase === "replay" || this.phase === "goal_celebration") {
      this.finishGoalSequence();
    }
  }
  handleGoalScored(scoringSide) {
    if (this.phase !== "live") return;
    this.lastScoringSide = scoringSide;
    this.lastScorerName = this.ball.lastTouchPlayerName || (scoringSide === "home" ? getTeamById(this.matchSettings.homeTeamId).shortName : getTeamById(this.matchSettings.awayTeamId).shortName);
    if (this.matchSettings.mode === "training") {
      this.stats.trainingTargetsHit++;
      this.stats.homeGoals++;
      this.audio.playSfx("goal_cheer", 0.85);
      this.renderer.triggerGoalEffect();
      this.callbacks.onGoalScored(scoringSide, this.lastScorerName);
      this.phase = "goal_celebration";
      this.phaseTimer = 1.4;
      this.callbacks.onPhaseChange(this.phase);
      return;
    }
    if (scoringSide === "home") this.stats.homeGoals++;
    else this.stats.awayGoals++;
    this.audio.playSfx("goal_cheer", 1);
    this.renderer.triggerGoalEffect();
    this.callbacks.onGoalScored(scoringSide, this.lastScorerName);
    this.phase = "goal_celebration";
    this.phaseTimer = 1.6;
    this.callbacks.onPhaseChange(this.phase);
  }
  finishGoalSequence() {
    const kickoffSide = this.lastScoringSide === "home" ? "away" : "home";
    this.resetKickoffPositions(kickoffSide);
    this.replayBuffer = [];
    this.phase = this.matchSettings.mode === "training" ? "live" : "kickoff";
    this.phaseTimer = this.matchSettings.mode === "training" ? 0 : 1;
    this.callbacks.onPhaseChange(this.phase);
    if (this.matchSettings.mode !== "training") {
      this.audio.playSfx("whistle_start", 0.75);
    }
  }
  switchControlledPlayer(preferBallProximity = true) {
    const homeOutfield = this.players.filter((p) => p.side === "home" && p.role !== "gk");
    if (homeOutfield.length === 0) return;
    const current = homeOutfield.find((p) => p.isControlled);
    let next = null;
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
  recordReplayFrame() {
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
        diveTimer: p.diveTimer
      }))
    });
    if (this.replayBuffer.length > REPLAY_MAX_FRAMES) {
      this.replayBuffer.shift();
    }
  }
  setLocalPlayerId(playerId) {
    this.localPlayerId = playerId;
    if (playerId) for (const p of this.players) p.isControlled = p.id === playerId;
  }
  setNetworkPlayerInput(playerId, payload) {
    const allowed = new Set(["home_def", "home_mid_l", "home_mid_r", "home_fwd", "away_def", "away_mid_l", "away_mid_r", "away_fwd"]);
    if (!allowed.has(playerId)) return;
    const prev = this.networkPlayerPrevious.get(playerId) ?? { shoot: false, pass: false };
    const shoot = Boolean(payload.shoot);
    const pass = Boolean(payload.pass);
    const moveX = Number.isFinite(payload.moveX) ? Math.max(-1, Math.min(1, payload.moveX)) : 0;
    const moveZ = Number.isFinite(payload.moveZ) ? Math.max(-1, Math.min(1, payload.moveZ)) : 0;
    const networkPlayer = this.players.find((p) => p.id === playerId);
    if (networkPlayer) networkPlayer.isNetworkControlled = true;
    this.networkPlayerInputs.set(playerId, {
      moveX, moveZ, shoot,
      shootJustPressed: shoot && !prev.shoot,
      shootJustReleased: !shoot && prev.shoot,
      pass, passJustPressed: pass && !prev.pass,
      sprint: Boolean(payload.sprint),
      switchPlayerJustPressed: false,
      pauseJustPressed: false
    });
    this.networkPlayerPrevious.set(playerId, { shoot, pass });
  }
  clearNetworkPlayerInput(playerId) {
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
  stepSimulation(dt, inputState) {
    if (this.screen !== "playing") return;
    if (inputState.pauseJustPressed) {
      this.pause();
      return;
    }
    if (this.phase === "kickoff") {
      this.phaseTimer -= dt;
      if (this.phaseTimer <= 0) {
        this.phase = "live";
        this.callbacks.onPhaseChange("live");
      }
      return;
    }
    if (this.phase === "goal_celebration") {
      this.phaseTimer -= dt;
      stepBallPhysics(this.ball, this.players, dt, false, this.physicsCallbacks);
      if (this.phaseTimer <= 0) {
        if (this.matchSettings.mode === "training" || this.replayBuffer.length < 30) {
          this.finishGoalSequence();
        } else {
          this.phase = "replay";
          this.replayPlayIndex = 0;
          this.replayAccumulator = 0;
          this.callbacks.onPhaseChange("replay");
        }
      }
      return;
    }
    if (this.phase === "replay") {
      if (inputState.shootJustPressed || inputState.passJustPressed) {
        this.finishGoalSequence();
        return;
      }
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
    if (this.phase !== "live") return;
    if (this.matchSettings.mode !== "training") {
      this.timeRemaining = Math.max(0, this.timeRemaining - dt);
      if (this.timeRemaining <= 0) {
        this.phase = "fulltime";
        this.audio.playSfx("whistle_end", 0.9);
        if (this.matchSettings.mode === "tournament") {
          this.recordTournamentResult();
        }
        this.callbacks.onPhaseChange("fulltime");
        this.setScreen("results");
        return;
      }
    }
    if (this.ball.ownerId) {
      const owner = this.players.find((p) => p.id === this.ball.ownerId);
      if (!this.localPlayerId && owner && owner.side === "home" && owner.role !== "gk" && !owner.isControlled && !this.networkPlayerInputs.has(owner.id)) {
        for (const p of this.players) p.isControlled = p.id === owner.id;
      }
      if (owner?.side === "home") this.stats.homePossessionTime += dt;
      else if (owner?.side === "away") this.stats.awayPossessionTime += dt;
    }
    if (inputState.switchPlayerJustPressed && !this.localPlayerId) {
      this.switchControlledPlayer(true);
    }
    const controlled = this.players.find((p) => p.id === this.localPlayerId) ?? this.players.find((p) => p.isControlled) ?? this.players[0];
    for (const p of this.players) {
      const hasBall = this.ball.ownerId === p.id;
      const playerInput = p.id === controlled.id ? inputState : this.networkPlayerInputs.get(p.id);
      if (playerInput) {
        stepPlayerMovement(p, playerInput.moveX, playerInput.moveZ, playerInput.sprint, hasBall, dt);
        if (hasBall) {
          if (playerInput.shoot) {
            p.shootCharge = Math.min(1, p.shootCharge + dt * 1.65);
          } else if (playerInput.shootJustReleased || p.shootCharge > 0 && !playerInput.shoot) {
            const charge = Math.max(0.25, p.shootCharge);
            const hasAim = Math.hypot(playerInput.moveX, playerInput.moveZ) > 0.15;
            const aimX = hasAim ? playerInput.moveX : Math.sin(p.facing);
            const aimZ = hasAim ? playerInput.moveZ : Math.cos(p.facing);
            const toGoalX = HALF_LENGTH - p.pos.x;
            const toGoalZ = (this.matchSettings.mode === "training" ? this.trainingTargetZ : 0) - p.pos.z;
            const gLen = Math.hypot(toGoalX, toGoalZ) || 1;
            const dirX = aimX > 0.15 ? aimX * 0.72 + toGoalX / gLen * 0.28 : aimX;
            const dirZ = aimX > 0.15 ? aimZ * 0.72 + toGoalZ / gLen * 0.28 : aimZ;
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
              if (target.role !== "gk") {
                for (const pl of this.players) pl.isControlled = pl.id === target.id;
              }
            } else {
              const ax = Math.hypot(playerInput.moveX, playerInput.moveZ) > 0.15 ? playerInput.moveX : Math.sin(p.facing);
              const az = Math.hypot(playerInput.moveX, playerInput.moveZ) > 0.15 ? playerInput.moveZ : Math.cos(p.facing);
              kickBall(p, this.ball, ax, az, 23, 0.9), false, this.physicsCallbacks);
            }
          }
        } else {
          p.shootCharge = 0;
          if (playerInput.passJustPressed || playerInput.shootJustPressed) {
            attemptTackle(p, this.players, this.ball, this.physicsCallbacks);
          }
        }
      } else {
        const aiDiff = p.side === "home" ? "normal" : this.matchSettings.difficulty;
        const dec = computeAIControl(p, this.players, this.ball, aiDiff, this.physicsCallbacks);
        stepPlayerMovement(p, dec.moveX, dec.moveZ, dec.sprint, hasBall, dt);
      }
    }
    resolvePlayerSeparation(this.players);
    stepBallPhysics(this.ball, this.players, dt, true, this.physicsCallbacks);
    this.recordReplayFrame();
  }
  startLoop() {
    const tick = (nowMs) => {
      this.rafId = requestAnimationFrame(tick);
      this.timer.update(nowMs);
      const rawDt = Math.min(0.05, this.timer.getDelta());
      this.elapsed += rawDt;
      const inputState = this.input.poll();
      if (this.screen === "playing") {
        this.accumulator += rawDt;
        while (this.accumulator >= FIXED_DT) {
          this.stepSimulation(FIXED_DT, inputState);
          inputState.shootJustPressed = false;
          inputState.shootJustReleased = false;
          inputState.passJustPressed = false;
          inputState.switchPlayerJustPressed = false;
          inputState.pauseJustPressed = false;
          this.accumulator -= FIXED_DT;
        }
      }
      const replayFrame = this.phase === "replay" ? this.replayBuffer[Math.min(this.replayPlayIndex, this.replayBuffer.length - 1)] ?? null : null;
      this.renderer.renderFrame(
        rawDt,
        this.elapsed,
        this.phase,
        this.screen !== "playing" && this.screen !== "paused",
        this.players,
        this.ball,
        replayFrame,
        this.lastScoringSide
      );
      this.hudSyncCounter++;
      if (this.hudSyncCounter % 3 === 0) {
        this.updateWindowGameState();
        if (this.screen === "playing") {
          this.callbacks.onHudTick();
        }
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }
  updateWindowGameState() {
    const controlled = this.players.find((p) => p.isControlled) ?? this.players[0];
    const mappedScreen = this.screen === "playing" || this.screen === "paused" ? "playing" : this.screen === "results" ? "gameover" : "title";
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
        player: controlled ? {
          x: Math.round(controlled.pos.x * 100) / 100,
          y: Math.round(controlled.pos.y * 100) / 100,
          z: Math.round(controlled.pos.z * 100) / 100,
          stamina: Math.round(controlled.stamina)
        } : { x: 0, y: 0, z: 0, stamina: 100 },
        ball: {
          x: Math.round(this.ball.pos.x * 100) / 100,
          y: Math.round(this.ball.pos.y * 100) / 100,
          z: Math.round(this.ball.pos.z * 100) / 100
        }
      };
    }
  }
  exposeAPIs() {
    window.game = {
      state: {
        screen: "title",
        uiScreen: "title",
        phase: "idle",
        mode: "quick",
        score: 0,
        awayScore: 0,
        lives: 1,
        timeRemaining: DEFAULT_MATCH_DURATION,
        player: { x: 0, y: 0, z: 0, stamina: 100 },
        ball: { x: 0, y: BALL_RADIUS, z: 0 }
      },
      sim: (seconds) => {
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
      startQuickMatch: () => this.startMatch("quick")
    };
    window.NexusFutsalAPI = {
      version: "1.0.0",
      setInput: (payload) => this.input.setExternalInput(payload),
      clearInput: () => this.input.clearExternalInput(),
      setLocalPlayerId: (playerId) => this.setLocalPlayerId(playerId),
      setNetworkPlayerInput: (playerId, payload) => this.setNetworkPlayerInput(playerId, payload),
      clearNetworkPlayerInput: (playerId) => this.clearNetworkPlayerInput(playerId),
      startQuickMatch: (opts) => this.startMatch("quick", opts),
      startTraining: () => this.startMatch("training"),
      pause: () => this.pause(),
      resume: () => this.resume(),
      setLanguage: (lang) => this.setLanguage(lang),
      setGraphicsQuality: (q) => this.setGraphicsQuality(q),
      getState: () => ({
        screen: this.screen,
        phase: this.phase,
        mode: this.matchSettings.mode,
        homeScore: this.stats.homeGoals,
        awayScore: this.stats.awayGoals,
        timeRemaining: Math.ceil(this.timeRemaining),
        language: this.userSettings.language,
        graphics: this.userSettings.graphics
      })
    };
    window.parent?.postMessage({ type: "NEXUS_FUTSAL_READY", version: "1.0.0" }, "*");
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "NEXUS_NETWORK_PLAYER_INPUT" && typeof data.playerId === "string") this.setNetworkPlayerInput(data.playerId, data.state || {});
      else if (data.type === "NEXUS_CLEAR_NETWORK_INPUT") this.clearNetworkPlayerInput(data.playerId);
    });
  }
  isReady() {
    return this.ready;
  }
  dispose() {
    cancelAnimationFrame(this.rafId);
    this.input.dispose();
    this.audio.dispose();
    this.renderer.dispose();
  }
};

// src/input/InputManager.ts
var InputManager = class {
  keys = /* @__PURE__ */ new Set();
  prevShoot = false;
  prevPass = false;
  prevSwitch = false;
  prevPause = false;
  // Virtual touch state (mobile landscape controls)
  touchMoveX = 0;
  touchMoveZ = 0;
  touchShoot = false;
  touchPass = false;
  touchSprint = false;
  touchSwitch = false;
  // External NEXUS PLAY API / postMessage controller state
  extMoveX = 0;
  extMoveZ = 0;
  extShoot = false;
  extPass = false;
  extSprint = false;
  extSwitch = false;
  extPause = false;
  displayOnly = new URLSearchParams(window.location.search).get("nexusDisplayOnly") === "1";
  boundKeyDown;
  boundKeyUp;
  boundBlur;
  boundMessage;
  onFirstGesture;
  gestureFired = false;
  constructor() {
    this.boundKeyDown = (e) => {
      if (this.displayOnly) return;
      this.fireGesture();
      if (e.code === "Space" || e.code === "ArrowUp" || e.code === "ArrowDown" || e.code === "ArrowLeft" || e.code === "ArrowRight") {
        e.preventDefault();
      }
      this.keys.add(e.code);
    };
    this.boundKeyUp = (e) => {
      this.keys.delete(e.code);
    };
    this.boundBlur = () => {
      this.keys.clear();
      this.touchMoveX = 0;
      this.touchMoveZ = 0;
      this.touchShoot = false;
      this.touchPass = false;
      this.touchSprint = false;
      this.touchSwitch = false;
    };
    this.boundMessage = (e) => {
      const data = e.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "NEXUS_SET_DISPLAY_ONLY") {
        this.displayOnly = data.value !== false;
        this.keys.clear();
        document.getElementById("touch-controls")?.classList.add("hidden");
        this.touchMoveX = this.touchMoveZ = 0;
        this.touchShoot = this.touchPass = this.touchSprint = this.touchSwitch = false;
      } else if (data.type === "NEXUS_INPUT") {
        this.setExternalInput(data);
      } else if (data.type === "NEXUS_CLEAR_INPUT") {
        this.clearExternalInput();
      }
    };
    window.addEventListener("keydown", this.boundKeyDown, { passive: false });
    window.addEventListener("keyup", this.boundKeyUp);
    window.addEventListener("blur", this.boundBlur);
    window.addEventListener("message", this.boundMessage);
    window.addEventListener("pointerdown", () => this.fireGesture(), { passive: true });
  }
  fireGesture() {
    if (!this.gestureFired) {
      this.gestureFired = true;
      this.onFirstGesture?.();
    }
  }
  setExternalInput(payload) {
    if (typeof payload.moveX === "number" && Number.isFinite(payload.moveX)) {
      this.extMoveX = Math.max(-1, Math.min(1, payload.moveX));
    }
    if (typeof payload.moveZ === "number" && Number.isFinite(payload.moveZ)) {
      this.extMoveZ = Math.max(-1, Math.min(1, payload.moveZ));
    }
    if (typeof payload.shoot === "boolean") this.extShoot = payload.shoot;
    if (typeof payload.pass === "boolean") this.extPass = payload.pass;
    if (typeof payload.sprint === "boolean") this.extSprint = payload.sprint;
    if (typeof payload.switchPlayer === "boolean") this.extSwitch = payload.switchPlayer;
    if (typeof payload.pause === "boolean") this.extPause = payload.pause;
  }
  clearExternalInput() {
    this.extMoveX = 0;
    this.extMoveZ = 0;
    this.extShoot = false;
    this.extPass = false;
    this.extSprint = false;
    this.extSwitch = false;
    this.extPause = false;
  }
  setTouchAxis(x, z) {
    if (this.displayOnly) return;
    this.fireGesture();
    this.touchMoveX = Math.max(-1, Math.min(1, x));
    this.touchMoveZ = Math.max(-1, Math.min(1, z));
  }
  setTouchButton(btn, active) {
    if (this.displayOnly) return;
    this.fireGesture();
    if (btn === "shoot") this.touchShoot = active;
    else if (btn === "pass") this.touchPass = active;
    else if (btn === "sprint") this.touchSprint = active;
    else if (btn === "switch") this.touchSwitch = active;
  }
  poll() {
    let moveX = 0;
    let moveZ = 0;
    if (!this.displayOnly && (this.keys.has("KeyD") || this.keys.has("ArrowRight"))) moveX += 1;
    if (!this.displayOnly && (this.keys.has("KeyA") || this.keys.has("ArrowLeft"))) moveX -= 1;
    if (!this.displayOnly && (this.keys.has("KeyS") || this.keys.has("ArrowDown"))) moveZ += 1;
    if (!this.displayOnly && (this.keys.has("KeyW") || this.keys.has("ArrowUp"))) moveZ -= 1;
    let shoot = (!this.displayOnly && (this.keys.has("Space") || this.touchShoot)) || this.extShoot;
    let pass = (!this.displayOnly && (this.keys.has("KeyX") || this.touchPass)) || this.extPass;
    let sprint = (!this.displayOnly && (this.keys.has("ShiftLeft") || this.keys.has("ShiftRight") || this.touchSprint)) || this.extSprint;
    let sw = (!this.displayOnly && (this.keys.has("KeyC") || this.touchSwitch)) || this.extSwitch;
    let pause = (!this.displayOnly && (this.keys.has("Escape") || this.keys.has("KeyP"))) || this.extPause;
    const pads = !this.displayOnly && navigator.getGamepads ? navigator.getGamepads() : [];
    for (const gp of pads) {
      if (!gp) continue;
      const ax0 = gp.axes[0] ?? 0;
      const ax1 = gp.axes[1] ?? 0;
      if (Math.abs(ax0) > 0.18) moveX += ax0;
      if (Math.abs(ax1) > 0.18) moveZ += ax1;
      if (gp.buttons[15]?.pressed) moveX += 1;
      if (gp.buttons[14]?.pressed) moveX -= 1;
      if (gp.buttons[13]?.pressed) moveZ += 1;
      if (gp.buttons[12]?.pressed) moveZ -= 1;
      if (gp.buttons[0]?.pressed) pass = true;
      if (gp.buttons[1]?.pressed || gp.buttons[2]?.pressed) shoot = true;
      if (gp.buttons[5]?.pressed || gp.buttons[7]?.pressed) sprint = true;
      if (gp.buttons[3]?.pressed || gp.buttons[4]?.pressed) sw = true;
      if (gp.buttons[9]?.pressed) pause = true;
      break;
    }
    if (!this.displayOnly && (Math.abs(this.touchMoveX) > 0.05 || Math.abs(this.touchMoveZ) > 0.05)) {
      moveX += this.touchMoveX;
      moveZ += this.touchMoveZ;
    }
    if (Math.abs(this.extMoveX) > 0.01 || Math.abs(this.extMoveZ) > 0.01) {
      moveX += this.extMoveX;
      moveZ += this.extMoveZ;
    }
    const mag = Math.hypot(moveX, moveZ);
    if (mag > 1) {
      moveX /= mag;
      moveZ /= mag;
    }
    const state = {
      moveX,
      moveZ,
      shoot,
      shootJustPressed: shoot && !this.prevShoot,
      shootJustReleased: !shoot && this.prevShoot,
      pass,
      passJustPressed: pass && !this.prevPass,
      sprint,
      switchPlayerJustPressed: sw && !this.prevSwitch,
      pauseJustPressed: pause && !this.prevPause
    };
    this.prevShoot = shoot;
    this.prevPass = pass;
    this.prevSwitch = sw;
    this.prevPause = pause;
    if (window.parent !== window) window.parent.postMessage({ type: "NEXUS_FUTSAL_LOCAL_INPUT", state }, "*");
    return state;
  }
  dispose() {
    window.removeEventListener("keydown", this.boundKeyDown);
    window.removeEventListener("keyup", this.boundKeyUp);
    window.removeEventListener("blur", this.boundBlur);
    window.removeEventListener("message", this.boundMessage);
  }
};

// src/rendering/ArenaRenderer.ts
import * as THREE3 from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

// src/rendering/shaderWarmup.ts
import * as THREE2 from "three";
async function warmupShaders(renderer, scene, camera) {
  const saved = [];
  scene.traverse((obj) => {
    if (obj instanceof THREE2.Light || obj instanceof THREE2.Camera) return;
    if (!obj.visible || obj.frustumCulled) {
      saved.push({ obj, visible: obj.visible, frustumCulled: obj.frustumCulled });
      obj.visible = true;
      obj.frustumCulled = false;
    }
  });
  try {
    if (typeof renderer.compileAsync === "function") {
      await renderer.compileAsync(scene, camera);
    } else {
      renderer.compile(scene, camera);
    }
    renderer.render(scene, camera);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    for (const s of saved) {
      s.obj.visible = s.visible;
      s.obj.frustumCulled = s.frustumCulled;
    }
  }
}

// src/rendering/ArenaRenderer.ts
var SKIN_TONES = [14197892, 13011815, 9262392, 15253150, 11038540];
var HAIR_TONES = [1315352, 2825750, 4863008, 1710114, 3876892];
var ArenaRenderer = class {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE3.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: "high-performance"
    });
    this.renderer.outputColorSpace = THREE3.SRGBColorSpace;
    this.renderer.toneMapping = THREE3.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE3.PCFShadowMap;
    this.scene = new THREE3.Scene();
    this.scene.background = new THREE3.Color("#090b12");
    this.scene.fog = new THREE3.Fog("#090b12", 105, 220);
    this.camera = new THREE3.PerspectiveCamera(46, 16 / 9, 0.2, 260);
    this.camera.position.copy(this.camPos);
    this.contactShadowMat = this.createContactShadowMaterial();
    this.setupLights();
    this.buildArenaShell();
    this.buildSelectionIndicators();
    this.buildTrainingTarget();
    this.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.contextLost = true;
    });
    this.canvas.addEventListener("webglcontextrestored", () => {
      this.contextLost = false;
    });
    this.boundResize = () => this.resize();
    window.addEventListener("resize", this.boundResize);
    this.resize();
  }
  canvas;
  renderer;
  scene;
  camera;
  keyLight;
  rimLight;
  hemiLight;
  playerTemplate = null;
  playerRigs = /* @__PURE__ */ new Map();
  ballGroup = new THREE3.Group();
  ballSpinPivot = new THREE3.Group();
  ballShadow;
  selectionRing;
  selectionArrow;
  contactShadowMat;
  crowdMesh = null;
  crowdCount = 0;
  crowdBaseTransforms = [];
  dummy = new THREE3.Object3D();
  netMeshes = [];
  netRipple = 0;
  trainingTargetMesh;
  camPos = new THREE3.Vector3(0, 50, 70);
  targetCamPos = new THREE3.Vector3();
  targetLook = new THREE3.Vector3();
  camLook = new THREE3.Vector3(0, 0.5, 0);
  orbitAngle = 0;
  quality = "medium";
  contextLost = false;
  goalCheerTimer = 0;
  boundResize;
  createContactShadowMaterial() {
    return new THREE3.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      uniforms: { uOpacity: { value: 0.48 } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uOpacity;
        varying vec2 vUv;
        void main() {
          float d = length(vUv - 0.5) * 2.0;
          float alpha = (1.0 - smoothstep(0.12, 1.0, d)) * uOpacity;
          gl_FragColor = vec4(0.02, 0.02, 0.05, alpha);
        }
      `
    });
  }
  setupLights() {
    this.hemiLight = new THREE3.HemisphereLight(14412031, 1975352, 1.35);
    this.scene.add(this.hemiLight);
    this.keyLight = new THREE3.DirectionalLight(16775410, 2.35);
    this.keyLight.position.set(10, 26, 14);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(1024, 1024);
    this.keyLight.shadow.camera.near = 4;
    this.keyLight.shadow.camera.far = 150;
    this.keyLight.shadow.camera.left = -62;
    this.keyLight.shadow.camera.right = 62;
    this.keyLight.shadow.camera.top = 42;
    this.keyLight.shadow.camera.bottom = -42;
    this.keyLight.shadow.bias = -5e-4;
    this.scene.add(this.keyLight);
    this.rimLight = new THREE3.DirectionalLight(14753096, 0.55);
    this.rimLight.position.set(-16, 14, -18);
    this.rimLight.castShadow = false;
    this.scene.add(this.rimLight);
  }
  createCourtOverlayTexture() {
    const cw = 1600;
    const ch = 1024;
    const c = document.createElement("canvas");
    c.width = cw;
    c.height = ch;
    const ctx = c.getContext("2d");
    ctx.clearRect(0, 0, cw, ch);
    for (let i = 0; i < 10; i++) {
      ctx.fillStyle = i % 2 === 0 ? "rgba(255,255,255,0.028)" : "rgba(0,0,0,0.03)";
      ctx.fillRect(i * cw / 10, 0, cw / 10, ch);
    }
    const padX = cw * 0.03;
    const padY = ch * 0.045;
    const innerW = cw - padX * 2;
    const innerH = ch - padY * 2;
    const boxDepth = innerW * 0.165;
    const boxHeight = innerH * 0.62;
    const goalDepth = innerW * 0.055;
    const goalHeight = innerH * 0.30;
    const centerRadius = innerH * 0.143;
    ctx.strokeStyle = "rgba(241, 245, 249, 0.94)";
    ctx.lineWidth = 6;
    ctx.strokeRect(padX, padY, innerW, innerH);
    ctx.beginPath();
    ctx.moveTo(cw / 2, padY);
    ctx.lineTo(cw / 2, ch - padY);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cw / 2, ch / 2, centerRadius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "#E11D48";
    ctx.beginPath();
    ctx.arc(cw / 2, ch / 2, 10, 0, Math.PI * 2);
    ctx.fill();
    for (const sign of [1, -1]) {
      const boxX = sign === 1 ? padX : cw - padX - boxDepth;
      const goalX = sign === 1 ? padX : cw - padX - goalDepth;
      ctx.fillStyle = "rgba(225, 29, 72, 0.055)";
      ctx.fillRect(boxX, ch / 2 - boxHeight / 2, boxDepth, boxHeight);
      ctx.strokeStyle = "rgba(241, 245, 249, 0.94)";
      ctx.strokeRect(boxX, ch / 2 - boxHeight / 2, boxDepth, boxHeight);
      ctx.strokeRect(goalX, ch / 2 - goalHeight / 2, goalDepth, goalHeight);
      const spotX = sign === 1 ? padX + innerW * 0.105 : cw - padX - innerW * 0.105;
      ctx.fillStyle = "#F8FAFC";
      ctx.beginPath();
      ctx.arc(spotX, ch / 2, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(sign === 1 ? padX : cw - padX, ch / 2, centerRadius, -Math.PI / 2, Math.PI / 2);
      ctx.stroke();
    }
    ctx.save();
    ctx.fillStyle = "rgba(255, 255, 255, 0.13)";
    ctx.font = '700 44px "Chakra Petch", sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("NEXUS FOOTBALL", cw / 2, ch / 2 - 4);
    ctx.restore();
    const tex = new THREE3.CanvasTexture(c);
    tex.colorSpace = THREE3.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }
  createAdBoardTexture() {
    const c = document.createElement("canvas");
    c.width = 1024;
    c.height = 128;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#0d1018";
    ctx.fillRect(0, 0, 1024, 128);
    ctx.fillStyle = "#E11D48";
    ctx.fillRect(0, 0, 1024, 6);
    ctx.fillRect(0, 122, 1024, 6);
    const panels = ["NEXUS PLAY", "NEXUS FOOTBALL", "11v11 FOOTBALL", "CYBER LEAGUE"];
    ctx.font = '700 26px "Chakra Petch", sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    panels.forEach((label, idx) => {
      const x = idx * 256 + 128;
      if (idx % 2 === 1) {
        ctx.fillStyle = "rgba(225, 29, 72, 0.20)";
        ctx.fillRect(idx * 256 + 8, 12, 240, 104);
      }
      ctx.fillStyle = "rgba(255, 255, 255, 0.14)";
      ctx.fillRect(idx * 256, 14, 2, 100);
      ctx.fillStyle = idx % 2 === 0 ? "#F8FAFC" : "#FDA4AF";
      ctx.fillText(label, x, 66);
    });
    const tex = new THREE3.CanvasTexture(c);
    tex.colorSpace = THREE3.SRGBColorSpace;
    tex.wrapS = THREE3.RepeatWrapping;
    tex.repeat.set(3, 1);
    return tex;
  }
  createNetTexture() {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext("2d");
    ctx.clearRect(0, 0, 128, 128);
    ctx.strokeStyle = "rgba(226, 232, 240, 0.72)";
    ctx.lineWidth = 4;
    for (let i = -128; i <= 256; i += 24) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + 128, 128);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(i + 128, 0);
      ctx.lineTo(i, 128);
      ctx.stroke();
    }
    const tex = new THREE3.CanvasTexture(c);
    tex.colorSpace = THREE3.SRGBColorSpace;
    tex.wrapS = THREE3.RepeatWrapping;
    tex.wrapT = THREE3.RepeatWrapping;
    tex.repeat.set(5, 3);
    return tex;
  }
  buildArenaShell() {
    const texLoader = new THREE3.TextureLoader();
    const surfaceTex = texLoader.load("assets/textures/court_surface.png");
    surfaceTex.colorSpace = THREE3.SRGBColorSpace;
    surfaceTex.wrapS = THREE3.RepeatWrapping;
    surfaceTex.wrapT = THREE3.RepeatWrapping;
    surfaceTex.repeat.set(12, 8);
    surfaceTex.anisotropy = 8;
    const outerFloor = new THREE3.Mesh(
      new THREE3.PlaneGeometry(COURT_LENGTH + 18, COURT_WIDTH + 16),
      new THREE3.MeshStandardMaterial({
        color: "#111520",
        roughness: 0.72,
        metalness: 0.12
      })
    );
    outerFloor.rotation.x = -Math.PI / 2;
    outerFloor.position.y = -0.02;
    outerFloor.receiveShadow = true;
    this.scene.add(outerFloor);
    const courtBase = new THREE3.Mesh(
      new THREE3.PlaneGeometry(COURT_LENGTH + 1.4, COURT_WIDTH + 1.4),
      new THREE3.MeshStandardMaterial({
        map: surfaceTex,
        color: "#d4dce8",
        roughness: 0.42,
        metalness: 0.08
      })
    );
    courtBase.rotation.x = -Math.PI / 2;
    courtBase.receiveShadow = true;
    this.scene.add(courtBase);
    const markings = new THREE3.Mesh(
      new THREE3.PlaneGeometry(COURT_LENGTH + 1.2, COURT_WIDTH + 1.2),
      new THREE3.MeshStandardMaterial({
        map: this.createCourtOverlayTexture(),
        transparent: true,
        roughness: 0.35,
        metalness: 0.05,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1
      })
    );
    markings.rotation.x = -Math.PI / 2;
    markings.position.y = 8e-3;
    markings.receiveShadow = true;
    this.scene.add(markings);
    const adTex = this.createAdBoardTexture();
    const boardMat = new THREE3.MeshStandardMaterial({
      map: adTex,
      emissive: new THREE3.Color("#1c0b12"),
      emissiveIntensity: 0.45,
      roughness: 0.4,
      metalness: 0.25
    });
    const darkTrimMat = new THREE3.MeshStandardMaterial({
      color: "#12151f",
      roughness: 0.5,
      metalness: 0.4
    });
    const redLedMat = new THREE3.MeshStandardMaterial({
      color: "#E11D48",
      emissive: new THREE3.Color("#E11D48"),
      emissiveIntensity: 1.5,
      roughness: 0.2
    });
    const boardH = 1.05;
    const farBoard = new THREE3.Mesh(new THREE3.BoxGeometry(COURT_LENGTH + 0.6, boardH, 0.25), boardMat);
    farBoard.position.set(0, boardH / 2, -HALF_WIDTH - 0.15);
    this.scene.add(farBoard);
    const farRail = new THREE3.Mesh(new THREE3.BoxGeometry(COURT_LENGTH + 0.6, 0.07, 0.29), redLedMat);
    farRail.position.set(0, boardH + 0.03, -HALF_WIDTH - 0.15);
    this.scene.add(farRail);
    const nearBoard = new THREE3.Mesh(new THREE3.BoxGeometry(COURT_LENGTH + 0.6, 0.52, 0.22), darkTrimMat);
    nearBoard.position.set(0, 0.26, HALF_WIDTH + 0.15);
    this.scene.add(nearBoard);
    const nearRail = new THREE3.Mesh(new THREE3.BoxGeometry(COURT_LENGTH + 0.6, 0.06, 0.25), redLedMat);
    nearRail.position.set(0, 0.54, HALF_WIDTH + 0.15);
    this.scene.add(nearRail);
    const sideEndLen = HALF_WIDTH - HALF_GOAL_WIDTH;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const seg = new THREE3.Mesh(new THREE3.BoxGeometry(0.25, boardH, sideEndLen), boardMat);
        seg.position.set(sx * (HALF_LENGTH + 0.15), boardH / 2, sz * (HALF_GOAL_WIDTH + sideEndLen / 2));
        this.scene.add(seg);
        const rail = new THREE3.Mesh(new THREE3.BoxGeometry(0.29, 0.07, sideEndLen), redLedMat);
        rail.position.set(sx * (HALF_LENGTH + 0.15), boardH + 0.03, sz * (HALF_GOAL_WIDTH + sideEndLen / 2));
        this.scene.add(rail);
      }
    }
    const netMat = new THREE3.MeshStandardMaterial({
      map: this.createNetTexture(),
      transparent: true,
      opacity: 0.72,
      side: THREE3.DoubleSide,
      roughness: 0.8,
      depthWrite: false
    });
    for (const sx of [-1, 1]) {
      const gx = sx * HALF_LENGTH;
      const backNet = new THREE3.Mesh(new THREE3.PlaneGeometry(GOAL_WIDTH, GOAL_HEIGHT), netMat);
      backNet.position.set(gx + sx * GOAL_DEPTH, GOAL_HEIGHT / 2, 0);
      backNet.rotation.y = sx === 1 ? -Math.PI / 2 : Math.PI / 2;
      this.scene.add(backNet);
      this.netMeshes.push(backNet);
      const topNet = new THREE3.Mesh(new THREE3.PlaneGeometry(GOAL_DEPTH, GOAL_WIDTH), netMat);
      topNet.position.set(gx + sx * (GOAL_DEPTH / 2), GOAL_HEIGHT - 0.04, 0);
      topNet.rotation.x = Math.PI / 2;
      this.scene.add(topNet);
      for (const sz of [-1, 1]) {
        const sideNet = new THREE3.Mesh(new THREE3.PlaneGeometry(GOAL_DEPTH, GOAL_HEIGHT), netMat);
        sideNet.position.set(gx + sx * (GOAL_DEPTH / 2), GOAL_HEIGHT / 2, sz * HALF_GOAL_WIDTH);
        this.scene.add(sideNet);
      }
    }
    const standMat = new THREE3.MeshStandardMaterial({
      color: "#11141e",
      roughness: 0.85,
      metalness: 0.15
    });
    for (let tier = 0; tier < 4; tier++) {
      const y = 1.2 + tier * 1.15;
      const zOff = HALF_WIDTH + 2.4 + tier * 1.5;
      const farTier = new THREE3.Mesh(new THREE3.BoxGeometry(COURT_LENGTH + 14, 0.9, 1.45), standMat);
      farTier.position.set(0, y, -zOff);
      this.scene.add(farTier);
      const xOff = HALF_LENGTH + 3.2 + tier * 1.5;
      for (const sx of [-1, 1]) {
        const endTier = new THREE3.Mesh(new THREE3.BoxGeometry(1.45, 0.9, COURT_WIDTH + 6), standMat);
        endTier.position.set(sx * xOff, y, 0);
        this.scene.add(endTier);
      }
    }
    const trussMat = new THREE3.MeshStandardMaterial({ color: "#181c28", roughness: 0.5, metalness: 0.7 });
    const lightBarMat = new THREE3.MeshStandardMaterial({
      color: "#ffffff",
      emissive: new THREE3.Color("#eef6ff"),
      emissiveIntensity: 1.8
    });
    for (const lx of [-11, 0, 11]) {
      const beam = new THREE3.Mesh(new THREE3.BoxGeometry(0.45, 0.45, COURT_WIDTH + 10), trussMat);
      beam.position.set(lx, 18.5, 0);
      this.scene.add(beam);
      const led = new THREE3.Mesh(new THREE3.BoxGeometry(0.24, 0.1, COURT_WIDTH - 2), lightBarMat);
      led.position.set(lx, 18.22, 0);
      this.scene.add(led);
    }
    this.buildCrowd(280);
  }
  buildCrowd(count) {
    if (this.crowdMesh) {
      this.scene.remove(this.crowdMesh);
      this.crowdMesh.geometry.dispose();
      this.crowdMesh.material.dispose();
      this.crowdMesh = null;
    }
    this.crowdCount = count;
    this.crowdBaseTransforms = [];
    const geo = new THREE3.CapsuleGeometry(0.24, 0.42, 4, 6);
    const mat = new THREE3.MeshStandardMaterial({
      color: "#ffffff",
      roughness: 0.85,
      metalness: 0.05
    });
    const mesh = new THREE3.InstancedMesh(geo, mat, count);
    const palette = [
      new THREE3.Color("#1f2638"),
      new THREE3.Color("#2c3347"),
      new THREE3.Color("#e11d48"),
      new THREE3.Color("#9f1239"),
      new THREE3.Color("#334155"),
      new THREE3.Color("#475569")
    ];
    for (let i = 0; i < count; i++) {
      const section = i % 5;
      const tier = Math.floor(i * 7 % 4);
      let x = 0;
      let z = 0;
      let ry = 0;
      if (section < 3) {
        x = i * 1.73 % (COURT_LENGTH + 8) - (COURT_LENGTH + 8) / 2;
        z = -(HALF_WIDTH + 2.3 + tier * 1.5);
        ry = 0;
      } else if (section === 3) {
        x = -(HALF_LENGTH + 3.1 + tier * 1.5);
        z = i * 2.17 % (COURT_WIDTH + 2) - (COURT_WIDTH + 2) / 2;
        ry = Math.PI / 2;
      } else {
        x = HALF_LENGTH + 3.1 + tier * 1.5;
        z = i * 2.31 % (COURT_WIDTH + 2) - (COURT_WIDTH + 2) / 2;
        ry = -Math.PI / 2;
      }
      const y = 2 + tier * 1.15;
      this.crowdBaseTransforms.push({ x, y, z, ry, phase: i * 0.71 });
      this.dummy.position.set(x, y, z);
      this.dummy.rotation.set(0, ry, 0);
      this.dummy.scale.set(1, 0.9 + i % 3 * 0.08, 1);
      this.dummy.updateMatrix();
      mesh.setMatrixAt(i, this.dummy.matrix);
      mesh.setColorAt(i, palette[i % palette.length]);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    this.crowdMesh = mesh;
    this.scene.add(mesh);
  }
  buildSelectionIndicators() {
    const ringGeo = new THREE3.RingGeometry(0.56, 0.74, 32);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE3.MeshBasicMaterial({
      color: "#E11D48",
      transparent: true,
      opacity: 0.9,
      side: THREE3.DoubleSide,
      depthWrite: false
    });
    this.selectionRing = new THREE3.Mesh(ringGeo, ringMat);
    this.selectionRing.position.y = 0.03;
    this.scene.add(this.selectionRing);
    const arrowGeo = new THREE3.ConeGeometry(0.18, 0.34, 4);
    arrowGeo.rotateX(Math.PI);
    const arrowMat = new THREE3.MeshBasicMaterial({ color: "#FB7185" });
    this.selectionArrow = new THREE3.Mesh(arrowGeo, arrowMat);
    this.selectionArrow.position.y = 2.25;
    this.scene.add(this.selectionArrow);
  }
  buildTrainingTarget() {
    this.trainingTargetMesh = new THREE3.Group();
    const outer = new THREE3.Mesh(
      new THREE3.TorusGeometry(0.55, 0.06, 8, 24),
      new THREE3.MeshStandardMaterial({
        color: "#E11D48",
        emissive: new THREE3.Color("#E11D48"),
        emissiveIntensity: 1.6
      })
    );
    outer.rotation.y = Math.PI / 2;
    this.trainingTargetMesh.add(outer);
    this.trainingTargetMesh.visible = false;
    this.scene.add(this.trainingTargetMesh);
  }
  async loadAssets() {
    const loader = new GLTFLoader();
    const [playerGltf, ballGltf, goalGltf] = await Promise.all([
      loader.loadAsync("assets/models/player.glb"),
      loader.loadAsync("assets/models/futsal_ball.glb"),
      loader.loadAsync("assets/models/goal_frame.glb")
    ]);
    this.playerTemplate = playerGltf.scene;
    this.playerTemplate.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = false;
      }
    });
    const rightGoal = goalGltf.scene.clone(true);
    rightGoal.position.set(HALF_LENGTH, 0, 0);
    rightGoal.rotation.y = Math.PI / 2;
    rightGoal.traverse((c) => {
      if (c.isMesh) {
        c.castShadow = true;
        c.receiveShadow = true;
      }
    });
    this.scene.add(rightGoal);
    const leftGoal = goalGltf.scene.clone(true);
    leftGoal.position.set(-HALF_LENGTH, 0, 0);
    leftGoal.rotation.y = -Math.PI / 2;
    leftGoal.traverse((c) => {
      if (c.isMesh) {
        c.castShadow = true;
        c.receiveShadow = true;
      }
    });
    this.scene.add(leftGoal);
    const ballMesh = ballGltf.scene;
    ballMesh.position.y = -BALL_RADIUS;
    ballMesh.traverse((c) => {
      if (c.isMesh) {
        c.castShadow = true;
      }
    });
    this.ballSpinPivot.add(ballMesh);
    this.ballGroup.add(this.ballSpinPivot);
    this.scene.add(this.ballGroup);
    const bsGeo = new THREE3.PlaneGeometry(0.75, 0.75);
    bsGeo.rotateX(-Math.PI / 2);
    this.ballShadow = new THREE3.Mesh(bsGeo, this.contactShadowMat);
    this.ballShadow.position.y = 0.025;
    this.scene.add(this.ballShadow);
  }
  createNumberBadgeTexture(num) {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext("2d");
    ctx.clearRect(0, 0, 128, 128);
    ctx.font = '700 84px "Chakra Petch", sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 8;
    ctx.strokeStyle = "rgba(10, 10, 15, 0.85)";
    ctx.strokeText(String(num), 64, 68);
    ctx.fillStyle = "#F8FAFC";
    ctx.fillText(String(num), 64, 68);
    const tex = new THREE3.CanvasTexture(c);
    tex.colorSpace = THREE3.SRGBColorSpace;
    return tex;
  }
  createPlayerNameplateTexture(name) {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "rgba(5, 10, 20, 0.82)";
    ctx.beginPath();
    ctx.roundRect(12, 12, 488, 104, 24);
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.82)";
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.fillStyle = "#ffffff";
    ctx.font = '700 48px "Chakra Petch", Tahoma, sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const label = name.length > 18 ? name.slice(0, 17) + "…" : name;
    ctx.fillText(label, 256, 65, 450);
    const texture = new THREE3.CanvasTexture(canvas);
    texture.colorSpace = THREE3.SRGBColorSpace;
    return texture;
  }
  syncPlayersRoster(players, homeTeam, awayTeam, customHomePrimary, customHomeSecondary) {
    if (!this.playerTemplate) return;
    for (const [id, rig] of this.playerRigs) {
      if (!players.some((p) => p.id === id)) {
        this.scene.remove(rig.root);
        this.scene.remove(rig.shadow);
        this.scene.remove(rig.remoteRing);
        this.scene.remove(rig.nameplate);
        rig.remoteRing.geometry.dispose();
        rig.remoteRing.material.dispose();
        rig.nameplate.material.map?.dispose();
        rig.nameplate.material.dispose();
        this.playerRigs.delete(id);
      }
    }
    players.forEach((p, idx) => {
      const team = p.side === "home" ? homeTeam : awayTeam;
      const primaryHex = p.role === "gk" ? team.gkColor : p.side === "home" && customHomePrimary ? customHomePrimary : team.primaryColor;
      const secondaryHex = p.side === "home" && customHomeSecondary ? customHomeSecondary : team.secondaryColor;
      let rig = this.playerRigs.get(p.id);
      if (!rig) {
        const root = new THREE3.Group();
        const model = this.playerTemplate.clone(true);
        let primaryMat = null;
        let secondaryMat = null;
        const skinMat = new THREE3.MeshStandardMaterial({
          color: SKIN_TONES[idx % SKIN_TONES.length],
          roughness: 0.65
        });
        const hairMat = new THREE3.MeshStandardMaterial({
          color: HAIR_TONES[idx % HAIR_TONES.length],
          roughness: 0.72
        });
        model.traverse((obj) => {
          const mesh = obj;
          if (!mesh.isMesh) return;
          const orig = mesh.material;
          if (orig?.name === "JerseyPrimary") {
            if (!primaryMat) {
              primaryMat = orig.clone();
            }
            mesh.material = primaryMat;
          } else if (orig?.name === "JerseySecondary") {
            if (!secondaryMat) {
              secondaryMat = orig.clone();
            }
            mesh.material = secondaryMat;
          } else if (orig?.name === "Skin") {
            mesh.material = skinMat;
          } else if (orig?.name === "Hair") {
            mesh.material = hairMat;
          }
        });
        root.add(model);
        const torso = model.getObjectByName("TorsoPivot") ?? null;
        const badgeGeo = new THREE3.PlaneGeometry(0.28, 0.28);
        const badgeMat = new THREE3.MeshBasicMaterial({
          map: this.createNumberBadgeTexture(p.number),
          transparent: true,
          depthWrite: false
        });
        const numberBadge = new THREE3.Mesh(badgeGeo, badgeMat);
        numberBadge.position.set(0, 0.28, 0.165);
        if (torso) torso.add(numberBadge);
        const shGeo = new THREE3.PlaneGeometry(1.15, 1.15);
        shGeo.rotateX(-Math.PI / 2);
        const shadow = new THREE3.Mesh(shGeo, this.contactShadowMat);
        shadow.position.y = 0.022;
        this.scene.add(shadow);
        this.scene.add(root);
        const remoteRingGeo = new THREE3.RingGeometry(0.58, 0.74, 32);
        remoteRingGeo.rotateX(-Math.PI / 2);
        const remoteRing = new THREE3.Mesh(remoteRingGeo, new THREE3.MeshBasicMaterial({
          color: "#ffffff", transparent: true, opacity: 0.96, side: THREE3.DoubleSide, depthWrite: false
        }));
        remoteRing.position.y = 0.04;
        remoteRing.visible = false;
        this.scene.add(remoteRing);
        const nameplateTexture = this.createPlayerNameplateTexture(p.name);
        const nameplate = new THREE3.Sprite(new THREE3.SpriteMaterial({
          map: nameplateTexture, transparent: true, depthWrite: false, sizeAttenuation: true
        }));
        nameplate.scale.set(1.8, 0.45, 1);
        nameplate.visible = false;
        this.scene.add(nameplate);
        rig = {
          root,
          model,
          pelvis: model.getObjectByName("PelvisPivot") ?? null,
          torso,
          head: model.getObjectByName("HeadPivot") ?? null,
          armL: model.getObjectByName("ArmPivot_L") ?? null,
          armR: model.getObjectByName("ArmPivot_R") ?? null,
          legL: model.getObjectByName("LegPivot_L") ?? null,
          legR: model.getObjectByName("LegPivot_R") ?? null,
          shadow,
          primaryMat,
          secondaryMat,
          numberBadge,
          remoteRing,
          nameplate
        };
        this.playerRigs.set(p.id, rig);
      }
      if (rig.primaryMat) rig.primaryMat.color.set(primaryHex);
      if (rig.secondaryMat) rig.secondaryMat.color.set(secondaryHex);
    });
  }
  async warmup() {
    await warmupShaders(this.renderer, this.scene, this.camera);
  }
  setGraphicsQuality(q) {
    this.quality = q;
    if (q === "low") {
      this.renderer.setPixelRatio(1);
      this.renderer.shadowMap.enabled = false;
      this.keyLight.castShadow = false;
      this.buildCrowd(80);
    } else if (q === "medium") {
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
      this.renderer.shadowMap.enabled = true;
      this.keyLight.castShadow = true;
      this.keyLight.shadow.mapSize.set(768, 768);
      this.buildCrowd(180);
    } else {
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      this.renderer.shadowMap.enabled = true;
      this.keyLight.castShadow = true;
      this.keyLight.shadow.mapSize.set(1024, 1024);
      this.buildCrowd(300);
    }
    this.resize();
  }
  triggerGoalEffect() {
    this.netRipple = 1;
    this.goalCheerTimer = 3.5;
  }
  setTrainingTarget(visible, zPos = 0, yPos = 1.1) {
    this.trainingTargetMesh.visible = visible;
    if (visible) {
      this.trainingTargetMesh.position.set(HALF_LENGTH - 0.15, yPos, zPos);
    }
  }
  animateRig(rig, x, y, z, facing, animPhase, speedNorm, kickTimer, diveDir, diveTimer) {
    rig.root.position.set(x, y, z);
    rig.root.rotation.y = facing;
    rig.shadow.position.set(x, 0.022, z);
    const stride = Math.min(1.25, speedNorm);
    const swing = Math.sin(animPhase) * 0.88 * stride;
    if (rig.pelvis) {
      const bob = Math.abs(Math.cos(animPhase)) * 0.085 * stride;
      rig.pelvis.position.y = 0.86 + bob;
      if (diveTimer > 0 && diveDir !== 0) {
        const diveT = Math.sin(diveTimer / 0.55 * Math.PI);
        rig.pelvis.rotation.z = diveDir * diveT * 1.15;
        rig.pelvis.position.y = 0.86 - diveT * 0.35;
      } else {
        rig.pelvis.rotation.z *= 0.82;
      }
    }
    if (rig.torso) {
      rig.torso.rotation.x = stride * 0.24;
      rig.torso.rotation.z = Math.sin(animPhase * 0.5) * 0.055 * stride;
    }
    if (rig.legL && rig.legR) {
      if (kickTimer > 0) {
        const k = Math.sin(kickTimer / 0.28 * Math.PI);
        rig.legR.rotation.x = -k * 1.25;
        rig.legL.rotation.x = k * 0.35;
      } else {
        rig.legL.rotation.x = swing;
        rig.legR.rotation.x = -swing;
      }
    }
    if (rig.armL && rig.armR) {
      if (diveTimer > 0) {
        rig.armL.rotation.x = -2.4;
        rig.armR.rotation.x = -2.4;
      } else {
        rig.armL.rotation.x = -swing * 0.85;
        rig.armR.rotation.x = swing * 0.85;
      }
    }
  }
  renderFrame(dt, timeNow, phase, isMenu, players, ball, replayFrame, lastScoringSide) {
    if (this.contextLost) return;
    let ballX = ball.pos.x;
    let ballY = ball.pos.y;
    let ballZ = ball.pos.z;
    let ballVx = ball.vel.x;
    let ballVz = ball.vel.z;
    if (phase === "replay" && replayFrame) {
      ballX = replayFrame.ball.x;
      ballY = replayFrame.ball.y;
      ballZ = replayFrame.ball.z;
      ballVx = replayFrame.ballVel.x;
      ballVz = replayFrame.ballVel.z;
      players.forEach((p, idx) => {
        const rig = this.playerRigs.get(p.id);
        const snap = replayFrame.players[idx];
        if (rig && snap) {
          this.animateRig(
            rig,
            snap.x,
            snap.y,
            snap.z,
            snap.facing,
            snap.animPhase,
            snap.speedNorm,
            snap.kickTimer,
            snap.diveDir,
            snap.diveTimer
          );
        }
      });
    } else {
      for (const p of players) {
        const rig = this.playerRigs.get(p.id);
        if (rig) {
          this.animateRig(
            rig,
            p.pos.x,
            p.pos.y,
            p.pos.z,
            p.facing,
            p.animPhase,
            p.speedNorm,
            p.kickTimer,
            p.diveDir,
            p.diveTimer
          );
        }
      }
    }
    this.ballGroup.position.set(ballX, ballY, ballZ);
    this.ballSpinPivot.rotation.z -= ballVx * dt / BALL_RADIUS;
    this.ballSpinPivot.rotation.x += ballVz * dt / BALL_RADIUS;
    const shadowScale = Math.max(0.45, 1 - (ballY - BALL_RADIUS) * 0.14);
    this.ballShadow.position.set(ballX, 0.025, ballZ);
    this.ballShadow.scale.setScalar(shadowScale);
    const controlled = players.find((p) => p.isControlled);
    const showSelection = !isMenu && phase !== "replay" && !!controlled;
    this.selectionRing.visible = showSelection;
    this.selectionArrow.visible = showSelection;
    if (showSelection && controlled) {
      const pulse = 1 + Math.sin(timeNow * 7) * 0.08;
      this.selectionRing.position.set(controlled.pos.x, 0.03, controlled.pos.z);
      this.selectionRing.scale.setScalar(pulse);
      this.selectionArrow.position.set(controlled.pos.x, 2.2 + Math.sin(timeNow * 6) * 0.12, controlled.pos.z);
      this.selectionArrow.rotation.y = timeNow * 2.4;
    }
    for (const p of players) {
      const rig = this.playerRigs.get(p.id);
      if (!rig) continue;
      const showRemote = !isMenu && phase !== "replay" && !!p.isNetworkControlled;
      rig.remoteRing.visible = showRemote;
      rig.nameplate.visible = showRemote;
      if (showRemote) {
        const pulse = 1 + Math.sin(timeNow * 7) * 0.06;
        rig.remoteRing.position.set(p.pos.x, 0.04, p.pos.z);
        rig.remoteRing.scale.setScalar(pulse);
        rig.nameplate.position.set(p.pos.x, 2.45 + Math.sin(timeNow * 3.5) * 0.05, p.pos.z);
      }
    }
    if (this.netRipple > 0) {
      this.netRipple = Math.max(0, this.netRipple - dt * 1.2);
      const wave = Math.sin(timeNow * 28) * 0.08 * this.netRipple;
      for (const n of this.netMeshes) {
        n.scale.set(1 + wave, 1, 1);
      }
    }
    if (this.goalCheerTimer > 0) this.goalCheerTimer = Math.max(0, this.goalCheerTimer - dt);
    if (this.crowdMesh && this.quality !== "low") {
      const amp = this.goalCheerTimer > 0 ? 0.24 : 0.04;
      const freq = this.goalCheerTimer > 0 ? 11 : 2.2;
      for (let i = 0; i < this.crowdCount; i++) {
        const b = this.crowdBaseTransforms[i];
        const hop = Math.abs(Math.sin(timeNow * freq + b.phase)) * amp;
        this.dummy.position.set(b.x, b.y + hop, b.z);
        this.dummy.rotation.set(0, b.ry, 0);
        this.dummy.scale.set(1, 0.94 + i % 3 * 0.06, 1);
        this.dummy.updateMatrix();
        this.crowdMesh.setMatrixAt(i, this.dummy.matrix);
      }
      this.crowdMesh.instanceMatrix.needsUpdate = true;
    }
    const targetCamPos = this.targetCamPos;
    const targetLook = this.targetLook;
    if (isMenu) {
      this.orbitAngle += dt * 0.16;
      targetCamPos.set(
        Math.sin(this.orbitAngle) * 62,
        38 + Math.sin(this.orbitAngle * 0.5) * 3.5,
        Math.cos(this.orbitAngle) * 66
      );
      targetLook.set(0, 0.8, 0);
      this.camPos.lerp(targetCamPos, Math.min(1, dt * 3.5));
      this.camLook.lerp(targetLook, Math.min(1, dt * 3.5));
    } else if (phase === "replay") {
      const goalX = lastScoringSide === "home" ? HALF_LENGTH : -HALF_LENGTH;
      const sideSign = lastScoringSide === "home" ? 1 : -1;
      targetCamPos.set(
        goalX - sideSign * 18 + Math.sin(timeNow * 0.8) * 5,
        15,
        28
      );
      targetLook.set(ballX, Math.max(0.8, ballY), ballZ);
      this.camPos.lerp(targetCamPos, Math.min(1, dt * 4.5));
      this.camLook.lerp(targetLook, Math.min(1, dt * 7));
    } else if (phase === "goal_celebration") {
      const goalX = lastScoringSide === "home" ? HALF_LENGTH : -HALF_LENGTH;
      targetCamPos.set(goalX * 0.72, 18, 34);
      targetLook.set(ballX, 1.1, ballZ);
      this.camPos.lerp(targetCamPos, Math.min(1, dt * 3.5));
      this.camLook.lerp(targetLook, Math.min(1, dt * 5));
    } else {
      const focusX = controlled ? ballX * 0.62 + controlled.pos.x * 0.38 : ballX;
      const focusZ = controlled ? ballZ * 0.55 + controlled.pos.z * 0.45 : ballZ;
      const clampedX = Math.max(-36, Math.min(36, focusX));
      targetCamPos.set(clampedX * 0.82, 50, 70 + focusZ * 0.15);
      targetLook.set(clampedX * 0.92, 0.55, focusZ * 0.2);
      this.camPos.lerp(targetCamPos, Math.min(1, dt * 5.5));
      this.camLook.lerp(targetLook, Math.min(1, dt * 7.5));
    }
    this.camera.position.copy(this.camPos);
    if (this.goalCheerTimer > 0) {
      const shake = Math.sin(timeNow * 34) * 0.32 * (this.goalCheerTimer / 3.5);
      this.camera.position.x += shake;
      this.camera.position.y += Math.abs(shake) * 0.16;
    }
    this.camera.lookAt(this.camLook);
    this.renderer.render(this.scene, this.camera);
  }
  resize() {
    const parent = this.canvas.parentElement;
    const w = parent ? parent.clientWidth : window.innerWidth;
    const h = parent ? parent.clientHeight : window.innerHeight;
    if (w <= 0 || h <= 0) return;
    this.camera.aspect = w / h;
    this.camera.fov = w / h < 1.35 ? 54 : 46;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }
  dispose() {
    window.removeEventListener("resize", this.boundResize);
    this.renderer.dispose();
  }
};

// src/i18n/translations.ts
var TRANSLATIONS = {
  en: {
    title: "NEXUS FOOTBALL",
    subtitle: "11v11 FOOTBALL STADIUM",
    platformBadge: "NEXUS EDITION",
    quickMatch: "PLAY QUICK MATCH",
    tournament: "TOURNAMENT",
    training: "TRAINING",
    settings: "SETTINGS",
    playNow: "PLAY NOW",
    back: "BACK",
    startMatch: "KICK OFF",
    resume: "RESUME",
    restart: "RESTART MATCH",
    mainMenu: "MAIN MENU",
    teamSelectTitle: "MATCH SETUP",
    homeTeam: "YOUR CLUB",
    awayTeam: "OPPONENT",
    customColors: "KIT COLORS",
    primaryColor: "PRIMARY",
    secondaryColor: "ACCENT",
    resetColors: "RESET",
    matchDuration: "MATCH LENGTH",
    difficulty: "AI LEVEL",
    easy: "ROOKIE",
    normal: "PRO",
    hard: "ELITE",
    minutes: "MIN",
    paused: "MATCH PAUSED",
    matchResults: "FULL TIME",
    victory: "VICTORY",
    defeat: "DEFEAT",
    draw: "DRAW",
    rematch: "REMATCH",
    nextMatch: "NEXT ROUND",
    shots: "SHOTS",
    passes: "PASSES",
    tackles: "TACKLES",
    possession: "POSSESSION",
    settingsTitle: "SETTINGS",
    graphicsQuality: "GRAPHICS",
    low: "LOW",
    medium: "MEDIUM",
    high: "HIGH",
    musicVolume: "MUSIC",
    sfxVolume: "SOUND FX",
    languageLabel: "LANGUAGE",
    controlsTitle: "CONTROLS",
    ctrlMove: "WASD / Arrows \u2014 Move",
    ctrlShoot: "SPACE \u2014 Shoot (hold to power)",
    ctrlPass: "X \u2014 Pass / Tackle",
    ctrlSprint: "SHIFT \u2014 Sprint",
    ctrlSwitch: "C \u2014 Switch Player",
    ctrlPause: "ESC / P \u2014 Pause",
    goalBanner: "GOAL!",
    replayBadge: "NEXUS REPLAY",
    skipReplay: "PRESS SPACE OR TAP TO SKIP",
    kickoff: "KICK OFF",
    fullTime: "FULL TIME",
    tournamentTitle: "NEXUS CUP",
    semifinals: "SEMIFINALS",
    finalRound: "GRAND FINAL",
    champion: "NEXUS CUP CHAMPION!",
    eliminated: "KNOCKED OUT",
    newTournament: "NEW TOURNAMENT",
    trainingMode: "TRAINING ARENA",
    trainingHint: "PRACTICE DRIBBLING, PASSING & SHOOTING ON TARGET",
    targetsHit: "GOALS SCORED",
    btnShoot: "SHOOT",
    btnPass: "PASS",
    btnSprint: "SPRINT",
    btnSwitch: "SWITCH",
    stamina: "STAMINA",
    loadingArena: "PREPARING ARENA...",
    hintDesktop: "WASD Move \xB7 SPACE Shoot \xB7 X Pass/Tackle \xB7 SHIFT Sprint \xB7 C Switch",
    hintMobile: "Left Stick Move \xB7 Right Buttons Shoot / Pass / Sprint / Switch"
  },
  fa: {
    title: "\u0646\u06A9\u0633\u0648\u0633 \u0641\u0648\u062A\u0633\u0627\u0644",
    subtitle: "\u0646\u0633\u062E\u0647 \u0633\u0627\u0644\u0646\u06CC \u06F5 \u0628\u0647 \u06F5",
    platformBadge: "\u0627\u062E\u062A\u0635\u0627\u0635\u06CC \u0646\u06A9\u0633\u0648\u0633 \u067E\u0644\u06CC",
    quickMatch: "\u0645\u0633\u0627\u0628\u0642\u0647 \u0633\u0631\u06CC\u0639",
    tournament: "\u062A\u0648\u0631\u0646\u0645\u0646\u062A",
    training: "\u062A\u0645\u0631\u06CC\u0646 \u0622\u0632\u0627\u062F",
    settings: "\u062A\u0646\u0638\u06CC\u0645\u0627\u062A",
    playNow: "\u0634\u0631\u0648\u0639 \u0628\u0627\u0632\u06CC",
    back: "\u0628\u0627\u0632\u06AF\u0634\u062A",
    startMatch: "\u0634\u0631\u0648\u0639 \u0645\u0633\u0627\u0628\u0642\u0647",
    resume: "\u0627\u062F\u0627\u0645\u0647 \u0628\u0627\u0632\u06CC",
    restart: "\u0634\u0631\u0648\u0639 \u0645\u062C\u062F\u062F",
    mainMenu: "\u0645\u0646\u0648\u06CC \u0627\u0635\u0644\u06CC",
    teamSelectTitle: "\u062A\u0646\u0638\u06CC\u0645\u0627\u062A \u0645\u0633\u0627\u0628\u0642\u0647",
    homeTeam: "\u062A\u06CC\u0645 \u0634\u0645\u0627",
    awayTeam: "\u062A\u06CC\u0645 \u062D\u0631\u06CC\u0641",
    customColors: "\u0631\u0646\u06AF \u0644\u0628\u0627\u0633",
    primaryColor: "\u0631\u0646\u06AF \u0627\u0635\u0644\u06CC",
    secondaryColor: "\u0631\u0646\u06AF \u062F\u0648\u0645",
    resetColors: "\u0628\u0627\u0632\u0646\u0634\u0627\u0646\u06CC",
    matchDuration: "\u0632\u0645\u0627\u0646 \u0645\u0633\u0627\u0628\u0642\u0647",
    difficulty: "\u0633\u0637\u062D \u0647\u0648\u0634 \u0645\u0635\u0646\u0648\u0639\u06CC",
    easy: "\u0645\u0628\u062A\u062F\u06CC",
    normal: "\u062D\u0631\u0641\u0647\u200C\u0627\u06CC",
    hard: "\u0646\u062E\u0628\u0647",
    minutes: "\u062F\u0642\u06CC\u0642\u0647",
    paused: "\u062A\u0648\u0642\u0641 \u0628\u0627\u0632\u06CC",
    matchResults: "\u067E\u0627\u06CC\u0627\u0646 \u0645\u0633\u0627\u0628\u0642\u0647",
    victory: "\u067E\u06CC\u0631\u0648\u0632\u06CC",
    defeat: "\u0634\u06A9\u0633\u062A",
    draw: "\u062A\u0633\u0627\u0648\u06CC",
    rematch: "\u0645\u0633\u0627\u0628\u0642\u0647 \u0645\u062C\u062F\u062F",
    nextMatch: "\u0645\u0631\u062D\u0644\u0647 \u0628\u0639\u062F",
    shots: "\u0634\u0648\u062A\u200C\u0647\u0627",
    passes: "\u067E\u0627\u0633\u200C\u0647\u0627",
    tackles: "\u062A\u06A9\u0644\u200C\u0647\u0627",
    possession: "\u0645\u0627\u0644\u06A9\u06CC\u062A \u062A\u0648\u067E",
    settingsTitle: "\u062A\u0646\u0638\u06CC\u0645\u0627\u062A",
    graphicsQuality: "\u06A9\u06CC\u0641\u06CC\u062A \u06AF\u0631\u0627\u0641\u06CC\u06A9",
    low: "\u067E\u0627\u06CC\u06CC\u0646",
    medium: "\u0645\u062A\u0648\u0633\u0637",
    high: "\u0628\u0627\u0644\u0627",
    musicVolume: "\u0645\u0648\u0633\u06CC\u0642\u06CC",
    sfxVolume: "\u062C\u0644\u0648\u0647\u200C\u0647\u0627\u06CC \u0635\u0648\u062A\u06CC",
    languageLabel: "\u0632\u0628\u0627\u0646 \u0628\u0627\u0632\u06CC",
    controlsTitle: "\u06A9\u0646\u062A\u0631\u0644\u200C\u0647\u0627",
    ctrlMove: "WASD / \u062C\u0647\u062A\u200C\u0647\u0627 \u2014 \u062D\u0631\u06A9\u062A \u0628\u0627\u0632\u06CC\u06A9\u0646",
    ctrlShoot: "SPACE \u2014 \u0634\u0648\u062A (\u0646\u06AF\u0647 \u062F\u0627\u0631\u06CC\u062F \u0628\u0631\u0627\u06CC \u0642\u062F\u0631\u062A)",
    ctrlPass: "X \u2014 \u067E\u0627\u0633 / \u062A\u0648\u067E\u200C\u06AF\u06CC\u0631\u06CC",
    ctrlSprint: "SHIFT \u2014 \u062F\u0648\u06CC\u062F\u0646 \u0633\u0631\u06CC\u0639",
    ctrlSwitch: "C \u2014 \u062A\u0639\u0648\u06CC\u0636 \u0628\u0627\u0632\u06CC\u06A9\u0646",
    ctrlPause: "ESC / P \u2014 \u062A\u0648\u0642\u0641",
    goalBanner: "\u06AF\u0644!",
    replayBadge: "\u0628\u0627\u0632\u067E\u062E\u0634 \u0646\u06A9\u0633\u0648\u0633",
    skipReplay: "\u0628\u0631\u0627\u06CC \u0631\u062F \u06A9\u0631\u062F\u0646 SPACE \u0628\u0632\u0646\u06CC\u062F \u06CC\u0627 \u0644\u0645\u0633 \u06A9\u0646\u06CC\u062F",
    kickoff: "\u0634\u0631\u0648\u0639 \u0646\u06CC\u0645\u0647",
    fullTime: "\u067E\u0627\u06CC\u0627\u0646 \u0648\u0642\u062A",
    tournamentTitle: "\u062C\u0627\u0645 \u0646\u06A9\u0633\u0648\u0633",
    semifinals: "\u0646\u06CC\u0645\u0647\u200C\u0646\u0647\u0627\u06CC\u06CC",
    finalRound: "\u0641\u06CC\u0646\u0627\u0644 \u0628\u0632\u0631\u06AF",
    champion: "\u0642\u0647\u0631\u0645\u0627\u0646 \u062C\u0627\u0645 \u0646\u06A9\u0633\u0648\u0633!",
    eliminated: "\u062D\u0630\u0641 \u0627\u0632 \u062A\u0648\u0631\u0646\u0645\u0646\u062A",
    newTournament: "\u062A\u0648\u0631\u0646\u0645\u0646\u062A \u062C\u062F\u06CC\u062F",
    trainingMode: "\u0633\u0627\u0644\u0646 \u062A\u0645\u0631\u06CC\u0646",
    trainingHint: "\u062F\u0631\u06CC\u0628\u0644\u060C \u067E\u0627\u0633 \u0648 \u0634\u0648\u062A \u0628\u0647 \u0633\u0645\u062A \u062F\u0631\u0648\u0627\u0632\u0647 \u0631\u0627 \u062A\u0645\u0631\u06CC\u0646 \u06A9\u0646\u06CC\u062F",
    targetsHit: "\u06AF\u0644\u200C\u0647\u0627\u06CC \u062A\u0645\u0631\u06CC\u0646",
    btnShoot: "\u0634\u0648\u062A",
    btnPass: "\u067E\u0627\u0633",
    btnSprint: "\u0633\u0631\u0639\u062A",
    btnSwitch: "\u062A\u0639\u0648\u06CC\u0636",
    stamina: "\u0627\u0646\u0631\u0698\u06CC",
    loadingArena: "\u062F\u0631 \u062D\u0627\u0644 \u0622\u0645\u0627\u062F\u0647\u200C\u0633\u0627\u0632\u06CC \u0633\u0627\u0644\u0646...",
    hintDesktop: "WASD \u062D\u0631\u06A9\u062A \xB7 SPACE \u0634\u0648\u062A \xB7 X \u067E\u0627\u0633/\u062A\u06A9\u0644 \xB7 SHIFT \u0633\u0631\u0639\u062A \xB7 C \u062A\u0639\u0648\u06CC\u0636",
    hintMobile: "\u062C\u0648\u06CC\u200C\u0627\u0633\u062A\u06CC\u06A9 \u0686\u067E \u062D\u0631\u06A9\u062A \xB7 \u062F\u06A9\u0645\u0647\u200C\u0647\u0627\u06CC \u0631\u0627\u0633\u062A \u0634\u0648\u062A / \u067E\u0627\u0633 / \u0633\u0631\u0639\u062A / \u062A\u0639\u0648\u06CC\u0636"
  }
};
function t(lang, key) {
  return TRANSLATIONS[lang][key] ?? TRANSLATIONS.en[key];
}

// src/ui/UIManager.ts
var UIManager = class {
  constructor(engine) {
    this.engine = engine;
    this.root = document.getElementById("ui-layer");
    this.isTouchDevice = window.matchMedia("(pointer: coarse)").matches || "ontouchstart" in window;
    this.buildShell();
    this.renderAll();
  }
  engine;
  root;
  isTouchDevice;
  bannerTimeout = 0;
  // Cached HUD elements
  hudLayer;
  touchLayer;
  modalContainer;
  titleScreen;
  sbHomeColor;
  sbHomeName;
  sbHomeScore;
  sbAwayColor;
  sbAwayName;
  sbAwayScore;
  sbClock;
  playerNameEl;
  playerNumEl;
  staminaFillEl;
  powerTrackEl;
  powerFillEl;
  centerBannerEl;
  replayBugEl;
  hintEl;
  muteBtnEl;
  clickSfx() {
    this.engine.audio.unlockAndStartBgm();
    this.engine.audio.playSfx("ui_click", 0.7, 0.04);
  }
  buildShell() {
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
            <button class="nx-btn nx-btn-sm" id="hud-btn-mute" aria-label="Mute">\u{1F50A}</button>
            <button class="nx-btn nx-btn-sm" id="hud-btn-pause" aria-label="Pause">\u275A\u275A</button>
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
    this.titleScreen = document.getElementById("screen-title");
    this.hudLayer = document.getElementById("hud-layer");
    this.touchLayer = document.getElementById("touch-controls");
    this.modalContainer = document.getElementById("modal-container");
    this.sbHomeColor = document.getElementById("sb-home-color");
    this.sbHomeName = document.getElementById("sb-home-name");
    this.sbHomeScore = document.getElementById("sb-home-score");
    this.sbAwayColor = document.getElementById("sb-away-color");
    this.sbAwayName = document.getElementById("sb-away-name");
    this.sbAwayScore = document.getElementById("sb-away-score");
    this.sbClock = document.getElementById("sb-clock");
    this.playerNameEl = document.getElementById("hud-player-name");
    this.playerNumEl = document.getElementById("hud-player-num");
    this.staminaFillEl = document.getElementById("hud-stamina-fill");
    this.powerTrackEl = document.getElementById("hud-power-track");
    this.powerFillEl = document.getElementById("hud-power-fill");
    this.centerBannerEl = document.getElementById("center-banner");
    this.replayBugEl = document.getElementById("replay-bug");
    this.hintEl = document.getElementById("hud-controls-hint");
    this.muteBtnEl = document.getElementById("hud-btn-mute");
    document.getElementById("hud-btn-pause").addEventListener("click", () => {
      this.clickSfx();
      this.engine.pause();
    });
    this.muteBtnEl.addEventListener("click", () => {
      const muted = this.engine.audio.toggleMute();
      this.engine.userSettings.muted = muted;
      this.muteBtnEl.textContent = muted ? "\u{1F507}" : "\u{1F50A}";
    });
    this.replayBugEl.addEventListener("click", () => {
      this.engine.skipReplay();
    });
    this.wireTouchControls();
  }
  wireTouchControls() {
    const zone = document.getElementById("joy-zone");
    const knob = document.getElementById("joy-knob");
    let joyPointerId = null;
    const maxR = 44;
    const updateJoy = (clientX, clientY) => {
      const rect = zone.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      let dx = clientX - cx;
      let dy = clientY - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > maxR) {
        dx = dx / dist * maxR;
        dy = dy / dist * maxR;
      }
      knob.style.transform = `translate(${dx}px, ${dy}px)`;
      this.engine.input.setTouchAxis(dx / maxR, dy / maxR);
    };
    zone.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      joyPointerId = e.pointerId;
      zone.setPointerCapture(e.pointerId);
      updateJoy(e.clientX, e.clientY);
    });
    zone.addEventListener("pointermove", (e) => {
      if (e.pointerId !== joyPointerId) return;
      updateJoy(e.clientX, e.clientY);
    });
    const endJoy = (e) => {
      if (e.pointerId !== joyPointerId) return;
      joyPointerId = null;
      knob.style.transform = "translate(0px, 0px)";
      this.engine.input.setTouchAxis(0, 0);
    };
    zone.addEventListener("pointerup", endJoy);
    zone.addEventListener("pointercancel", endJoy);
    const bindBtn = (id, key) => {
      const btn = document.getElementById(id);
      btn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        btn.classList.add("pressed");
        this.engine.input.setTouchButton(key, true);
      });
      const release = () => {
        btn.classList.remove("pressed");
        this.engine.input.setTouchButton(key, false);
      };
      btn.addEventListener("pointerup", release);
      btn.addEventListener("pointercancel", release);
      btn.addEventListener("pointerleave", release);
    };
    bindBtn("tbtn-shoot", "shoot");
    bindBtn("tbtn-pass", "pass");
    bindBtn("tbtn-sprint", "sprint");
    bindBtn("tbtn-switch", "switch");
  }
  onScreenChange(screen) {
    this.renderAll();
    if (screen === "playing") {
      this.updateHud();
    }
  }
  onPhaseChange(phase) {
    const lang = this.engine.userSettings.language;
    if (phase === "replay") {
      document.getElementById("replay-badge-text").textContent = t(lang, "replayBadge");
      document.getElementById("replay-skip-text").textContent = t(lang, "skipReplay");
      this.replayBugEl.classList.remove("hidden");
      this.centerBannerEl.classList.add("hidden");
    } else {
      this.replayBugEl.classList.add("hidden");
    }
    if (phase === "kickoff") {
      this.showBanner(t(lang, "kickoff"), "", 1100);
    }
  }
  onGoalScored(_side, scorerName) {
    const lang = this.engine.userSettings.language;
    this.showBanner(t(lang, "goalBanner"), scorerName, 1600);
    this.updateHud();
  }
  showBanner(title, sub, durationMs) {
    window.clearTimeout(this.bannerTimeout);
    this.centerBannerEl.innerHTML = `
      <div class="goal-text">${title}</div>
      ${sub ? `<div class="goal-sub">${sub}</div>` : ""}
    `;
    this.centerBannerEl.classList.remove("hidden");
    this.bannerTimeout = window.setTimeout(() => {
      this.centerBannerEl.classList.add("hidden");
    }, durationMs);
  }
  renderAll() {
    const screen = this.engine.screen;
    const lang = this.engine.userSettings.language;
    this.titleScreen.classList.toggle("hidden", screen !== "title");
    this.hudLayer.classList.toggle("hidden", screen !== "playing" && screen !== "paused");
    const showTouch = screen === "playing" && (this.isTouchDevice || window.innerWidth <= 900);
    this.touchLayer.classList.toggle("hidden", !showTouch);
    this.modalContainer.classList.toggle(
      "hidden",
      screen === "title" || screen === "playing"
    );
    document.getElementById("tbtn-shoot").textContent = t(lang, "btnShoot");
    document.getElementById("tbtn-pass").textContent = t(lang, "btnPass");
    document.getElementById("tbtn-sprint").textContent = t(lang, "btnSprint");
    document.getElementById("tbtn-switch").textContent = t(lang, "btnSwitch");
    this.hintEl.textContent = this.isTouchDevice ? t(lang, "hintMobile") : t(lang, "hintDesktop");
    this.muteBtnEl.textContent = this.engine.audio.isMuted() ? "MUTE" : "SFX";
    if (screen === "title") this.renderTitleScreen();
    else if (screen === "team_select") this.renderTeamSelect();
    else if (screen === "tournament") this.renderTournament();
    else if (screen === "paused") this.renderPauseModal();
    else if (screen === "results") this.renderResultsModal();
    else if (screen === "settings") this.renderSettingsModal();
  }
  renderTitleScreen() {
    const lang = this.engine.userSettings.language;
    const nextLang = lang === "en" ? "fa" : "en";
    const langBtnLabel = lang === "en" ? "\u0641\u0627\u0631\u0633\u06CC (FA)" : "ENGLISH (EN)";
    this.titleScreen.innerHTML = `
      <div class="title-top-bar">
        <div class="nx-badge"><span class="nx-badge-dot"></span>${t(lang, "platformBadge")}</div>
        <button class="nx-btn nx-btn-sm" id="btn-lang-toggle">${langBtnLabel}</button>
      </div>

      <div class="title-hero">
        <div class="title-logo">NEXUS <span>FUTSAL</span></div>
        <div class="title-sub">${t(lang, "subtitle")}</div>
        <div class="title-menu-stack">
          <button class="nx-btn nx-btn-primary" id="btn-play-now">${t(lang, "quickMatch")}</button>
          <button class="nx-btn" id="btn-match-setup">${t(lang, "teamSelectTitle")}</button>
          <button class="nx-btn" id="btn-tournament">${t(lang, "tournament")}</button>
          <button class="nx-btn" id="btn-training">${t(lang, "training")}</button>
          <button class="nx-btn" id="btn-settings">${t(lang, "settings")}</button>
        </div>
      </div>

      <div class="title-footer">${this.isTouchDevice ? t(lang, "hintMobile") : t(lang, "hintDesktop")}</div>
    `;
    document.getElementById("btn-lang-toggle").addEventListener("click", () => {
      this.clickSfx();
      this.engine.setLanguage(nextLang);
    });
    document.getElementById("btn-play-now").addEventListener("click", () => {
      this.clickSfx();
      this.engine.startMatch("quick");
    });
    document.getElementById("btn-match-setup").addEventListener("click", () => {
      this.clickSfx();
      this.engine.setScreen("team_select");
    });
    document.getElementById("btn-tournament").addEventListener("click", () => {
      this.clickSfx();
      if (!this.engine.tournament || this.engine.tournament.round === 2) {
        this.engine.startNewTournament(this.engine.matchSettings.homeTeamId);
      } else {
        this.engine.setScreen("tournament");
      }
    });
    document.getElementById("btn-training").addEventListener("click", () => {
      this.clickSfx();
      this.engine.startMatch("training");
    });
    document.getElementById("btn-settings").addEventListener("click", () => {
      this.clickSfx();
      this.engine.setScreen("settings");
    });
  }
  renderTeamSelect() {
    const lang = this.engine.userSettings.language;
    const ms = this.engine.matchSettings;
    const homeTeam = getTeamById(ms.homeTeamId);
    const activePrimary = ms.customHomePrimary ?? homeTeam.primaryColor;
    const activeSecondary = ms.customHomeSecondary ?? homeTeam.secondaryColor;
    const renderTeamButtons = (selectedId, side) => TEAMS.map(
      (tm) => `
          <button class="team-card ${tm.id === selectedId ? "selected" : ""}" data-side="${side}" data-team="${tm.id}">
            <span class="team-swatch" style="background:linear-gradient(135deg, ${tm.primaryColor} 55%, ${tm.secondaryColor} 55%)"></span>
            <div>
              <div class="team-name">${lang === "fa" ? tm.nameFa : tm.name}</div>
              <div class="team-meta">${tm.shortName} \xB7 OVR ${tm.rating}</div>
            </div>
          </button>
        `
    ).join("");
    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card">
          <div class="modal-header">
            <div class="modal-title">${t(lang, "teamSelectTitle")}</div>
            <button class="nx-btn nx-btn-sm" id="btn-setup-back">${t(lang, "back")}</button>
          </div>

          <div class="setup-grid">
            <div>
              <div class="section-label">${t(lang, "homeTeam")}</div>
              <div class="team-list">${renderTeamButtons(ms.homeTeamId, "home")}</div>
            </div>
            <div>
              <div class="section-label">${t(lang, "awayTeam")}</div>
              <div class="team-list">${renderTeamButtons(ms.awayTeamId, "away")}</div>
            </div>
          </div>

          <div class="setup-grid">
            <div>
              <div class="section-label">${t(lang, "customColors")} \u2014 ${t(lang, "primaryColor")}</div>
              <div class="color-row">
                ${COLOR_SWATCHES.map(
      (c) => `<button class="color-dot ${c.toLowerCase() === activePrimary.toLowerCase() ? "active" : ""}" data-cpart="primary" data-color="${c}" style="background:${c}"></button>`
    ).join("")}
              </div>
              <div class="section-label" style="margin-top:10px">${t(lang, "secondaryColor")}</div>
              <div class="color-row">
                ${COLOR_SWATCHES.map(
      (c) => `<button class="color-dot ${c.toLowerCase() === activeSecondary.toLowerCase() ? "active" : ""}" data-cpart="secondary" data-color="${c}" style="background:${c}"></button>`
    ).join("")}
                <button class="nx-btn nx-btn-sm" id="btn-reset-colors">${t(lang, "resetColors")}</button>
              </div>
            </div>

            <div>
              <div class="section-label">${t(lang, "matchDuration")}</div>
              <div class="pill-group">
                ${[120, 180, 300].map(
      (sec) => `<button class="pill-btn ${ms.durationSeconds === sec ? "active" : ""}" data-dur="${sec}">${sec / 60} ${t(lang, "minutes")}</button>`
    ).join("")}
              </div>
              <div class="section-label" style="margin-top:12px">${t(lang, "difficulty")}</div>
              <div class="pill-group">
                ${["easy", "normal", "hard"].map(
      (d) => `<button class="pill-btn ${ms.difficulty === d ? "active" : ""}" data-diff="${d}">${t(lang, d)}</button>`
    ).join("")}
              </div>
            </div>
          </div>

          <div class="modal-actions">
            <button class="nx-btn nx-btn-primary" id="btn-kickoff">${t(lang, "startMatch")}</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById("btn-setup-back").addEventListener("click", () => {
      this.clickSfx();
      this.engine.setScreen("title");
    });
    this.modalContainer.querySelectorAll(".team-card").forEach((el) => {
      el.addEventListener("click", () => {
        this.clickSfx();
        const side = el.dataset.side;
        const id = el.dataset.team;
        if (side === "home") {
          this.engine.matchSettings.homeTeamId = id;
          this.engine.matchSettings.customHomePrimary = null;
          this.engine.matchSettings.customHomeSecondary = null;
        } else {
          this.engine.matchSettings.awayTeamId = id;
        }
        this.renderTeamSelect();
      });
    });
    this.modalContainer.querySelectorAll(".color-dot").forEach((el) => {
      el.addEventListener("click", () => {
        this.clickSfx();
        const part = el.dataset.cpart;
        const col = el.dataset.color;
        if (part === "primary") this.engine.matchSettings.customHomePrimary = col;
        else this.engine.matchSettings.customHomeSecondary = col;
        this.renderTeamSelect();
      });
    });
    document.getElementById("btn-reset-colors").addEventListener("click", () => {
      this.clickSfx();
      this.engine.matchSettings.customHomePrimary = null;
      this.engine.matchSettings.customHomeSecondary = null;
      this.renderTeamSelect();
    });
    this.modalContainer.querySelectorAll("[data-dur]").forEach((el) => {
      el.addEventListener("click", () => {
        this.clickSfx();
        this.engine.matchSettings.durationSeconds = Number(el.dataset.dur);
        this.renderTeamSelect();
      });
    });
    this.modalContainer.querySelectorAll("[data-diff]").forEach((el) => {
      el.addEventListener("click", () => {
        this.clickSfx();
        this.engine.matchSettings.difficulty = el.dataset.diff;
        this.renderTeamSelect();
      });
    });
    document.getElementById("btn-kickoff").addEventListener("click", () => {
      this.clickSfx();
      this.engine.startMatch("quick");
    });
  }
  renderTournament() {
    const lang = this.engine.userSettings.language;
    const tr = this.engine.tournament;
    if (!tr) return;
    const teamLabel = (id) => {
      const tm = getTeamById(id);
      return lang === "fa" ? tm.nameFa : tm.name;
    };
    const renderMatchBox = (m) => `
      <div class="bracket-match">
        <div class="bracket-row">
          <span>${teamLabel(m.homeTeamId)}</span>
          <span>${m.homeScore ?? "-"}</span>
        </div>
        <div class="bracket-row">
          <span>${teamLabel(m.awayTeamId)}</span>
          <span>${m.awayScore ?? "-"}</span>
        </div>
      </div>
    `;
    const isDone = tr.round === 2;
    const isChamp = isDone && tr.championId === tr.playerTeamId;
    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card">
          <div class="modal-header">
            <div class="modal-title">${t(lang, "tournamentTitle")}</div>
            <button class="nx-btn nx-btn-sm" id="btn-tr-back">${t(lang, "mainMenu")}</button>
          </div>

          ${isDone ? `<div style="text-align:center;font-size:22px;font-weight:700;color:${isChamp ? "#10b981" : "#f43f5e"}">
                  ${isChamp ? `\u{1F3C6} ${t(lang, "champion")}` : t(lang, "eliminated")}
                </div>` : ""}

          <div class="bracket-grid">
            <div style="display:flex;flex-direction:column;gap:12px">
              <div class="section-label">${t(lang, "semifinals")}</div>
              ${renderMatchBox(tr.semis[0])}
              ${renderMatchBox(tr.semis[1])}
            </div>
            <div>
              <div class="section-label">${t(lang, "finalRound")}</div>
              ${tr.final ? renderMatchBox(tr.final) : `<div class="bracket-match"><div class="bracket-row"><span>TBD</span><span>-</span></div><div class="bracket-row"><span>TBD</span><span>-</span></div></div>`}
            </div>
          </div>

          <div class="modal-actions">
            ${isDone ? `<button class="nx-btn nx-btn-primary" id="btn-tr-new">${t(lang, "newTournament")}</button>` : `<button class="nx-btn nx-btn-primary" id="btn-tr-play">${t(lang, "startMatch")}</button>`}
          </div>
        </div>
      </div>
    `;
    document.getElementById("btn-tr-back").addEventListener("click", () => {
      this.clickSfx();
      this.engine.setScreen("title");
    });
    document.getElementById("btn-tr-play")?.addEventListener("click", () => {
      this.clickSfx();
      this.engine.playNextTournamentMatch();
    });
    document.getElementById("btn-tr-new")?.addEventListener("click", () => {
      this.clickSfx();
      this.engine.startNewTournament(this.engine.matchSettings.homeTeamId);
    });
  }
  renderPauseModal() {
    const lang = this.engine.userSettings.language;
    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card modal-card-sm">
          <div class="modal-header">
            <div class="modal-title">${t(lang, "paused")}</div>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px">
            <button class="nx-btn nx-btn-primary" id="btn-pause-resume">${t(lang, "resume")}</button>
            <button class="nx-btn" id="btn-pause-restart">${t(lang, "restart")}</button>
            <button class="nx-btn" id="btn-pause-settings">${t(lang, "settings")}</button>
            <button class="nx-btn" id="btn-pause-menu">${t(lang, "mainMenu")}</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById("btn-pause-resume").addEventListener("click", () => {
      this.clickSfx();
      this.engine.resume();
    });
    document.getElementById("btn-pause-restart").addEventListener("click", () => {
      this.clickSfx();
      this.engine.restartMatch();
    });
    document.getElementById("btn-pause-settings").addEventListener("click", () => {
      this.clickSfx();
      this.engine.setScreen("settings");
    });
    document.getElementById("btn-pause-menu").addEventListener("click", () => {
      this.clickSfx();
      this.engine.setScreen("title");
    });
  }
  renderResultsModal() {
    const lang = this.engine.userSettings.language;
    const s = this.engine.stats;
    const home = getTeamById(this.engine.matchSettings.homeTeamId);
    const away = getTeamById(this.engine.matchSettings.awayTeamId);
    const totalPoss = Math.max(0.01, s.homePossessionTime + s.awayPossessionTime);
    const homePoss = Math.round(s.homePossessionTime / totalPoss * 100);
    const awayPoss = 100 - homePoss;
    const headline = s.homeGoals > s.awayGoals ? t(lang, "victory") : s.homeGoals < s.awayGoals ? t(lang, "defeat") : t(lang, "draw");
    const headColor = s.homeGoals > s.awayGoals ? "#10b981" : s.homeGoals < s.awayGoals ? "#f43f5e" : "#f59e0b";
    const isTournament = this.engine.matchSettings.mode === "tournament";
    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card modal-card-sm">
          <div class="modal-header">
            <div class="modal-title">${t(lang, "matchResults")}</div>
            <div style="font-weight:700;color:${headColor};letter-spacing:0.08em">${headline}</div>
          </div>

          <div style="display:flex;justify-content:space-around;align-items:center;padding:8px 0;font-size:26px;font-weight:700">
            <span>${home.shortName}</span>
            <span style="color:var(--accent-red)">${s.homeGoals} \u2014 ${s.awayGoals}</span>
            <span>${away.shortName}</span>
          </div>

          <div class="stats-table">
            <div class="stat-row"><span>${s.homeShots}</span><span class="stat-label">${t(lang, "shots")}</span><span>${s.awayShots}</span></div>
            <div class="stat-row"><span>${s.homePasses}</span><span class="stat-label">${t(lang, "passes")}</span><span>${s.awayPasses}</span></div>
            <div class="stat-row"><span>${s.homeTackles}</span><span class="stat-label">${t(lang, "tackles")}</span><span>${s.awayTackles}</span></div>
            <div class="stat-row"><span>${homePoss}%</span><span class="stat-label">${t(lang, "possession")}</span><span>${awayPoss}%</span></div>
          </div>

          <div class="modal-actions">
            <button class="nx-btn" id="btn-res-menu">${t(lang, "mainMenu")}</button>
            ${isTournament ? `<button class="nx-btn nx-btn-primary" id="btn-res-tr">${t(lang, "nextMatch")}</button>` : `<button class="nx-btn nx-btn-primary" id="btn-res-rematch">${t(lang, "rematch")}</button>`}
          </div>
        </div>
      </div>
    `;
    document.getElementById("btn-res-menu").addEventListener("click", () => {
      this.clickSfx();
      this.engine.setScreen("title");
    });
    document.getElementById("btn-res-rematch")?.addEventListener("click", () => {
      this.clickSfx();
      this.engine.restartMatch();
    });
    document.getElementById("btn-res-tr")?.addEventListener("click", () => {
      this.clickSfx();
      this.engine.setScreen("tournament");
    });
  }
  renderSettingsModal() {
    const lang = this.engine.userSettings.language;
    const us = this.engine.userSettings;
    this.modalContainer.innerHTML = `
      <div class="modal-backdrop">
        <div class="nx-panel modal-card">
          <div class="modal-header">
            <div class="modal-title">${t(lang, "settingsTitle")}</div>
            <button class="nx-btn nx-btn-sm" id="btn-set-back">${t(lang, "back")}</button>
          </div>

          <div class="setup-grid">
            <div style="display:flex;flex-direction:column;gap:14px">
              <div class="settings-row">
                <div class="section-label">${t(lang, "graphicsQuality")}</div>
                <div class="pill-group">
                  ${["low", "medium", "high"].map(
      (q) => `<button class="pill-btn ${us.graphics === q ? "active" : ""}" data-gfx="${q}">${t(lang, q)}</button>`
    ).join("")}
                </div>
              </div>

              <div class="settings-row">
                <div class="section-label">${t(lang, "languageLabel")}</div>
                <div class="pill-group">
                  <button class="pill-btn ${us.language === "en" ? "active" : ""}" data-lang="en">ENGLISH</button>
                  <button class="pill-btn ${us.language === "fa" ? "active" : ""}" data-lang="fa">\u0641\u0627\u0631\u0633\u06CC</button>
                </div>
              </div>
            </div>

            <div style="display:flex;flex-direction:column;gap:14px">
              <div class="settings-row">
                <div class="section-label">${t(lang, "musicVolume")} (${Math.round(us.musicVolume * 100)}%)</div>
                <input class="range-input" id="rng-music" type="range" min="0" max="100" value="${Math.round(us.musicVolume * 100)}" />
              </div>
              <div class="settings-row">
                <div class="section-label">${t(lang, "sfxVolume")} (${Math.round(us.sfxVolume * 100)}%)</div>
                <input class="range-input" id="rng-sfx" type="range" min="0" max="100" value="${Math.round(us.sfxVolume * 100)}" />
              </div>
            </div>
          </div>

          <div>
            <div class="section-label">${t(lang, "controlsTitle")}</div>
            <div class="controls-list">
              <div>${t(lang, "ctrlMove")}</div>
              <div>${t(lang, "ctrlShoot")}</div>
              <div>${t(lang, "ctrlPass")}</div>
              <div>${t(lang, "ctrlSprint")}</div>
              <div>${t(lang, "ctrlSwitch")}</div>
              <div>${t(lang, "ctrlPause")}</div>
            </div>
          </div>
        </div>
      </div>
    `;
    document.getElementById("btn-set-back").addEventListener("click", () => {
      this.clickSfx();
      this.engine.setScreen(this.engine.previousScreen);
    });
    this.modalContainer.querySelectorAll("[data-gfx]").forEach((el) => {
      el.addEventListener("click", () => {
        this.clickSfx();
        this.engine.setGraphicsQuality(el.dataset.gfx);
        this.renderSettingsModal();
      });
    });
    this.modalContainer.querySelectorAll("[data-lang]").forEach((el) => {
      el.addEventListener("click", () => {
        this.clickSfx();
        this.engine.setLanguage(el.dataset.lang);
        this.renderSettingsModal();
      });
    });
    document.getElementById("rng-music").addEventListener("input", (e) => {
      const val = Number(e.target.value) / 100;
      this.engine.userSettings.musicVolume = val;
      this.engine.applyUserSettings(true);
    });
    document.getElementById("rng-sfx").addEventListener("input", (e) => {
      const val = Number(e.target.value) / 100;
      this.engine.userSettings.sfxVolume = val;
      this.engine.applyUserSettings(true);
    });
  }
  updateHud() {
    const ms = this.engine.matchSettings;
    const home = getTeamById(ms.homeTeamId);
    const away = getTeamById(ms.awayTeamId);
    const lang = this.engine.userSettings.language;
    this.sbHomeColor.style.background = ms.customHomePrimary ?? home.primaryColor;
    this.sbAwayColor.style.background = away.primaryColor;
    this.sbHomeName.textContent = home.shortName;
    this.sbAwayName.textContent = ms.mode === "training" ? t(lang, "training") : away.shortName;
    this.sbHomeScore.textContent = String(this.engine.stats.homeGoals);
    this.sbAwayScore.textContent = String(this.engine.stats.awayGoals);
    if (ms.mode === "training") {
      this.sbClock.textContent = "\u221E";
    } else {
      const sec = Math.ceil(this.engine.timeRemaining);
      const m = Math.floor(sec / 60);
      const r = sec % 60;
      this.sbClock.textContent = `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
    }
    const controlled = this.engine.players.find((p) => p.isControlled);
    if (controlled) {
      this.playerNameEl.textContent = controlled.name;
      this.playerNumEl.textContent = `#${controlled.number}`;
      this.staminaFillEl.style.width = `${Math.round(controlled.stamina)}%`;
      const showPower = controlled.shootCharge > 0.02;
      this.powerTrackEl.classList.toggle("hidden", !showPower);
      if (showPower) {
        this.powerFillEl.style.width = `${Math.round(controlled.shootCharge * 100)}%`;
      }
    }
  }
};

// src/main.ts
async function bootstrap() {
  const canvas = document.getElementById("game-canvas");
  const gate = document.getElementById("loading-gate");
  const renderer = new ArenaRenderer(canvas);
  const input = new InputManager();
  const audio = new AudioController();
  let ui = null;
  const engine = new MatchEngine(renderer, input, audio, {
    onScreenChange: (screen) => ui?.onScreenChange(screen),
    onHudTick: () => ui?.updateHud(),
    onGoalScored: (side, scorer) => ui?.onGoalScored(side, scorer),
    onSettingsChanged: () => ui?.renderAll(),
    onPhaseChange: (phase) => ui?.onPhaseChange(phase)
  });
  if (document.fonts?.ready) {
    await document.fonts.ready.catch(() => {
    });
  }
  ui = new UIManager(engine);
  await engine.init();
  gate.dataset.gate = "ready";
  gate.classList.add("hidden");
}
bootstrap().catch((err) => {
  console.error("NEXUS FOOTBALL boot error:", err);
  const gate = document.getElementById("loading-gate");
  if (gate) {
    gate.dataset.gate = "error";
    gate.classList.remove("hidden");
    gate.innerHTML = "";
    const title = document.createElement("div");
    title.className = "title-logo";
    title.textContent = "NEXUS FOOTBALL";
    const message = document.createElement("p");
    message.style.cssText = "max-width:min(90vw,540px);margin:18px auto;color:#fca5a5;text-align:center;line-height:1.65;font:500 14px system-ui";
    message.textContent = err instanceof Error ? err.message : String(err || "Unknown startup error");
    const retry = document.createElement("button");
    retry.textContent = "RELOAD GAME";
    retry.style.cssText = "padding:12px 24px;border:0;border-radius:10px;background:#2563eb;color:white;font-weight:700";
    retry.onclick = () => window.location.reload();
    gate.append(title, message, retry);
  }
});
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vLi4vb3B0L3BpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybS50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvLnRzIiwgIi4uL3NyYy9hdWRpby9BdWRpb0NvbnRyb2xsZXIudHMiLCAiLi4vc3JjL2NvcmUvTWF0Y2hFbmdpbmUudHMiLCAiLi4vc3JjL2NvcmUvY29uc3RhbnRzLnRzIiwgIi4uL3NyYy9waHlzaWNzL0Z1dHNhbFBoeXNpY3MudHMiLCAiLi4vc3JjL2FpL0Z1dHNhbEFJLnRzIiwgIi4uL3NyYy9jb3JlL3RlYW1zLnRzIiwgIi4uL3NyYy9pbnB1dC9JbnB1dE1hbmFnZXIudHMiLCAiLi4vc3JjL3JlbmRlcmluZy9BcmVuYVJlbmRlcmVyLnRzIiwgIi4uL3NyYy9yZW5kZXJpbmcvc2hhZGVyV2FybXVwLnRzIiwgIi4uL3NyYy9pMThuL3RyYW5zbGF0aW9ucy50cyIsICIuLi9zcmMvdWkvVUlNYW5hZ2VyLnRzIiwgIi4uL3NyYy9tYWluLnRzIl0sCiAgInNvdXJjZXNDb250ZW50IjogWyIvKipcbiAqIEBmaWxlb3ZlcnZpZXcgUGxhdGZvcm0gc3RvcmFnZSwgYXV0by1zYXZlLCBhbmQgdG91Y2gtZ2FtZXBhZCBoZWxwZXJzIGZvclxuICogUGlsbG93Zm9ydCBXZWIgZ2FtZXMuXG4gKlxuICogV3JhcHMgYHdpbmRvdy5waWxsb3dmb3J0Py5zdG9yYWdlYCAod2l0aCBhIHNhZmUgYGxvY2FsU3RvcmFnZWAgZmFsbGJhY2sgZm9yXG4gKiBsb2NhbCBwbGF5dGVzdHMgYW5kIHN0YW5kYWxvbmUgcHJldmlld3MpIGFuZCBgd2luZG93LnBpbGxvd2ZvcnQ/LmdhbWVwYWRgXG4gKiBzbyBnYW1lcyBkbyBub3QgbmVlZCB0byByZS1pbXBsZW1lbnQgcGVyc2lzdGVuY2UgcGx1bWJpbmcgb3IgcmVhZCBTREsgYC5kLnRzYFxuICogZmlsZXMgb24gZXZlcnkgYnVpbGQuXG4gKi9cblxuLyoqIEEgdG91Y2gtZ2FtZXBhZCBidXR0b24gc3BlYyBtYXRjaGluZyBgcGlsbG93Zm9ydC9nYW1lcGFkLmQudHNgLiAqL1xuZXhwb3J0IHR5cGUgR2FtZXBhZEJ1dHRvbiA9IHRydWUgfCBzdHJpbmcgfCB7bGFiZWw6IHN0cmluZzsga2V5OiBzdHJpbmd9O1xuXG4vKiogVG91Y2gtZ2FtZXBhZCBjb250cm9sIGxheW91dCBtYXRjaGluZyBgcGlsbG93Zm9ydC9nYW1lcGFkLmQudHNgLiAqL1xuZXhwb3J0IGludGVyZmFjZSBHYW1lcGFkQ29udHJvbHMge1xuICBkcGFkPzogdHJ1ZSB8ICdhcnJvd3MnIHwgJ3dhc2QnO1xuICBhPzogR2FtZXBhZEJ1dHRvbjtcbiAgYj86IEdhbWVwYWRCdXR0b247XG4gIHg/OiBHYW1lcGFkQnV0dG9uO1xuICB5PzogR2FtZXBhZEJ1dHRvbjtcbiAgbG9vaz86IChkeDogbnVtYmVyLCBkeTogbnVtYmVyKSA9PiB2b2lkO1xuICB6b29tPzogdHJ1ZTtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHJlZ2lzdGVyQXV0b1NhdmUoKSwgbWF0Y2hpbmcgYHBpbGxvd2ZvcnQvc3RvcmFnZS5kLnRzYC4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXV0b1NhdmVPcHRpb25zIHtcbiAgLyoqIFBlcmlvZGljIHNhdmUgaW50ZXJ2YWwgaW4gbXMgKGRlZmF1bHQgMTAwMDAsIG1pbiAxMDAwOyAwIGRpc2FibGVzKS4gKi9cbiAgaW50ZXJ2YWxNcz86IG51bWJlcjtcbiAgLyoqIFdoZW4gc2V0LCBwZXJzaXN0cyB0aGUgY2FsbGJhY2sncyByZXR1cm4gdmFsdWUgdW5kZXIgdGhpcyBzaW5nbGUga2V5LiAqL1xuICBrZXk/OiBzdHJpbmc7XG59XG5cbi8qKiBDYWxsYmFjayBwYXNzZWQgdG8gcmVnaXN0ZXJBdXRvU2F2ZSgpLiAqL1xuZXhwb3J0IHR5cGUgQXV0b1NhdmVDYWxsYmFjayA9IChcbiAgcmVhc29uOiBzdHJpbmcsXG4pID0+XG4gIHwgUmVjb3JkPHN0cmluZywgdW5rbm93bj5cbiAgfCB1bmtub3duXG4gIHwgdm9pZFxuICB8IFByb21pc2U8UmVjb3JkPHN0cmluZywgdW5rbm93bj4gfCB1bmtub3duIHwgdm9pZD47XG5cbmludGVyZmFjZSBQaWxsb3dmb3J0U3RvcmFnZSB7XG4gIGdldDxUID0gdW5rbm93bj4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZT86IFQpOiBQcm9taXNlPFQgfCBudWxsPjtcbiAgc2V0PFQ+KGtleTogc3RyaW5nLCB2YWx1ZTogVCk6IFByb21pc2U8VD47XG4gIGRlbGV0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8dm9pZD47XG4gIG9uQXV0b1NhdmUoY2FsbGJhY2s6IEF1dG9TYXZlQ2FsbGJhY2ssIG9wdGlvbnM/OiBBdXRvU2F2ZU9wdGlvbnMpOiAoKSA9PiB2b2lkO1xufVxuXG5pbnRlcmZhY2UgUGlsbG93Zm9ydEdsb2JhbCB7XG4gIHN0b3JhZ2U/OiBQaWxsb3dmb3J0U3RvcmFnZTtcbiAgZ2FtZXBhZD86IHtcbiAgICBzZXRDb250cm9scyhjb250cm9sczogR2FtZXBhZENvbnRyb2xzIHwgbnVsbCk6IHZvaWQ7XG4gIH07XG59XG5cbi8qKlxuICogTWF4IHRpbWUgKG1zKSB0byB3YWl0IGZvciB0aGUgcGFyZW50LWZyYW1lIHN0b3JhZ2UgYnJpZGdlIGJlZm9yZSBmYWxsaW5nIGJhY2tcbiAqIHRvIGBsb2NhbFN0b3JhZ2VgLiBQcmV2ZW50cyAxNXMgZnJlZXplcyB3aGVuIGEgZ2FtZSBpcyBlbWJlZGRlZCBpbiBhbiBpZnJhbWVcbiAqIHdpdGhvdXQgUGlsbG93Zm9ydCdzIHN0b3JhZ2UgaG9zdCAoZS5nLiBaaXBsaW5lIFN4UyBvciBDcm93ZFBpeCkuXG4gKi9cbmNvbnN0IEhPU1RfU1RPUkFHRV9USU1FT1VUX01TID0gMjAwMDtcblxuLyoqIFN0b3JhZ2UgaW5zdGFuY2VzIHRoYXQgdGltZWQgb3V0IHdpdGggbm8gaG9zdCByZXNwb25kZXIgKGNpcmN1aXQgYnJlYWtlcikuICovXG5jb25zdCB0aW1lZE91dFN0b3JhZ2VzID0gbmV3IFdlYWtTZXQ8UGlsbG93Zm9ydFN0b3JhZ2U+KCk7XG5cbmZ1bmN0aW9uIGdldFBpbGxvd2ZvcnQoKTogUGlsbG93Zm9ydEdsb2JhbCB8IHVuZGVmaW5lZCB7XG4gIHJldHVybiAoZ2xvYmFsVGhpcyBhcyB7cGlsbG93Zm9ydD86IFBpbGxvd2ZvcnRHbG9iYWx9KS5waWxsb3dmb3J0O1xufVxuXG5mdW5jdGlvbiBjYWxsSG9zdFN0b3JhZ2U8VD4oXG4gIHN0b3JhZ2U6IFBpbGxvd2ZvcnRTdG9yYWdlLFxuICBmbjogKCkgPT4gUHJvbWlzZTxUPixcbik6IFByb21pc2U8VD4ge1xuICBpZiAodGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICByZXR1cm4gUHJvbWlzZS5yZWplY3QobmV3IEVycm9yKCdIb3N0IHN0b3JhZ2UgdGltZWQgb3V0JykpO1xuICB9XG4gIHJldHVybiBuZXcgUHJvbWlzZTxUPigocmVzb2x2ZSwgcmVqZWN0KSA9PiB7XG4gICAgbGV0IHNldHRsZWQgPSBmYWxzZTtcbiAgICBjb25zdCB0aW1lciA9IHNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgaWYgKHNldHRsZWQpIHJldHVybjtcbiAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgdGltZWRPdXRTdG9yYWdlcy5hZGQoc3RvcmFnZSk7XG4gICAgICBjb25zb2xlLndhcm4oXG4gICAgICAgICdbd2ViLWtpdF0gaG9zdCBzdG9yYWdlIHRpbWVkIG91dDsgZmFsbGluZyBiYWNrIHRvIGxvY2FsU3RvcmFnZSBmb3IgdGhpcyBzZXNzaW9uLicsXG4gICAgICApO1xuICAgICAgcmVqZWN0KG5ldyBFcnJvcignSG9zdCBzdG9yYWdlIHRpbWVkIG91dCcpKTtcbiAgICB9LCBIT1NUX1NUT1JBR0VfVElNRU9VVF9NUyk7XG5cbiAgICBQcm9taXNlLnJlc29sdmUoKVxuICAgICAgLnRoZW4oZm4pXG4gICAgICAudGhlbihcbiAgICAgICAgKHZhbHVlKSA9PiB7XG4gICAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgICBpZiAoIXNldHRsZWQpIHtcbiAgICAgICAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgICAgICAgcmVzb2x2ZSh2YWx1ZSk7XG4gICAgICAgICAgfVxuICAgICAgICB9LFxuICAgICAgICAoZXJyKSA9PiB7XG4gICAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgICBpZiAoIXNldHRsZWQpIHtcbiAgICAgICAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgICAgICAgcmVqZWN0KGVycik7XG4gICAgICAgICAgfVxuICAgICAgICB9LFxuICAgICAgKTtcbiAgfSk7XG59XG5cbmZ1bmN0aW9uIHJlYWRMb2NhbFN0b3JhZ2U8VD4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZTogVCk6IFQge1xuICB0cnkge1xuICAgIGNvbnN0IHJhdyA9IGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5nZXRJdGVtKGtleSk7XG4gICAgaWYgKHJhdyA9PT0gbnVsbCB8fCByYXcgPT09IHVuZGVmaW5lZCkgcmV0dXJuIGRlZmF1bHRWYWx1ZTtcbiAgICByZXR1cm4gSlNPTi5wYXJzZShyYXcpIGFzIFQ7XG4gIH0gY2F0Y2gge1xuICAgIHJldHVybiBkZWZhdWx0VmFsdWU7XG4gIH1cbn1cblxuZnVuY3Rpb24gd3JpdGVMb2NhbFN0b3JhZ2Uoa2V5OiBzdHJpbmcsIHZhbHVlOiB1bmtub3duKTogdm9pZCB7XG4gIHRyeSB7XG4gICAgaWYgKHZhbHVlID09PSB1bmRlZmluZWQpIHtcbiAgICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5yZW1vdmVJdGVtKGtleSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGNvbnN0IHNlcmlhbGl6ZWQgPSBKU09OLnN0cmluZ2lmeSh2YWx1ZSk7XG4gICAgaWYgKHNlcmlhbGl6ZWQgIT09IHVuZGVmaW5lZCkge1xuICAgICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnNldEl0ZW0oa2V5LCBzZXJpYWxpemVkKTtcbiAgICB9XG4gIH0gY2F0Y2gge1xuICAgIC8vIE9wYXF1ZSBibG9iOiBpZnJhbWVzIGFuZCBxdW90YSBlcnJvcnMgdGhyb3c7IGlnbm9yZSBzYWZlbHkuXG4gIH1cbn1cblxuLyoqXG4gKiBSZWFkcyBwZXJzaXN0ZWQgSlNPTiBmb3IgYGtleWAsIGZhbGxpbmcgYmFjayB0byBgbG9jYWxTdG9yYWdlYCBhbmQgdGhlblxuICogYGRlZmF1bHRWYWx1ZWAgd2hlbiBtaXNzaW5nIG9yIHVucmVhZGFibGUuXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBsb2FkU3RhdGU8VD4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZTogVCk6IFByb21pc2U8VD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uZ2V0KSB7XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IHZhbHVlID0gYXdhaXQgY2FsbEhvc3RTdG9yYWdlKHN0b3JhZ2UsICgpID0+XG4gICAgICAgIHN0b3JhZ2UuZ2V0PFQ+KGtleSwgZGVmYXVsdFZhbHVlKSxcbiAgICAgICk7XG4gICAgICByZXR1cm4gdmFsdWUgPT09IG51bGwgfHwgdmFsdWUgPT09IHVuZGVmaW5lZCA/IGRlZmF1bHRWYWx1ZSA6IHZhbHVlO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgcmV0dXJuIHJlYWRMb2NhbFN0b3JhZ2Uoa2V5LCBkZWZhdWx0VmFsdWUpO1xufVxuXG4vKipcbiAqIFBlcnNpc3RzIEpTT04tc2VyaWFsaXphYmxlIGB2YWx1ZWAgdW5kZXIgYGtleWAgdmlhIHBsYXRmb3JtIHN0b3JhZ2UsIGZhbGxpbmdcbiAqIGJhY2sgdG8gYGxvY2FsU3RvcmFnZWAuIE5ldmVyIHRocm93cyBvbiBzdG9yYWdlIHVuYXZhaWxhYmlsaXR5LlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gc2F2ZVN0YXRlPFQ+KGtleTogc3RyaW5nLCB2YWx1ZTogVCk6IFByb21pc2U8VD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uc2V0KSB7XG4gICAgdHJ5IHtcbiAgICAgIHJldHVybiBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT4gc3RvcmFnZS5zZXQoa2V5LCB2YWx1ZSkpO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgd3JpdGVMb2NhbFN0b3JhZ2Uoa2V5LCB2YWx1ZSk7XG4gIHJldHVybiB2YWx1ZTtcbn1cblxuLyoqIERlbGV0ZXMgYGtleWAgZnJvbSBwbGF0Zm9ybSBzdG9yYWdlIChvciBgbG9jYWxTdG9yYWdlYCBmYWxsYmFjaykuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gZGVsZXRlU3RhdGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/LmRlbGV0ZSkge1xuICAgIHRyeSB7XG4gICAgICBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT4gc3RvcmFnZS5kZWxldGUoa2V5KSk7XG4gICAgICByZXR1cm47XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICB0cnkge1xuICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5yZW1vdmVJdGVtKGtleSk7XG4gIH0gY2F0Y2gge1xuICAgIC8vIElnbm9yZSBpbiBvcGFxdWUgaWZyYW1lcy5cbiAgfVxufVxuXG5mdW5jdGlvbiBtaXJyb3JBdXRvU2F2ZVRvTG9jYWxTdG9yYWdlKFxuICBkYXRhOiB1bmtub3duLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMsXG4pOiB2b2lkIHtcbiAgaWYgKGRhdGEgPT09IHVuZGVmaW5lZCB8fCBkYXRhID09PSBudWxsKSByZXR1cm47XG4gIGlmIChvcHRpb25zLmtleSkge1xuICAgIHdyaXRlTG9jYWxTdG9yYWdlKG9wdGlvbnMua2V5LCBkYXRhKTtcbiAgfSBlbHNlIGlmICh0eXBlb2YgZGF0YSA9PT0gJ29iamVjdCcgJiYgIUFycmF5LmlzQXJyYXkoZGF0YSkpIHtcbiAgICBmb3IgKGNvbnN0IFtrLCB2XSBvZiBPYmplY3QuZW50cmllcyhkYXRhIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+KSkge1xuICAgICAgaWYgKHYgIT09IHVuZGVmaW5lZCkgd3JpdGVMb2NhbFN0b3JhZ2Uoaywgdik7XG4gICAgfVxuICB9XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChcbiAgZGF0YTogdW5rbm93bixcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zLFxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGlmIChkYXRhID09PSB1bmRlZmluZWQgfHwgZGF0YSA9PT0gbnVsbCkgcmV0dXJuO1xuICBpZiAob3B0aW9ucy5rZXkpIHtcbiAgICBhd2FpdCBzYXZlU3RhdGUob3B0aW9ucy5rZXksIGRhdGEpO1xuICB9IGVsc2UgaWYgKHR5cGVvZiBkYXRhID09PSAnb2JqZWN0JyAmJiAhQXJyYXkuaXNBcnJheShkYXRhKSkge1xuICAgIGF3YWl0IFByb21pc2UuYWxsKFxuICAgICAgT2JqZWN0LmVudHJpZXMoZGF0YSBhcyBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPilcbiAgICAgICAgLmZpbHRlcigoWywgdl0pID0+IHYgIT09IHVuZGVmaW5lZClcbiAgICAgICAgLm1hcCgoW2ssIHZdKSA9PiBzYXZlU3RhdGUoaywgdikpLFxuICAgICk7XG4gIH1cbn1cblxuLyoqXG4gKiBSZWdpc3RlcnMgYW4gYXV0by1zYXZlIGNhbGxiYWNrIHVzaW5nIGBwaWxsb3dmb3J0LnN0b3JhZ2Uub25BdXRvU2F2ZWAgd2hlblxuICogYXZhaWxhYmxlLCBvciBmYWxscyBiYWNrIHRvIGB2aXNpYmlsaXR5Y2hhbmdlYCwgYHBhZ2VoaWRlYCwgYW5kIGEgcGVyaW9kaWNcbiAqIHRpbWVyIHdyaXRpbmcgdGhyb3VnaCBgc2F2ZVN0YXRlYC4gUmV0dXJucyBgdW5zdWJzY3JpYmUoKWAuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZWdpc3RlckF1dG9TYXZlKFxuICBjYWxsYmFjazogQXV0b1NhdmVDYWxsYmFjayxcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zID0ge30sXG4pOiAoKSA9PiB2b2lkIHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/Lm9uQXV0b1NhdmUgJiYgIXRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgcmV0dXJuIHN0b3JhZ2Uub25BdXRvU2F2ZShhc3luYyAocmVhc29uKSA9PiB7XG4gICAgICBjb25zdCBkYXRhID0gYXdhaXQgY2FsbGJhY2socmVhc29uKTtcbiAgICAgIGlmICh0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgICAgICBhd2FpdCBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoZGF0YSwgb3B0aW9ucyk7XG4gICAgICAgIHJldHVybiB1bmRlZmluZWQ7XG4gICAgICB9XG4gICAgICAvLyBNaXJyb3IgdG8gbG9jYWxTdG9yYWdlIChjYXVnaHQgbm8tb3AgaW4gcmVhbCBQaWxsb3dmb3J0IGdhbWUgaWZyYW1lcylcbiAgICAgIC8vIHNvIGhvc3RsZXNzIGlmcmFtZXMgc3RpbGwgcGVyc2lzdCBpZiBubyBlYXJsaWVyIHJlYWQgdGltZWQgb3V0LCB3aGlsZVxuICAgICAgLy8gcmV0dXJuaW5nIGBkYXRhYCBwcmVzZXJ2ZXMgc3RvcmFnZS5qcydzIHNldEJhdGNoICsgZmx1c2hJbW1lZGlhdGUuXG4gICAgICBtaXJyb3JBdXRvU2F2ZVRvTG9jYWxTdG9yYWdlKGRhdGEsIG9wdGlvbnMpO1xuICAgICAgcmV0dXJuIGRhdGE7XG4gICAgfSwgb3B0aW9ucyk7XG4gIH1cblxuICBsZXQgZGlzcG9zZWQgPSBmYWxzZTtcbiAgY29uc3QgcnVuID0gYXN5bmMgKHJlYXNvbjogc3RyaW5nKSA9PiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCBjYWxsYmFjayhyZWFzb24pO1xuICAgICAgYXdhaXQgcGVyc2lzdEF1dG9TYXZlUmVzdWx0KGRhdGEsIG9wdGlvbnMpO1xuICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICBjb25zb2xlLmVycm9yKCdbd2ViLWtpdF0gYXV0by1zYXZlOicsIGVycm9yKTtcbiAgICB9XG4gIH07XG5cbiAgY29uc3QgYWJvcnQgPSBuZXcgQWJvcnRDb250cm9sbGVyKCk7XG4gIGNvbnN0IGxpc3RlbmVyT3B0cyA9IHtzaWduYWw6IGFib3J0LnNpZ25hbH07XG4gIGNvbnN0IGRvYyA9IChnbG9iYWxUaGlzIGFzIHtkb2N1bWVudD86IERvY3VtZW50fSkuZG9jdW1lbnQ7XG4gIGNvbnN0IHdpbiA9IChnbG9iYWxUaGlzIGFzIHt3aW5kb3c/OiBXaW5kb3d9KS53aW5kb3c7XG4gIGRvYz8uYWRkRXZlbnRMaXN0ZW5lcihcbiAgICAndmlzaWJpbGl0eWNoYW5nZScsXG4gICAgKCkgPT4ge1xuICAgICAgaWYgKGRvYz8udmlzaWJpbGl0eVN0YXRlID09PSAnaGlkZGVuJykgdm9pZCBydW4oJ3Zpc2liaWxpdHljaGFuZ2UnKTtcbiAgICB9LFxuICAgIGxpc3RlbmVyT3B0cyxcbiAgKTtcbiAgd2luPy5hZGRFdmVudExpc3RlbmVyKCdwYWdlaGlkZScsICgpID0+IHZvaWQgcnVuKCdwYWdlaGlkZScpLCBsaXN0ZW5lck9wdHMpO1xuXG4gIGNvbnN0IHJhd0ludGVydmFsID0gb3B0aW9ucy5pbnRlcnZhbE1zID8/IDEwMDAwO1xuICBsZXQgdGltZXI6IFJldHVyblR5cGU8dHlwZW9mIHNldEludGVydmFsPiB8IG51bGwgPSBudWxsO1xuICBpZiAoTnVtYmVyLmlzRmluaXRlKHJhd0ludGVydmFsKSAmJiByYXdJbnRlcnZhbCA+IDApIHtcbiAgICBjb25zdCBjbGFtcGVkTXMgPSBNYXRoLm1heCgxMDAwLCByYXdJbnRlcnZhbCk7XG4gICAgdGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB2b2lkIHJ1bignaW50ZXJ2YWwnKSwgY2xhbXBlZE1zKTtcbiAgfVxuXG4gIHJldHVybiAoKSA9PiB7XG4gICAgZGlzcG9zZWQgPSB0cnVlO1xuICAgIGFib3J0LmFib3J0KCk7XG4gICAgaWYgKHRpbWVyICE9PSBudWxsKSBjbGVhckludGVydmFsKHRpbWVyKTtcbiAgfTtcbn1cblxuLyoqXG4gKiBTaG93cyBvciB1cGRhdGVzIHRvdWNoIGNvbnRyb2xzIG9uIHBob25lcywgb3IgaGlkZXMgdGhlbSB3aGVuIGBudWxsYC5cbiAqIFNhZmUgbm8tb3Agd2hlbiB0aGUgdG91Y2gtZ2FtZXBhZCBzY3JpcHQgaXMgbm90IGxvYWRlZC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHNldFRvdWNoQ29udHJvbHMoY29udHJvbHM6IEdhbWVwYWRDb250cm9scyB8IG51bGwpOiB2b2lkIHtcbiAgdHJ5IHtcbiAgICAoXG4gICAgICBnbG9iYWxUaGlzIGFzIHtwaWxsb3dmb3J0PzogUGlsbG93Zm9ydEdsb2JhbH1cbiAgICApLnBpbGxvd2ZvcnQ/LmdhbWVwYWQ/LnNldENvbnRyb2xzKGNvbnRyb2xzKTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gSWdub3JlIGlmIHRvdWNoLWdhbWVwYWQgaG9zdCBzY3JpcHQgaXMgdW5hdmFpbGFibGUuXG4gIH1cbn1cbiIsICIvKipcbiAqIEBmaWxlb3ZlcnZpZXcgRW5naW5lLWFnbm9zdGljIFdlYiBBdWRpbyBwbHVtYmluZyBmb3IgUGlsbG93Zm9ydCBXZWIgZ2FtZXMuXG4gKlxuICogSGFuZGxlcyBmaXJzdC1nZXN0dXJlIEF1ZGlvQ29udGV4dCB1bmxvY2ssIGlmcmFtZS1zYWZlIGBmZXRjaChzdHJpbmcpYCBhdWRpb1xuICogbG9hZGluZywgbG9vcGluZyBCR00gd2l0aCBjcm9zc2ZhZGUvc3RvcCwgcmF0ZS1saW1pdGVkIG9uZS1zaG90IFNGWCwgdm9sdW1lXG4gKiBidXNlcywgYW5kIG9wdGlvbmFsIG11dGUgcGVyc2lzdGVuY2UuIENvbnRhaW5zIG5vIHByZXNldCBzb3VuZHM7IGV4cG9zZXNcbiAqIGBjb250ZXh0YCBhbmQgYHNmeEdhaW5gL2BiZ21HYWluYCBzbyBnYW1lcyB3aXRoIGN1c3RvbSBXZWIgQXVkaW8gc3ludGhzIGNhblxuICogY29ubmVjdCBpbnRvIHRoZSBzYW1lIHVubG9ja2VkLCBtdXRlLWF3YXJlIGJ1cy5cbiAqL1xuXG5pbXBvcnQge2xvYWRTdGF0ZSwgc2F2ZVN0YXRlfSBmcm9tICdAcGlsbG93Zm9ydC93ZWIta2l0L3BsYXRmb3JtJztcblxuLyoqIE9wdGlvbnMgZm9yIGNyZWF0ZUF1ZGlvKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1ZGlvT3B0aW9ucyB7XG4gIC8qKiBJbml0aWFsIEJHTSBidXMgZ2FpbiBpbiBbMCwgMV0uIERlZmF1bHQgMC41LiAqL1xuICBiZ21Wb2x1bWU/OiBudW1iZXI7XG4gIC8qKiBJbml0aWFsIFNGWCBidXMgZ2FpbiBpbiBbMCwgMV0uIERlZmF1bHQgMC44LiAqL1xuICBzZnhWb2x1bWU/OiBudW1iZXI7XG4gIC8qKiBJbml0aWFsIG11dGUgc3RhdGUgKG92ZXJyaWRkZW4gaWYgYG11dGVTdG9yYWdlS2V5YCBoYXMgYSBzYXZlZCB2YWx1ZSkuICovXG4gIG11dGVkPzogYm9vbGVhbjtcbiAgLyoqIFdoZW4gc2V0LCBsb2FkcyBhbmQgcGVyc2lzdHMgdGhlIG11dGUgYm9vbGVhbiB1bmRlciB0aGlzIHN0b3JhZ2Uga2V5LiAqL1xuICBtdXRlU3RvcmFnZUtleT86IHN0cmluZztcbiAgLyoqIERlZmF1bHQgbWluaW11bSBtcyBiZXR3ZWVuIGlkZW50aWNhbCBTRlggcGxheXMuIERlZmF1bHQgNDAuICovXG4gIGRlZmF1bHRTZnhNaW5HYXBNcz86IG51bWJlcjtcbiAgLyoqIFRlc3QgaG9vayBmb3Igc3VwcGx5aW5nIGEgZmFrZSBBdWRpb0NvbnRleHQuICovXG4gIGNyZWF0ZUNvbnRleHQ/OiAoKSA9PiBBdWRpb0NvbnRleHQ7XG4gIC8qKiBUZXN0IGhvb2sgZm9yIHRoZSBtb25vdG9uaWMgY2xvY2sgKG1zKS4gRGVmYXVsdHMgdG8gYHBlcmZvcm1hbmNlLm5vd2AuICovXG4gIG5vdz86ICgpID0+IG51bWJlcjtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHBsYXlCZ20oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQmdtUGxheU9wdGlvbnMge1xuICBsb29wPzogYm9vbGVhbjtcbiAgLyoqIFBlci10cmFjayBnYWluIG11bHRpcGxpZXIgaW4gWzAsIDFdLiBEZWZhdWx0IDEuICovXG4gIHZvbHVtZT86IG51bWJlcjtcbiAgLyoqIE9wdGlvbmFsIGZhZGUtaW4vb3V0IGR1cmF0aW9uIGluIG1zLiBEZWZhdWx0IDAuICovXG4gIGZhZGVNcz86IG51bWJlcjtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHBsYXlTZngoKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgU2Z4UGxheU9wdGlvbnMge1xuICAvKiogUGVyLXBsYXkgZ2FpbiBtdWx0aXBsaWVyIGluIFswLCAxXS4gRGVmYXVsdCAxLiAqL1xuICB2b2x1bWU/OiBudW1iZXI7XG4gIC8qKiBCYXNlIHBsYXliYWNrIHJhdGUuIERlZmF1bHQgMS4gKi9cbiAgcmF0ZT86IG51bWJlcjtcbiAgLyoqIFJhbmRvbSBcdTAwQjEgcGxheWJhY2sgcmF0ZSBzcHJlYWQgKGUuZy4gMC4wOCBcdTIxOTIgW3JhdGUtMC4wOCwgcmF0ZSswLjA4XSkuICovXG4gIGppdHRlcj86IG51bWJlcjtcbiAgLyoqIE1pbmltdW0gbXMgYmV0d2VlbiBwbGF5cyBvZiB0aGUgc2FtZSBrZXkuIERlZmF1bHRzIHRvIGBkZWZhdWx0U2Z4TWluR2FwTXNgLiAqL1xuICBtaW5HYXBNcz86IG51bWJlcjtcbn1cblxuLyoqIEhhbmRsZSByZXR1cm5lZCBieSBjcmVhdGVBdWRpbygpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdWRpb01hbmFnZXIge1xuICAvKiogVW5sb2NrZWQgQXVkaW9Db250ZXh0IChudWxsIGJlZm9yZSBmaXJzdCB1bmxvY2sgb3Igd2hlbiB1bnN1cHBvcnRlZCkuICovXG4gIHJlYWRvbmx5IGNvbnRleHQ6IEF1ZGlvQ29udGV4dCB8IG51bGw7XG4gIC8qKiBCR00gZ2FpbiBidXMgZm9yIGN1c3RvbSByb3V0aW5nLiAqL1xuICByZWFkb25seSBiZ21HYWluOiBHYWluTm9kZSB8IG51bGw7XG4gIC8qKiBTRlggZ2FpbiBidXMgZm9yIGN1c3RvbSBXZWIgQXVkaW8gc3ludGhzLiAqL1xuICByZWFkb25seSBzZnhHYWluOiBHYWluTm9kZSB8IG51bGw7XG4gIC8qKiBMYXppbHkgY3JlYXRlcyBhbmQgcmVzdW1lcyB0aGUgQXVkaW9Db250ZXh0OyBzYWZlIHRvIGNhbGwgcmVwZWF0ZWRseS4gKi9cbiAgdW5sb2NrKCk6IFByb21pc2U8dm9pZD47XG4gIC8qKiBQcmVsb2FkcyBuYW1lZCBhdWRpbyBVUkxzIGluIHBhcmFsbGVsOyBuZXZlciByZWplY3RzIG9uIG1pc3NpbmcgZmlsZXMuICovXG4gIGxvYWQoXG4gICAgdHJhY2tzOiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmcgfCBVUkw+LFxuICApOiBQcm9taXNlPHtsb2FkZWQ6IHN0cmluZ1tdOyBmYWlsZWQ6IHN0cmluZ1tdfT47XG4gIC8qKiBQbGF5cyBhIHByZWxvYWRlZCBrZXkgb3IgVVJMIGFzIGxvb3BpbmcgQkdNLiAqL1xuICBwbGF5QmdtKGtleU9yVXJsOiBzdHJpbmcsIG9wdGlvbnM/OiBCZ21QbGF5T3B0aW9ucyk6IHZvaWQ7XG4gIC8qKiBTdG9wcyBhY3RpdmUgQkdNICh3aXRoIG9wdGlvbmFsIGZhZGUtb3V0IGluIG1zKS4gKi9cbiAgc3RvcEJnbShmYWRlTXM/OiBudW1iZXIpOiB2b2lkO1xuICAvKiogUGxheXMgYSBwcmVsb2FkZWQga2V5IG9yIFVSTCBhcyBhIG9uZS1zaG90IFNGWC4gKi9cbiAgcGxheVNmeChrZXlPclVybDogc3RyaW5nLCBvcHRpb25zPzogU2Z4UGxheU9wdGlvbnMpOiB2b2lkO1xuICBzZXRNdXRlZChtdXRlZDogYm9vbGVhbik6IHZvaWQ7XG4gIHRvZ2dsZU11dGUoKTogYm9vbGVhbjtcbiAgaXNNdXRlZCgpOiBib29sZWFuO1xuICBzZXRCZ21Wb2x1bWUodm9sdW1lOiBudW1iZXIpOiB2b2lkO1xuICBzZXRTZnhWb2x1bWUodm9sdW1lOiBudW1iZXIpOiB2b2lkO1xuICAvKiogU3RvcHMgYXVkaW8sIHJlbW92ZXMgZ2VzdHVyZSBsaXN0ZW5lcnMsIGFuZCBjbG9zZXMgdGhlIEF1ZGlvQ29udGV4dC4gKi9cbiAgZGlzcG9zZSgpOiB2b2lkO1xufVxuXG5mdW5jdGlvbiBjbGFtcDAxKHY6IG51bWJlcik6IG51bWJlciB7XG4gIHJldHVybiBOdW1iZXIuaXNGaW5pdGUodikgPyBNYXRoLm1pbigxLCBNYXRoLm1heCgwLCB2KSkgOiAwO1xufVxuXG5hc3luYyBmdW5jdGlvbiByZWFkU2F2ZWRNdXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTxib29sZWFuIHwgbnVsbD4ge1xuICBjb25zdCB2YWwgPSBhd2FpdCBsb2FkU3RhdGU8Ym9vbGVhbiB8IG51bGw+KGtleSwgbnVsbCk7XG4gIHJldHVybiB0eXBlb2YgdmFsID09PSAnYm9vbGVhbicgPyB2YWwgOiBudWxsO1xufVxuXG5mdW5jdGlvbiB3cml0ZVNhdmVkTXV0ZShrZXk6IHN0cmluZywgbXV0ZWQ6IGJvb2xlYW4pOiB2b2lkIHtcbiAgdm9pZCBzYXZlU3RhdGUoa2V5LCBtdXRlZCk7XG59XG5cbi8qKiBDcmVhdGVzIGFuIGVuZ2luZS1hZ25vc3RpYyBXZWIgQXVkaW8gbWFuYWdlciB3aXRoIGF1dG9tYXRpYyBnZXN0dXJlIHVubG9jay4gKi9cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVBdWRpbyhvcHRpb25zOiBBdWRpb09wdGlvbnMgPSB7fSk6IEF1ZGlvTWFuYWdlciB7XG4gIGxldCBiZ21Wb2x1bWUgPSBjbGFtcDAxKG9wdGlvbnMuYmdtVm9sdW1lID8/IDAuNSk7XG4gIGxldCBzZnhWb2x1bWUgPSBjbGFtcDAxKG9wdGlvbnMuc2Z4Vm9sdW1lID8/IDAuOCk7XG4gIGxldCBtdXRlZCA9IEJvb2xlYW4ob3B0aW9ucy5tdXRlZCA/PyBmYWxzZSk7XG4gIGNvbnN0IG11dGVTdG9yYWdlS2V5ID0gb3B0aW9ucy5tdXRlU3RvcmFnZUtleTtcbiAgY29uc3QgZGVmYXVsdFNmeE1pbkdhcE1zID0gTWF0aC5tYXgoMCwgb3B0aW9ucy5kZWZhdWx0U2Z4TWluR2FwTXMgPz8gNDApO1xuICBjb25zdCBub3cgPSBvcHRpb25zLm5vdyA/PyAoKCkgPT4gcGVyZm9ybWFuY2Uubm93KCkpO1xuXG4gIGxldCBjdHg6IEF1ZGlvQ29udGV4dCB8IG51bGwgPSBudWxsO1xuICBsZXQgbWFzdGVyR2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IGJnbUdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBzZnhHYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgZGlzcG9zZWQgPSBmYWxzZTtcbiAgbGV0IG11dGVFeHBsaWNpdGx5U2V0ID0gZmFsc2U7XG5cbiAgY29uc3QgcmF3Qnl0ZXMgPSBuZXcgTWFwPHN0cmluZywgQXJyYXlCdWZmZXI+KCk7XG4gIGNvbnN0IGRlY29kZWQgPSBuZXcgTWFwPHN0cmluZywgQXVkaW9CdWZmZXI+KCk7XG4gIGNvbnN0IHBlbmRpbmdMb2FkcyA9IG5ldyBNYXA8c3RyaW5nLCBQcm9taXNlPHZvaWQ+PigpO1xuICBjb25zdCByZWdpc3RlcmVkS2V5cyA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuICBjb25zdCBwZW5kaW5nRGVjb2RlcyA9IG5ldyBNYXA8c3RyaW5nLCBQcm9taXNlPEF1ZGlvQnVmZmVyIHwgbnVsbD4+KCk7XG4gIGNvbnN0IGxhc3RTZnhBdCA9IG5ldyBNYXA8c3RyaW5nLCBudW1iZXI+KCk7XG5cbiAgbGV0IGN1cnJlbnRCZ206IHtcbiAgICBrZXk6IHN0cmluZztcbiAgICBzb3VyY2U6IEF1ZGlvQnVmZmVyU291cmNlTm9kZTtcbiAgICBnYWluOiBHYWluTm9kZTtcbiAgfSB8IG51bGwgPSBudWxsO1xuICBsZXQgcGVuZGluZ0JnbToge2tleTogc3RyaW5nOyBvcHRzOiBCZ21QbGF5T3B0aW9uc30gfCBudWxsID0gbnVsbDtcbiAgbGV0IGxvYWRpbmdCZ21LZXk6IHN0cmluZyB8IG51bGwgPSBudWxsO1xuICBsZXQgYmdtR2VuZXJhdGlvbiA9IDA7XG5cbiAgaWYgKG11dGVTdG9yYWdlS2V5KSB7XG4gICAgdm9pZCByZWFkU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5KS50aGVuKChzYXZlZCkgPT4ge1xuICAgICAgaWYgKCFkaXNwb3NlZCAmJiAhbXV0ZUV4cGxpY2l0bHlTZXQgJiYgc2F2ZWQgIT09IG51bGwpIHtcbiAgICAgICAgbXV0ZWQgPSBzYXZlZDtcbiAgICAgICAgc3luY0dhaW5zKCk7XG4gICAgICB9XG4gICAgfSk7XG4gIH1cblxuICBmdW5jdGlvbiBzeW5jR2FpbnMoKTogdm9pZCB7XG4gICAgaWYgKG1hc3RlckdhaW4pIG1hc3RlckdhaW4uZ2Fpbi52YWx1ZSA9IG11dGVkID8gMCA6IDE7XG4gICAgaWYgKGJnbUdhaW4pIGJnbUdhaW4uZ2Fpbi52YWx1ZSA9IGJnbVZvbHVtZTtcbiAgICBpZiAoc2Z4R2Fpbikgc2Z4R2Fpbi5nYWluLnZhbHVlID0gc2Z4Vm9sdW1lO1xuICB9XG5cbiAgZnVuY3Rpb24gZW5zdXJlQ29udGV4dCgpOiBBdWRpb0NvbnRleHQgfCBudWxsIHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgIGlmIChjdHgpIHJldHVybiBjdHg7XG4gICAgY29uc3QgY3RvciA9XG4gICAgICBvcHRpb25zLmNyZWF0ZUNvbnRleHQgPz9cbiAgICAgICgoKSA9PiB7XG4gICAgICAgIGNvbnN0IEF1ZGlvQ3R4ID1cbiAgICAgICAgICBnbG9iYWxUaGlzLkF1ZGlvQ29udGV4dCA/P1xuICAgICAgICAgIChnbG9iYWxUaGlzIGFzIHt3ZWJraXRBdWRpb0NvbnRleHQ/OiB0eXBlb2YgQXVkaW9Db250ZXh0fSlcbiAgICAgICAgICAgIC53ZWJraXRBdWRpb0NvbnRleHQ7XG4gICAgICAgIGlmICghQXVkaW9DdHgpIHRocm93IG5ldyBFcnJvcignQXVkaW9Db250ZXh0IHVuYXZhaWxhYmxlJyk7XG4gICAgICAgIHJldHVybiBuZXcgQXVkaW9DdHgoKTtcbiAgICAgIH0pO1xuICAgIHRyeSB7XG4gICAgICBjdHggPSBjdG9yKCk7XG4gICAgICBtYXN0ZXJHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGJnbUdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgc2Z4R2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBiZ21HYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG4gICAgICBzZnhHYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG4gICAgICBtYXN0ZXJHYWluLmNvbm5lY3QoY3R4LmRlc3RpbmF0aW9uKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgcmV0dXJuIGN0eDtcbiAgICB9IGNhdGNoIHtcbiAgICAgIGN0eCA9IG51bGw7XG4gICAgICByZXR1cm4gbnVsbDtcbiAgICB9XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiBmZXRjaEJ5dGVzKHVybDogc3RyaW5nIHwgVVJMKTogUHJvbWlzZTxBcnJheUJ1ZmZlciB8IG51bGw+IHtcbiAgICB0cnkge1xuICAgICAgLy8gUGxhaW4gc3RyaW5nIGZldGNoKCkgd29ya3MgaW5zaWRlIHRoZSBibG9iOiBwcmV2aWV3IGlmcmFtZSBicmlkZ2UuXG4gICAgICBjb25zdCByZXMgPSBhd2FpdCBmZXRjaChTdHJpbmcodXJsKSk7XG4gICAgICBpZiAoIXJlcy5vaykgcmV0dXJuIG51bGw7XG4gICAgICByZXR1cm4gYXdhaXQgcmVzLmFycmF5QnVmZmVyKCk7XG4gICAgfSBjYXRjaCB7XG4gICAgICByZXR1cm4gbnVsbDtcbiAgICB9XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiByZXNvbHZlQnVmZmVyKGtleU9yVXJsOiBzdHJpbmcpOiBQcm9taXNlPEF1ZGlvQnVmZmVyIHwgbnVsbD4ge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgY29uc3QgY2FjaGVkID0gZGVjb2RlZC5nZXQoa2V5T3JVcmwpO1xuICAgIGlmIChjYWNoZWQpIHJldHVybiBjYWNoZWQ7XG4gICAgY29uc3QgaW5mbGlnaHQgPSBwZW5kaW5nRGVjb2Rlcy5nZXQoa2V5T3JVcmwpO1xuICAgIGlmIChpbmZsaWdodCkgcmV0dXJuIGluZmxpZ2h0O1xuXG4gICAgY29uc3QgdGFzayA9IChhc3luYyAoKSA9PiB7XG4gICAgICB0cnkge1xuICAgICAgICBjb25zdCBwZW5kaW5nTG9hZCA9IHBlbmRpbmdMb2Fkcy5nZXQoa2V5T3JVcmwpO1xuICAgICAgICBpZiAocGVuZGluZ0xvYWQpIHtcbiAgICAgICAgICBhd2FpdCBwZW5kaW5nTG9hZDtcbiAgICAgICAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgIGNvbnN0IGFmdGVyTG9hZCA9IGRlY29kZWQuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgICBpZiAoYWZ0ZXJMb2FkKSByZXR1cm4gYWZ0ZXJMb2FkO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgICAgICBpZiAoIWF1ZGlvQ3R4KSByZXR1cm4gbnVsbDtcbiAgICAgICAgbGV0IGJ5dGVzID0gcmF3Qnl0ZXMuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgaWYgKCFieXRlcykge1xuICAgICAgICAgIGlmIChyZWdpc3RlcmVkS2V5cy5oYXMoa2V5T3JVcmwpKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBjb25zdCBmZXRjaGVkID0gYXdhaXQgZmV0Y2hCeXRlcyhrZXlPclVybCk7XG4gICAgICAgICAgaWYgKCFmZXRjaGVkIHx8IGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBieXRlcyA9IGZldGNoZWQ7XG4gICAgICAgIH1cbiAgICAgICAgLy8gU2xpY2Ugc28gZGVjb2RlQXVkaW9EYXRhIGRldGFjaGluZyB0aGUgYnVmZmVyIGRvZXMgbm90IGNvcnJ1cHQgY2FjaGUuXG4gICAgICAgIGNvbnN0IGJ1ZiA9IGF3YWl0IGF1ZGlvQ3R4LmRlY29kZUF1ZGlvRGF0YShieXRlcy5zbGljZSgwKSk7XG4gICAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgIHJhd0J5dGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICAgIGRlY29kZWQuc2V0KGtleU9yVXJsLCBidWYpO1xuICAgICAgICByZXR1cm4gYnVmO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIHJhd0J5dGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICAgIHJldHVybiBudWxsO1xuICAgICAgfSBmaW5hbGx5IHtcbiAgICAgICAgcGVuZGluZ0RlY29kZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgIH1cbiAgICB9KSgpO1xuICAgIHBlbmRpbmdEZWNvZGVzLnNldChrZXlPclVybCwgdGFzayk7XG4gICAgcmV0dXJuIHRhc2s7XG4gIH1cblxuICBmdW5jdGlvbiBzdG9wQmdtKGZhZGVNcyA9IDApOiB2b2lkIHtcbiAgICBiZ21HZW5lcmF0aW9uKys7XG4gICAgcGVuZGluZ0JnbSA9IG51bGw7XG4gICAgbG9hZGluZ0JnbUtleSA9IG51bGw7XG4gICAgaWYgKCFjdXJyZW50QmdtKSByZXR1cm47XG4gICAgY29uc3QgYWN0aXZlID0gY3VycmVudEJnbTtcbiAgICBjdXJyZW50QmdtID0gbnVsbDtcbiAgICB0cnkge1xuICAgICAgaWYgKGZhZGVNcyA+IDAgJiYgY3R4ICYmIGFjdGl2ZS5nYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUpIHtcbiAgICAgICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5jYW5jZWxTY2hlZHVsZWRWYWx1ZXM/Lih0KTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZT8uKGFjdGl2ZS5nYWluLmdhaW4udmFsdWUsIHQpO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAsIHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgICAgYWN0aXZlLnNvdXJjZS5zdG9wKHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGFjdGl2ZS5zb3VyY2Uuc3RvcCgpO1xuICAgICAgfVxuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gU291cmNlIG1heSBhbHJlYWR5IGhhdmUgZW5kZWQuXG4gICAgfVxuICB9XG5cbiAgZnVuY3Rpb24gc3RhcnRCZ21Ob3coa2V5OiBzdHJpbmcsIG9wdHM6IEJnbVBsYXlPcHRpb25zLCBnZW46IG51bWJlcik6IHZvaWQge1xuICAgIGxvYWRpbmdCZ21LZXkgPSBrZXk7XG4gICAgdm9pZCByZXNvbHZlQnVmZmVyKGtleSkudGhlbigoYnVmZmVyKSA9PiB7XG4gICAgICBpZiAoZ2VuID09PSBiZ21HZW5lcmF0aW9uICYmIGxvYWRpbmdCZ21LZXkgPT09IGtleSkge1xuICAgICAgICBsb2FkaW5nQmdtS2V5ID0gbnVsbDtcbiAgICAgIH1cbiAgICAgIGlmIChkaXNwb3NlZCB8fCBnZW4gIT09IGJnbUdlbmVyYXRpb24gfHwgIWJ1ZmZlciB8fCAhY3R4IHx8ICFiZ21HYWluKSB7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChjdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICAgIHBlbmRpbmdCZ20gPSB7a2V5LCBvcHRzfTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgY29uc3Qgc291cmNlID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBjb25zdCB0YXJnZXRWb2wgPSBjbGFtcDAxKG9wdHMudm9sdW1lID8/IDEpO1xuICAgICAgc291cmNlLmJ1ZmZlciA9IGJ1ZmZlcjtcbiAgICAgIHNvdXJjZS5sb29wID0gb3B0cy5sb29wID8/IHRydWU7XG4gICAgICBzb3VyY2UuY29ubmVjdChnYWluKTtcbiAgICAgIGdhaW4uY29ubmVjdChiZ21HYWluKTtcbiAgICAgIGNvbnN0IGZhZGVNcyA9IE1hdGgubWF4KDAsIG9wdHMuZmFkZU1zID8/IDApO1xuICAgICAgaWYgKGZhZGVNcyA+IDAgJiYgZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKSB7XG4gICAgICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG4gICAgICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZT8uKDAsIHQpO1xuICAgICAgICBnYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUodGFyZ2V0Vm9sLCB0ICsgZmFkZU1zIC8gMTAwMCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBnYWluLmdhaW4udmFsdWUgPSB0YXJnZXRWb2w7XG4gICAgICB9XG4gICAgICBzb3VyY2Uub25lbmRlZCA9ICgpID0+IHtcbiAgICAgICAgaWYgKGN1cnJlbnRCZ20/LnNvdXJjZSA9PT0gc291cmNlKSB7XG4gICAgICAgICAgY3VycmVudEJnbSA9IG51bGw7XG4gICAgICAgIH1cbiAgICAgIH07XG4gICAgICBzb3VyY2Uuc3RhcnQoKTtcbiAgICAgIGN1cnJlbnRCZ20gPSB7a2V5LCBzb3VyY2UsIGdhaW59O1xuICAgIH0pO1xuICB9XG5cbiAgZnVuY3Rpb24gcGxheUJnbShrZXlPclVybDogc3RyaW5nLCBvcHRzOiBCZ21QbGF5T3B0aW9ucyA9IHt9KTogdm9pZCB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgaWYgKGN1cnJlbnRCZ20/LmtleSA9PT0ga2V5T3JVcmwgfHwgbG9hZGluZ0JnbUtleSA9PT0ga2V5T3JVcmwpIHJldHVybjtcbiAgICBzdG9wQmdtKG9wdHMuZmFkZU1zID8/IDApO1xuICAgIGNvbnN0IGdlbiA9ICsrYmdtR2VuZXJhdGlvbjtcbiAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICBpZiAoIWF1ZGlvQ3R4IHx8IGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgcGVuZGluZ0JnbSA9IHtrZXk6IGtleU9yVXJsLCBvcHRzfTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgc3RhcnRCZ21Ob3coa2V5T3JVcmwsIG9wdHMsIGdlbik7XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiB1bmxvY2soKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgaWYgKCFhdWRpb0N0eCkgcmV0dXJuO1xuICAgIGlmIChhdWRpb0N0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgIHRyeSB7XG4gICAgICAgIGF3YWl0IGF1ZGlvQ3R4LnJlc3VtZSgpO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKGF1ZGlvQ3R4LnN0YXRlID09PSAncnVubmluZycpIHtcbiAgICAgIGFib3J0LmFib3J0KCk7XG4gICAgICBpZiAocGVuZGluZ0JnbSAmJiAhZGlzcG9zZWQpIHtcbiAgICAgICAgY29uc3Qge2tleSwgb3B0c30gPSBwZW5kaW5nQmdtO1xuICAgICAgICBwZW5kaW5nQmdtID0gbnVsbDtcbiAgICAgICAgc3RhcnRCZ21Ob3coa2V5LCBvcHRzLCBiZ21HZW5lcmF0aW9uKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBjb25zdCBhYm9ydCA9IG5ldyBBYm9ydENvbnRyb2xsZXIoKTtcbiAgY29uc3Qgd2luID0gKGdsb2JhbFRoaXMgYXMge3dpbmRvdz86IFdpbmRvd30pLndpbmRvdztcbiAgaWYgKHdpbj8uYWRkRXZlbnRMaXN0ZW5lcikge1xuICAgIGNvbnN0IG9uR2VzdHVyZSA9ICgpID0+IHtcbiAgICAgIHZvaWQgdW5sb2NrKCk7XG4gICAgfTtcbiAgICB3aW4uYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmRvd24nLCBvbkdlc3R1cmUsIHtzaWduYWw6IGFib3J0LnNpZ25hbH0pO1xuICAgIHdpbi5hZGRFdmVudExpc3RlbmVyKCdrZXlkb3duJywgb25HZXN0dXJlLCB7c2lnbmFsOiBhYm9ydC5zaWduYWx9KTtcbiAgfVxuXG4gIHJldHVybiB7XG4gICAgZ2V0IGNvbnRleHQoKSB7XG4gICAgICByZXR1cm4gY3R4O1xuICAgIH0sXG4gICAgZ2V0IGJnbUdhaW4oKSB7XG4gICAgICByZXR1cm4gYmdtR2FpbjtcbiAgICB9LFxuICAgIGdldCBzZnhHYWluKCkge1xuICAgICAgcmV0dXJuIHNmeEdhaW47XG4gICAgfSxcbiAgICB1bmxvY2ssXG4gICAgYXN5bmMgbG9hZCh0cmFja3MpIHtcbiAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIHtsb2FkZWQ6IFtdLCBmYWlsZWQ6IE9iamVjdC5rZXlzKHRyYWNrcyl9O1xuICAgICAgY29uc3QgbG9hZGVkOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgY29uc3QgZmFpbGVkOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgYXdhaXQgUHJvbWlzZS5hbGwoXG4gICAgICAgIE9iamVjdC5lbnRyaWVzKHRyYWNrcykubWFwKChba2V5LCB1cmxdKSA9PiB7XG4gICAgICAgICAgcmVnaXN0ZXJlZEtleXMuYWRkKGtleSk7XG4gICAgICAgICAgY29uc3QgdGFzayA9IChhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICBjb25zdCBieXRlcyA9IGF3YWl0IGZldGNoQnl0ZXModXJsKTtcbiAgICAgICAgICAgIGlmICghYnl0ZXMgfHwgZGlzcG9zZWQpIHtcbiAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKGN0eCkge1xuICAgICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGJ1ZiA9IGF3YWl0IGN0eC5kZWNvZGVBdWRpb0RhdGEoYnl0ZXMuc2xpY2UoMCkpO1xuICAgICAgICAgICAgICAgIGlmIChkaXNwb3NlZCkge1xuICAgICAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgZGVjb2RlZC5zZXQoa2V5LCBidWYpO1xuICAgICAgICAgICAgICAgIGxvYWRlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICB9IGNhdGNoIHtcbiAgICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmF3Qnl0ZXMuc2V0KGtleSwgYnl0ZXMpO1xuICAgICAgICAgICAgbG9hZGVkLnB1c2goa2V5KTtcbiAgICAgICAgICB9KSgpO1xuICAgICAgICAgIGNvbnN0IHRyYWNrZWQgPSB0YXNrLmZpbmFsbHkoKCkgPT4ge1xuICAgICAgICAgICAgaWYgKHBlbmRpbmdMb2Fkcy5nZXQoa2V5KSA9PT0gdHJhY2tlZCkge1xuICAgICAgICAgICAgICBwZW5kaW5nTG9hZHMuZGVsZXRlKGtleSk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfSk7XG4gICAgICAgICAgcGVuZGluZ0xvYWRzLnNldChrZXksIHRyYWNrZWQpO1xuICAgICAgICAgIHJldHVybiB0cmFja2VkO1xuICAgICAgICB9KSxcbiAgICAgICk7XG4gICAgICByZXR1cm4ge2xvYWRlZCwgZmFpbGVkfTtcbiAgICB9LFxuICAgIHBsYXlCZ20sXG4gICAgc3RvcEJnbSxcbiAgICBwbGF5U2Z4KGtleU9yVXJsLCBvcHRzID0ge30pIHtcbiAgICAgIGlmIChkaXNwb3NlZCB8fCBtdXRlZCkgcmV0dXJuO1xuICAgICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgICBpZiAoIWF1ZGlvQ3R4IHx8IGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJyB8fCAhc2Z4R2FpbikgcmV0dXJuO1xuICAgICAgY29uc3QgbWluR2FwID0gb3B0cy5taW5HYXBNcyA/PyBkZWZhdWx0U2Z4TWluR2FwTXM7XG4gICAgICBjb25zdCB0ID0gbm93KCk7XG4gICAgICBjb25zdCBwcmV2ID0gbGFzdFNmeEF0LmdldChrZXlPclVybCk7XG4gICAgICBpZiAobWluR2FwID4gMCAmJiBwcmV2ICE9PSB1bmRlZmluZWQgJiYgdCAtIHByZXYgPCBtaW5HYXApIHJldHVybjtcbiAgICAgIGxhc3RTZnhBdC5zZXQoa2V5T3JVcmwsIHQpO1xuXG4gICAgICB2b2lkIHJlc29sdmVCdWZmZXIoa2V5T3JVcmwpLnRoZW4oKGJ1ZmZlcikgPT4ge1xuICAgICAgICBpZiAoZGlzcG9zZWQgfHwgbXV0ZWQgfHwgIWJ1ZmZlciB8fCAhY3R4IHx8ICFzZnhHYWluKSByZXR1cm47XG4gICAgICAgIGNvbnN0IHNvdXJjZSA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICAgICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICAgIHNvdXJjZS5idWZmZXIgPSBidWZmZXI7XG4gICAgICAgIGNvbnN0IGJhc2VSYXRlID0gb3B0cy5yYXRlID8/IDE7XG4gICAgICAgIGNvbnN0IGppdHRlciA9IG9wdHMuaml0dGVyID8/IDA7XG4gICAgICAgIGlmIChzb3VyY2UucGxheWJhY2tSYXRlKSB7XG4gICAgICAgICAgc291cmNlLnBsYXliYWNrUmF0ZS52YWx1ZSA9XG4gICAgICAgICAgICBqaXR0ZXIgPiAwXG4gICAgICAgICAgICAgID8gTWF0aC5tYXgoMC4yNSwgYmFzZVJhdGUgKyAoTWF0aC5yYW5kb20oKSAqIDIgLSAxKSAqIGppdHRlcilcbiAgICAgICAgICAgICAgOiBiYXNlUmF0ZTtcbiAgICAgICAgfVxuICAgICAgICBnYWluLmdhaW4udmFsdWUgPSBjbGFtcDAxKG9wdHMudm9sdW1lID8/IDEpO1xuICAgICAgICBzb3VyY2UuY29ubmVjdChnYWluKTtcbiAgICAgICAgZ2Fpbi5jb25uZWN0KHNmeEdhaW4pO1xuICAgICAgICBzb3VyY2Uuc3RhcnQoKTtcbiAgICAgIH0pO1xuICAgIH0sXG4gICAgc2V0TXV0ZWQobmV4dCkge1xuICAgICAgbXV0ZUV4cGxpY2l0bHlTZXQgPSB0cnVlO1xuICAgICAgbXV0ZWQgPSBCb29sZWFuKG5leHQpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHdyaXRlU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5LCBtdXRlZCk7XG4gICAgfSxcbiAgICB0b2dnbGVNdXRlKCkge1xuICAgICAgbXV0ZUV4cGxpY2l0bHlTZXQgPSB0cnVlO1xuICAgICAgbXV0ZWQgPSAhbXV0ZWQ7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIGlmIChtdXRlU3RvcmFnZUtleSkgd3JpdGVTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXksIG11dGVkKTtcbiAgICAgIHJldHVybiBtdXRlZDtcbiAgICB9LFxuICAgIGlzTXV0ZWQ6ICgpID0+IG11dGVkLFxuICAgIHNldEJnbVZvbHVtZSh2b2x1bWUpIHtcbiAgICAgIGJnbVZvbHVtZSA9IGNsYW1wMDEodm9sdW1lKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgIH0sXG4gICAgc2V0U2Z4Vm9sdW1lKHZvbHVtZSkge1xuICAgICAgc2Z4Vm9sdW1lID0gY2xhbXAwMSh2b2x1bWUpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgfSxcbiAgICBkaXNwb3NlKCkge1xuICAgICAgZGlzcG9zZWQgPSB0cnVlO1xuICAgICAgc3RvcEJnbSgpO1xuICAgICAgYWJvcnQuYWJvcnQoKTtcbiAgICAgIGNvbnN0IHRvQ2xvc2UgPSBjdHg7XG4gICAgICBjdHggPSBudWxsO1xuICAgICAgbWFzdGVyR2FpbiA9IG51bGw7XG4gICAgICBiZ21HYWluID0gbnVsbDtcbiAgICAgIHNmeEdhaW4gPSBudWxsO1xuICAgICAgdm9pZCB0b0Nsb3NlPy5jbG9zZT8uKCkuY2F0Y2goKCkgPT4ge30pO1xuICAgIH0sXG4gIH07XG59XG4iLCAiaW1wb3J0IHsgY3JlYXRlQXVkaW8sIHR5cGUgQXVkaW9NYW5hZ2VyIH0gZnJvbSAnQHBpbGxvd2ZvcnQvd2ViLWtpdC9hdWRpbyc7XG5cbmV4cG9ydCB0eXBlIFNmeEtleSA9XG4gIHwgJ3Bhc3MnXG4gIHwgJ3Nob290J1xuICB8ICdib3VuY2UnXG4gIHwgJ3Bvc3RfaGl0J1xuICB8ICd0YWNrbGUnXG4gIHwgJ3doaXN0bGVfc3RhcnQnXG4gIHwgJ3doaXN0bGVfZW5kJ1xuICB8ICdnb2FsX2NoZWVyJ1xuICB8ICd1aV9jbGljayc7XG5cbmV4cG9ydCBjbGFzcyBBdWRpb0NvbnRyb2xsZXIge1xuICBwcml2YXRlIGF1ZGlvOiBBdWRpb01hbmFnZXI7XG4gIHByaXZhdGUgbG9hZGVkID0gZmFsc2U7XG4gIHByaXZhdGUgYmdtU3RhcnRlZCA9IGZhbHNlO1xuICBwcml2YXRlIG11c2ljVm9sdW1lID0gMC4zNTtcbiAgcHJpdmF0ZSBzZnhWb2x1bWUgPSAwLjg7XG5cbiAgY29uc3RydWN0b3IoKSB7XG4gICAgdGhpcy5hdWRpbyA9IGNyZWF0ZUF1ZGlvKHtcbiAgICAgIGJnbVZvbHVtZTogdGhpcy5tdXNpY1ZvbHVtZSxcbiAgICAgIHNmeFZvbHVtZTogdGhpcy5zZnhWb2x1bWUsXG4gICAgICBtdXRlU3RvcmFnZUtleTogJ25leHVzX2Z1dHNhbF9tdXRlZCcsXG4gICAgICBkZWZhdWx0U2Z4TWluR2FwTXM6IDQ1LFxuICAgIH0pO1xuICB9XG5cbiAgYXN5bmMgcHJlbG9hZCgpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBpZiAodGhpcy5sb2FkZWQpIHJldHVybjtcbiAgICB0aGlzLmxvYWRlZCA9IHRydWU7XG4gICAgdHJ5IHtcbiAgICAgIGF3YWl0IHRoaXMuYXVkaW8ubG9hZCh7XG4gICAgICAgIGJnbTogJ2Fzc2V0cy9hdWRpby9iZ21fYXJlbmEubXAzJyxcbiAgICAgICAgcGFzczogJ2Fzc2V0cy9hdWRpby9wYXNzLndhdicsXG4gICAgICAgIHNob290OiAnYXNzZXRzL2F1ZGlvL3Nob290LndhdicsXG4gICAgICAgIGJvdW5jZTogJ2Fzc2V0cy9hdWRpby9ib3VuY2Uud2F2JyxcbiAgICAgICAgcG9zdF9oaXQ6ICdhc3NldHMvYXVkaW8vcG9zdF9oaXQud2F2JyxcbiAgICAgICAgdGFja2xlOiAnYXNzZXRzL2F1ZGlvL3RhY2tsZS53YXYnLFxuICAgICAgICB3aGlzdGxlX3N0YXJ0OiAnYXNzZXRzL2F1ZGlvL3doaXN0bGVfc3RhcnQud2F2JyxcbiAgICAgICAgd2hpc3RsZV9lbmQ6ICdhc3NldHMvYXVkaW8vd2hpc3RsZV9lbmQud2F2JyxcbiAgICAgICAgZ29hbF9jaGVlcjogJ2Fzc2V0cy9hdWRpby9nb2FsX2NoZWVyLndhdicsXG4gICAgICAgIHVpX2NsaWNrOiAnYXNzZXRzL2F1ZGlvL3VpX2NsaWNrLndhdicsXG4gICAgICB9KTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIE5vbi1mYXRhbCBpbiBoZWFkbGVzcy9vZmZsaW5lIGVudmlyb25tZW50c1xuICAgIH1cbiAgfVxuXG4gIHVubG9ja0FuZFN0YXJ0QmdtKCk6IHZvaWQge1xuICAgIHRoaXMuYXVkaW8udW5sb2NrKCk7XG4gICAgaWYgKCF0aGlzLmJnbVN0YXJ0ZWQpIHtcbiAgICAgIHRoaXMuYmdtU3RhcnRlZCA9IHRydWU7XG4gICAgICB0aGlzLmF1ZGlvLnBsYXlCZ20oJ2JnbScsIHsgbG9vcDogdHJ1ZSwgdm9sdW1lOiB0aGlzLm11c2ljVm9sdW1lLCBmYWRlTXM6IDYwMCB9KTtcbiAgICB9XG4gIH1cblxuICBwbGF5U2Z4KGtleTogU2Z4S2V5LCB2b2x1bWVTY2FsZSA9IDEuMCwgaml0dGVyID0gMC4wNik6IHZvaWQge1xuICAgIHRoaXMuYXVkaW8ucGxheVNmeChrZXksIHtcbiAgICAgIHZvbHVtZTogTWF0aC5taW4oMSwgdGhpcy5zZnhWb2x1bWUgKiB2b2x1bWVTY2FsZSksXG4gICAgICBqaXR0ZXIsXG4gICAgfSk7XG4gIH1cblxuICBzZXRNdXNpY1ZvbHVtZSh2OiBudW1iZXIpOiB2b2lkIHtcbiAgICB0aGlzLm11c2ljVm9sdW1lID0gTWF0aC5tYXgoMCwgTWF0aC5taW4oMSwgdikpO1xuICAgIHRoaXMuYXVkaW8uc2V0QmdtVm9sdW1lKHRoaXMubXVzaWNWb2x1bWUpO1xuICB9XG5cbiAgc2V0U2Z4Vm9sdW1lKHY6IG51bWJlcik6IHZvaWQge1xuICAgIHRoaXMuc2Z4Vm9sdW1lID0gTWF0aC5tYXgoMCwgTWF0aC5taW4oMSwgdikpO1xuICAgIHRoaXMuYXVkaW8uc2V0U2Z4Vm9sdW1lKHRoaXMuc2Z4Vm9sdW1lKTtcbiAgfVxuXG4gIHNldE11dGVkKG11dGVkOiBib29sZWFuKTogdm9pZCB7XG4gICAgdGhpcy5hdWRpby5zZXRNdXRlZChtdXRlZCk7XG4gIH1cblxuICBpc011dGVkKCk6IGJvb2xlYW4ge1xuICAgIHJldHVybiB0aGlzLmF1ZGlvLmlzTXV0ZWQoKTtcbiAgfVxuXG4gIHRvZ2dsZU11dGUoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMuYXVkaW8udG9nZ2xlTXV0ZSgpO1xuICB9XG5cbiAgZGlzcG9zZSgpOiB2b2lkIHtcbiAgICB0aGlzLmF1ZGlvLmRpc3Bvc2UoKTtcbiAgfVxufVxuIiwgImltcG9ydCB7IGxvYWRTdGF0ZSwgc2F2ZVN0YXRlIH0gZnJvbSAnQHBpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybSc7XG5pbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5pbXBvcnQgeyBjb21wdXRlQUlDb250cm9sIH0gZnJvbSAnLi4vYWkvRnV0c2FsQUknO1xuaW1wb3J0IHsgQXVkaW9Db250cm9sbGVyIH0gZnJvbSAnLi4vYXVkaW8vQXVkaW9Db250cm9sbGVyJztcbmltcG9ydCB7XG4gIEJBTExfUkFESVVTLFxuICBERUZBVUxUX01BVENIX0RVUkFUSU9OLFxuICBGSVhFRF9EVCxcbiAgSEFMRl9MRU5HVEgsXG4gIEtJQ0tPRkZfUE9TSVRJT05TLFxuICBSRVBMQVlfTUFYX0ZSQU1FUyxcbn0gZnJvbSAnLi9jb25zdGFudHMnO1xuaW1wb3J0IHsgZ2V0VGVhbUJ5SWQsIFRFQU1TIH0gZnJvbSAnLi90ZWFtcyc7XG5pbXBvcnQgeyBJbnB1dE1hbmFnZXIgfSBmcm9tICcuLi9pbnB1dC9JbnB1dE1hbmFnZXInO1xuaW1wb3J0IHtcbiAgYXR0ZW1wdFRhY2tsZSxcbiAgZmluZEJlc3RQYXNzVGFyZ2V0LFxuICBraWNrQmFsbCxcbiAgcmVzb2x2ZVBsYXllclNlcGFyYXRpb24sXG4gIHN0ZXBCYWxsUGh5c2ljcyxcbiAgc3RlcFBsYXllck1vdmVtZW50LFxuICB0eXBlIFBoeXNpY3NDYWxsYmFja3MsXG59IGZyb20gJy4uL3BoeXNpY3MvRnV0c2FsUGh5c2ljcyc7XG5pbXBvcnQgeyBBcmVuYVJlbmRlcmVyIH0gZnJvbSAnLi4vcmVuZGVyaW5nL0FyZW5hUmVuZGVyZXInO1xuaW1wb3J0IHR5cGUge1xuICBCYWxsRW50aXR5LFxuICBEaWZmaWN1bHR5LFxuICBHYW1lTW9kZSxcbiAgR3JhcGhpY3NRdWFsaXR5LFxuICBJbnB1dFN0YXRlLFxuICBMYW5ndWFnZSxcbiAgTWF0Y2hQaGFzZSxcbiAgTWF0Y2hTZXR0aW5ncyxcbiAgTWF0Y2hTdGF0cyxcbiAgUGxheWVyRW50aXR5LFxuICBQbGF5ZXJSb2xlLFxuICBSZXBsYXlGcmFtZSxcbiAgU2NyZWVuU3RhdGUsXG4gIFRlYW1TaWRlLFxuICBUb3VybmFtZW50U3RhdGUsXG4gIFVzZXJTZXR0aW5ncyxcbn0gZnJvbSAnLi4vdHlwZXMnO1xuXG5jb25zdCBST0xFUzogUGxheWVyUm9sZVtdID0gWydnaycsICdkZWYnLCAnbWlkX2wnLCAnbWlkX3InLCAnZndkJ107XG5jb25zdCBOVU1CRVJTID0gWzEsIDQsIDcsIDEwLCA5XTtcblxuY29uc3QgREVGQVVMVF9VU0VSX1NFVFRJTkdTOiBVc2VyU2V0dGluZ3MgPSB7XG4gIGxhbmd1YWdlOiAnZW4nLFxuICBncmFwaGljczogJ21lZGl1bScsXG4gIG11c2ljVm9sdW1lOiAwLjM1LFxuICBzZnhWb2x1bWU6IDAuOCxcbiAgbXV0ZWQ6IGZhbHNlLFxufTtcblxuZXhwb3J0IGludGVyZmFjZSBFbmdpbmVDYWxsYmFja3Mge1xuICBvblNjcmVlbkNoYW5nZTogKHNjcmVlbjogU2NyZWVuU3RhdGUpID0+IHZvaWQ7XG4gIG9uSHVkVGljazogKCkgPT4gdm9pZDtcbiAgb25Hb2FsU2NvcmVkOiAoc2lkZTogVGVhbVNpZGUsIHNjb3Jlck5hbWU6IHN0cmluZykgPT4gdm9pZDtcbiAgb25TZXR0aW5nc0NoYW5nZWQ6ICgpID0+IHZvaWQ7XG4gIG9uUGhhc2VDaGFuZ2U6IChwaGFzZTogTWF0Y2hQaGFzZSkgPT4gdm9pZDtcbn1cblxuZXhwb3J0IGNsYXNzIE1hdGNoRW5naW5lIHtcbiAgcHVibGljIHNjcmVlbjogU2NyZWVuU3RhdGUgPSAndGl0bGUnO1xuICBwdWJsaWMgcHJldmlvdXNTY3JlZW46IFNjcmVlblN0YXRlID0gJ3RpdGxlJztcbiAgcHVibGljIHBoYXNlOiBNYXRjaFBoYXNlID0gJ2lkbGUnO1xuXG4gIHB1YmxpYyB1c2VyU2V0dGluZ3M6IFVzZXJTZXR0aW5ncyA9IHsgLi4uREVGQVVMVF9VU0VSX1NFVFRJTkdTIH07XG4gIHB1YmxpYyBtYXRjaFNldHRpbmdzOiBNYXRjaFNldHRpbmdzID0ge1xuICAgIG1vZGU6ICdxdWljaycsXG4gICAgZHVyYXRpb25TZWNvbmRzOiBERUZBVUxUX01BVENIX0RVUkFUSU9OLFxuICAgIGRpZmZpY3VsdHk6ICdub3JtYWwnLFxuICAgIGhvbWVUZWFtSWQ6IFRFQU1TWzBdLmlkLFxuICAgIGF3YXlUZWFtSWQ6IFRFQU1TWzFdLmlkLFxuICAgIGN1c3RvbUhvbWVQcmltYXJ5OiBudWxsLFxuICAgIGN1c3RvbUhvbWVTZWNvbmRhcnk6IG51bGwsXG4gIH07XG5cbiAgcHVibGljIHBsYXllcnM6IFBsYXllckVudGl0eVtdID0gW107XG4gIHB1YmxpYyBiYWxsOiBCYWxsRW50aXR5ID0ge1xuICAgIHBvczogeyB4OiAwLCB5OiBCQUxMX1JBRElVUywgejogMCB9LFxuICAgIHZlbDogeyB4OiAwLCB5OiAwLCB6OiAwIH0sXG4gICAgc3BpbjogeyB4OiAwLCB5OiAwLCB6OiAwIH0sXG4gICAgb3duZXJJZDogbnVsbCxcbiAgICBsYXN0VG91Y2hTaWRlOiBudWxsLFxuICAgIGxhc3RUb3VjaFBsYXllck5hbWU6ICcnLFxuICAgIHBpY2t1cENvb2xkb3duOiAwLFxuICB9O1xuXG4gIHB1YmxpYyBzdGF0czogTWF0Y2hTdGF0cyA9IHRoaXMuY3JlYXRlRW1wdHlTdGF0cygpO1xuICBwdWJsaWMgdGltZVJlbWFpbmluZyA9IERFRkFVTFRfTUFUQ0hfRFVSQVRJT047XG4gIHB1YmxpYyBwaGFzZVRpbWVyID0gMDtcbiAgcHVibGljIGxhc3RTY29yaW5nU2lkZTogVGVhbVNpZGUgPSAnaG9tZSc7XG4gIHB1YmxpYyBsYXN0U2NvcmVyTmFtZSA9ICcnO1xuXG4gIHB1YmxpYyB0b3VybmFtZW50OiBUb3VybmFtZW50U3RhdGUgfCBudWxsID0gbnVsbDtcbiAgcHVibGljIHRyYWluaW5nVGFyZ2V0WiA9IDA7XG5cbiAgcHJpdmF0ZSByZXBsYXlCdWZmZXI6IFJlcGxheUZyYW1lW10gPSBbXTtcbiAgcHJpdmF0ZSByZXBsYXlQbGF5SW5kZXggPSAwO1xuICBwcml2YXRlIHJlcGxheUFjY3VtdWxhdG9yID0gMDtcblxuICBwcml2YXRlIHRpbWVyID0gbmV3IFRIUkVFLlRpbWVyKCk7XG4gIHByaXZhdGUgYWNjdW11bGF0b3IgPSAwO1xuICBwcml2YXRlIHJhZklkID0gMDtcbiAgcHJpdmF0ZSBlbGFwc2VkID0gMDtcbiAgcHJpdmF0ZSBodWRTeW5jQ291bnRlciA9IDA7XG4gIHByaXZhdGUgcmVhZHkgPSBmYWxzZTtcblxuICBwcml2YXRlIHBoeXNpY3NDYWxsYmFja3M6IFBoeXNpY3NDYWxsYmFja3M7XG5cbiAgY29uc3RydWN0b3IoXG4gICAgcHVibGljIHJlYWRvbmx5IHJlbmRlcmVyOiBBcmVuYVJlbmRlcmVyLFxuICAgIHB1YmxpYyByZWFkb25seSBpbnB1dDogSW5wdXRNYW5hZ2VyLFxuICAgIHB1YmxpYyByZWFkb25seSBhdWRpbzogQXVkaW9Db250cm9sbGVyLFxuICAgIHByaXZhdGUgY2FsbGJhY2tzOiBFbmdpbmVDYWxsYmFja3NcbiAgKSB7XG4gICAgdGhpcy5waHlzaWNzQ2FsbGJhY2tzID0ge1xuICAgICAgb25Cb3VuY2U6IChzcGQpID0+IHtcbiAgICAgICAgaWYgKHNwZCA+IDIuMikgdGhpcy5hdWRpby5wbGF5U2Z4KCdib3VuY2UnLCBNYXRoLm1pbigwLjg1LCBzcGQgLyAxNikpO1xuICAgICAgfSxcbiAgICAgIG9uUG9zdEhpdDogKHNwZCkgPT4ge1xuICAgICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ3Bvc3RfaGl0JywgTWF0aC5taW4oMSwgMC41ICsgc3BkIC8gMjApKTtcbiAgICAgIH0sXG4gICAgICBvblBhc3M6IChzaWRlKSA9PiB7XG4gICAgICAgIHRoaXMuYXVkaW8ucGxheVNmeCgncGFzcycsIDAuODUpO1xuICAgICAgICBpZiAoc2lkZSA9PT0gJ2hvbWUnKSB0aGlzLnN0YXRzLmhvbWVQYXNzZXMrKztcbiAgICAgICAgZWxzZSB0aGlzLnN0YXRzLmF3YXlQYXNzZXMrKztcbiAgICAgIH0sXG4gICAgICBvblNob290OiAoc2lkZSkgPT4ge1xuICAgICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ3Nob290JywgMC45NSk7XG4gICAgICAgIGlmIChzaWRlID09PSAnaG9tZScpIHRoaXMuc3RhdHMuaG9tZVNob3RzKys7XG4gICAgICAgIGVsc2UgdGhpcy5zdGF0cy5hd2F5U2hvdHMrKztcbiAgICAgIH0sXG4gICAgICBvblRhY2tsZTogKHNpZGUpID0+IHtcbiAgICAgICAgdGhpcy5hdWRpby5wbGF5U2Z4KCd0YWNrbGUnLCAwLjgpO1xuICAgICAgICBpZiAoc2lkZSA9PT0gJ2hvbWUnKSB0aGlzLnN0YXRzLmhvbWVUYWNrbGVzKys7XG4gICAgICAgIGVsc2UgdGhpcy5zdGF0cy5hd2F5VGFja2xlcysrO1xuICAgICAgfSxcbiAgICAgIG9uR29hbDogKHNpZGUpID0+IHRoaXMuaGFuZGxlR29hbFNjb3JlZChzaWRlKSxcbiAgICB9O1xuXG4gICAgdGhpcy5pbnB1dC5vbkZpcnN0R2VzdHVyZSA9ICgpID0+IHtcbiAgICAgIHRoaXMuYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICB9O1xuXG4gICAgdGhpcy5leHBvc2VBUElzKCk7XG4gIH1cblxuICBwcml2YXRlIGNyZWF0ZUVtcHR5U3RhdHMoKTogTWF0Y2hTdGF0cyB7XG4gICAgcmV0dXJuIHtcbiAgICAgIGhvbWVHb2FsczogMCxcbiAgICAgIGF3YXlHb2FsczogMCxcbiAgICAgIGhvbWVTaG90czogMCxcbiAgICAgIGF3YXlTaG90czogMCxcbiAgICAgIGhvbWVQYXNzZXM6IDAsXG4gICAgICBhd2F5UGFzc2VzOiAwLFxuICAgICAgaG9tZVRhY2tsZXM6IDAsXG4gICAgICBhd2F5VGFja2xlczogMCxcbiAgICAgIGhvbWVQb3NzZXNzaW9uVGltZTogMCxcbiAgICAgIGF3YXlQb3NzZXNzaW9uVGltZTogMCxcbiAgICAgIHRyYWluaW5nVGFyZ2V0c0hpdDogMCxcbiAgICB9O1xuICB9XG5cbiAgYXN5bmMgaW5pdCgpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBjb25zdCBzYXZlZCA9IGF3YWl0IGxvYWRTdGF0ZTxQYXJ0aWFsPFVzZXJTZXR0aW5ncz4+KCduZXh1c19mdXRzYWxfc2V0dGluZ3MnLCB7fSk7XG4gICAgdGhpcy51c2VyU2V0dGluZ3MgPSB7XG4gICAgICAuLi5ERUZBVUxUX1VTRVJfU0VUVElOR1MsXG4gICAgICAuLi5zYXZlZCxcbiAgICAgIG11c2ljVm9sdW1lOiBOdW1iZXIuaXNGaW5pdGUoc2F2ZWQubXVzaWNWb2x1bWUpID8gc2F2ZWQubXVzaWNWb2x1bWUhIDogREVGQVVMVF9VU0VSX1NFVFRJTkdTLm11c2ljVm9sdW1lLFxuICAgICAgc2Z4Vm9sdW1lOiBOdW1iZXIuaXNGaW5pdGUoc2F2ZWQuc2Z4Vm9sdW1lKSA/IHNhdmVkLnNmeFZvbHVtZSEgOiBERUZBVUxUX1VTRVJfU0VUVElOR1Muc2Z4Vm9sdW1lLFxuICAgIH07XG5cbiAgICBhd2FpdCBQcm9taXNlLmFsbChbdGhpcy5yZW5kZXJlci5sb2FkQXNzZXRzKCksIHRoaXMuYXVkaW8ucHJlbG9hZCgpXSk7XG5cbiAgICB0aGlzLmFwcGx5VXNlclNldHRpbmdzKGZhbHNlKTtcbiAgICB0aGlzLnNwYXduTWF0Y2hSb3N0ZXIoJ3F1aWNrJyk7XG4gICAgYXdhaXQgdGhpcy5yZW5kZXJlci53YXJtdXAoKTtcblxuICAgIHRoaXMucmVhZHkgPSB0cnVlO1xuICAgIHRoaXMudXBkYXRlV2luZG93R2FtZVN0YXRlKCk7XG4gICAgdGhpcy5zdGFydExvb3AoKTtcbiAgfVxuXG4gIGFwcGx5VXNlclNldHRpbmdzKHBlcnNpc3QgPSB0cnVlKTogdm9pZCB7XG4gICAgdGhpcy5yZW5kZXJlci5zZXRHcmFwaGljc1F1YWxpdHkodGhpcy51c2VyU2V0dGluZ3MuZ3JhcGhpY3MpO1xuICAgIHRoaXMuYXVkaW8uc2V0TXVzaWNWb2x1bWUodGhpcy51c2VyU2V0dGluZ3MubXVzaWNWb2x1bWUpO1xuICAgIHRoaXMuYXVkaW8uc2V0U2Z4Vm9sdW1lKHRoaXMudXNlclNldHRpbmdzLnNmeFZvbHVtZSk7XG4gICAgdGhpcy5hdWRpby5zZXRNdXRlZCh0aGlzLnVzZXJTZXR0aW5ncy5tdXRlZCk7XG4gICAgZG9jdW1lbnQuZG9jdW1lbnRFbGVtZW50LmRpciA9IHRoaXMudXNlclNldHRpbmdzLmxhbmd1YWdlID09PSAnZmEnID8gJ3J0bCcgOiAnbHRyJztcbiAgICBkb2N1bWVudC5kb2N1bWVudEVsZW1lbnQubGFuZyA9IHRoaXMudXNlclNldHRpbmdzLmxhbmd1YWdlO1xuICAgIHRoaXMuY2FsbGJhY2tzLm9uU2V0dGluZ3NDaGFuZ2VkKCk7XG5cbiAgICBpZiAocGVyc2lzdCkge1xuICAgICAgc2F2ZVN0YXRlKCduZXh1c19mdXRzYWxfc2V0dGluZ3MnLCB0aGlzLnVzZXJTZXR0aW5ncykuY2F0Y2goKCkgPT4ge30pO1xuICAgIH1cbiAgfVxuXG4gIHNldExhbmd1YWdlKGxhbmc6IExhbmd1YWdlKTogdm9pZCB7XG4gICAgdGhpcy51c2VyU2V0dGluZ3MubGFuZ3VhZ2UgPSBsYW5nO1xuICAgIHRoaXMuYXBwbHlVc2VyU2V0dGluZ3ModHJ1ZSk7XG4gIH1cblxuICBzZXRHcmFwaGljc1F1YWxpdHkocTogR3JhcGhpY3NRdWFsaXR5KTogdm9pZCB7XG4gICAgdGhpcy51c2VyU2V0dGluZ3MuZ3JhcGhpY3MgPSBxO1xuICAgIHRoaXMuYXBwbHlVc2VyU2V0dGluZ3ModHJ1ZSk7XG4gIH1cblxuICBzZXRTY3JlZW4obmV4dDogU2NyZWVuU3RhdGUpOiB2b2lkIHtcbiAgICBpZiAobmV4dCA9PT0gJ3NldHRpbmdzJyAmJiB0aGlzLnNjcmVlbiAhPT0gJ3NldHRpbmdzJykge1xuICAgICAgdGhpcy5wcmV2aW91c1NjcmVlbiA9IHRoaXMuc2NyZWVuO1xuICAgIH1cbiAgICB0aGlzLnNjcmVlbiA9IG5leHQ7XG4gICAgdGhpcy51cGRhdGVXaW5kb3dHYW1lU3RhdGUoKTtcbiAgICB0aGlzLmNhbGxiYWNrcy5vblNjcmVlbkNoYW5nZShuZXh0KTtcbiAgfVxuXG4gIHByaXZhdGUgc3Bhd25NYXRjaFJvc3Rlcihtb2RlOiBHYW1lTW9kZSk6IHZvaWQge1xuICAgIGNvbnN0IGhvbWVUZWFtID0gZ2V0VGVhbUJ5SWQodGhpcy5tYXRjaFNldHRpbmdzLmhvbWVUZWFtSWQpO1xuICAgIGNvbnN0IGF3YXlUZWFtID0gZ2V0VGVhbUJ5SWQodGhpcy5tYXRjaFNldHRpbmdzLmF3YXlUZWFtSWQpO1xuICAgIHRoaXMucGxheWVycyA9IFtdO1xuXG4gICAgLy8gSG9tZSB0ZWFtIChhbHdheXMgNSBwbGF5ZXJzLCBvciAzIGF0dGFja2VycyBpbiBUcmFpbmluZyBtb2RlKVxuICAgIGNvbnN0IGhvbWVSb2xlczogUGxheWVyUm9sZVtdID0gbW9kZSA9PT0gJ3RyYWluaW5nJyA/IFsnZndkJywgJ21pZF9sJywgJ21pZF9yJ10gOiBST0xFUztcbiAgICBob21lUm9sZXMuZm9yRWFjaCgocm9sZSwgaWR4KSA9PiB7XG4gICAgICBjb25zdCBrcCA9IEtJQ0tPRkZfUE9TSVRJT05TW3JvbGVdO1xuICAgICAgdGhpcy5wbGF5ZXJzLnB1c2goe1xuICAgICAgICBpZDogYGhvbWVfJHtyb2xlfWAsXG4gICAgICAgIHNpZGU6ICdob21lJyxcbiAgICAgICAgcm9sZSxcbiAgICAgICAgbnVtYmVyOiBOVU1CRVJTW1JPTEVTLmluZGV4T2Yocm9sZSldLFxuICAgICAgICBuYW1lOiBob21lVGVhbS5yb3N0ZXJOYW1lc1tST0xFUy5pbmRleE9mKHJvbGUpXSA/PyBgUCR7aWR4ICsgMX1gLFxuICAgICAgICBwb3M6IHsgeDoga3AueCwgeTogMCwgejoga3AueiB9LFxuICAgICAgICB2ZWw6IHsgeDogMCwgeTogMCwgejogMCB9LFxuICAgICAgICBmYWNpbmc6IE1hdGguUEkgLyAyLFxuICAgICAgICBzdGFtaW5hOiAxMDAsXG4gICAgICAgIGlzQ29udHJvbGxlZDogcm9sZSA9PT0gJ2Z3ZCcsXG4gICAgICAgIGtpY2tUaW1lcjogMCxcbiAgICAgICAgdGFja2xlVGltZXI6IDAsXG4gICAgICAgIHN0dW5UaW1lcjogMCxcbiAgICAgICAgZGl2ZURpcjogMCxcbiAgICAgICAgZGl2ZVRpbWVyOiAwLFxuICAgICAgICBhbmltUGhhc2U6IGlkeCAqIDEuMSxcbiAgICAgICAgc3BlZWROb3JtOiAwLFxuICAgICAgICBzaG9vdENoYXJnZTogMCxcbiAgICAgIH0pO1xuICAgIH0pO1xuXG4gICAgLy8gQXdheSB0ZWFtICg1IHBsYXllcnMgaW4gbWF0Y2gsIEdLIG9ubHkgaW4gdHJhaW5pbmcpXG4gICAgY29uc3QgYXdheVJvbGVzOiBQbGF5ZXJSb2xlW10gPSBtb2RlID09PSAndHJhaW5pbmcnID8gWydnayddIDogUk9MRVM7XG4gICAgYXdheVJvbGVzLmZvckVhY2goKHJvbGUsIGlkeCkgPT4ge1xuICAgICAgY29uc3Qga3AgPSBLSUNLT0ZGX1BPU0lUSU9OU1tyb2xlXTtcbiAgICAgIHRoaXMucGxheWVycy5wdXNoKHtcbiAgICAgICAgaWQ6IGBhd2F5XyR7cm9sZX1gLFxuICAgICAgICBzaWRlOiAnYXdheScsXG4gICAgICAgIHJvbGUsXG4gICAgICAgIG51bWJlcjogTlVNQkVSU1tST0xFUy5pbmRleE9mKHJvbGUpXSxcbiAgICAgICAgbmFtZTogYXdheVRlYW0ucm9zdGVyTmFtZXNbUk9MRVMuaW5kZXhPZihyb2xlKV0gPz8gYENQVSR7aWR4ICsgMX1gLFxuICAgICAgICBwb3M6IHsgeDogLWtwLngsIHk6IDAsIHo6IGtwLnogfSxcbiAgICAgICAgdmVsOiB7IHg6IDAsIHk6IDAsIHo6IDAgfSxcbiAgICAgICAgZmFjaW5nOiAtTWF0aC5QSSAvIDIsXG4gICAgICAgIHN0YW1pbmE6IDEwMCxcbiAgICAgICAgaXNDb250cm9sbGVkOiBmYWxzZSxcbiAgICAgICAga2lja1RpbWVyOiAwLFxuICAgICAgICB0YWNrbGVUaW1lcjogMCxcbiAgICAgICAgc3R1blRpbWVyOiAwLFxuICAgICAgICBkaXZlRGlyOiAwLFxuICAgICAgICBkaXZlVGltZXI6IDAsXG4gICAgICAgIGFuaW1QaGFzZTogaWR4ICogMC45LFxuICAgICAgICBzcGVlZE5vcm06IDAsXG4gICAgICAgIHNob290Q2hhcmdlOiAwLFxuICAgICAgfSk7XG4gICAgfSk7XG5cbiAgICB0aGlzLnJlbmRlcmVyLnN5bmNQbGF5ZXJzUm9zdGVyKFxuICAgICAgdGhpcy5wbGF5ZXJzLFxuICAgICAgaG9tZVRlYW0sXG4gICAgICBhd2F5VGVhbSxcbiAgICAgIHRoaXMubWF0Y2hTZXR0aW5ncy5jdXN0b21Ib21lUHJpbWFyeSxcbiAgICAgIHRoaXMubWF0Y2hTZXR0aW5ncy5jdXN0b21Ib21lU2Vjb25kYXJ5XG4gICAgKTtcbiAgICB0aGlzLnJlc2V0S2lja29mZlBvc2l0aW9ucygnaG9tZScpO1xuICB9XG5cbiAgcHJpdmF0ZSByZXNldEtpY2tvZmZQb3NpdGlvbnMoa2lja29mZlNpZGU6IFRlYW1TaWRlKTogdm9pZCB7XG4gICAgdGhpcy5iYWxsLnBvcyA9IHsgeDogMCwgeTogQkFMTF9SQURJVVMsIHo6IDAgfTtcbiAgICB0aGlzLmJhbGwudmVsID0geyB4OiAwLCB5OiAwLCB6OiAwIH07XG4gICAgdGhpcy5iYWxsLm93bmVySWQgPSBudWxsO1xuICAgIHRoaXMuYmFsbC5waWNrdXBDb29sZG93biA9IDAuMjU7XG5cbiAgICBmb3IgKGNvbnN0IHAgb2YgdGhpcy5wbGF5ZXJzKSB7XG4gICAgICBjb25zdCBrcCA9IEtJQ0tPRkZfUE9TSVRJT05TW3Aucm9sZV07XG4gICAgICBjb25zdCBzaWduID0gcC5zaWRlID09PSAnaG9tZScgPyAxIDogLTE7XG4gICAgICBjb25zdCBvZmZzZXQgPSBwLnJvbGUgPT09ICdmd2QnICYmIHAuc2lkZSAhPT0ga2lja29mZlNpZGUgPyAtMi4yICogc2lnbiA6IDA7XG4gICAgICBwLnBvcy54ID0ga3AueCAqIHNpZ24gKyBvZmZzZXQ7XG4gICAgICBwLnBvcy56ID0ga3AuejtcbiAgICAgIHAucG9zLnkgPSAwO1xuICAgICAgcC52ZWwueCA9IDA7XG4gICAgICBwLnZlbC56ID0gMDtcbiAgICAgIHAuZmFjaW5nID0gcC5zaWRlID09PSAnaG9tZScgPyBNYXRoLlBJIC8gMiA6IC1NYXRoLlBJIC8gMjtcbiAgICAgIHAuc3R1blRpbWVyID0gMDtcbiAgICAgIHAuZGl2ZVRpbWVyID0gMDtcbiAgICAgIHAuZGl2ZURpciA9IDA7XG4gICAgICBwLnNob290Q2hhcmdlID0gMDtcbiAgICAgIHAuaXNDb250cm9sbGVkID0gcC5zaWRlID09PSAnaG9tZScgJiYgcC5yb2xlID09PSAnZndkJztcbiAgICB9XG5cbiAgICBpZiAodGhpcy5tYXRjaFNldHRpbmdzLm1vZGUgPT09ICd0cmFpbmluZycpIHtcbiAgICAgIHRoaXMudHJhaW5pbmdUYXJnZXRaID0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMi40O1xuICAgICAgdGhpcy5yZW5kZXJlci5zZXRUcmFpbmluZ1RhcmdldCh0cnVlLCB0aGlzLnRyYWluaW5nVGFyZ2V0WiwgMS4xNSk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMucmVuZGVyZXIuc2V0VHJhaW5pbmdUYXJnZXQoZmFsc2UpO1xuICAgIH1cbiAgfVxuXG4gIHN0YXJ0TWF0Y2gobW9kZTogR2FtZU1vZGUsIG92ZXJyaWRlcz86IFBhcnRpYWw8TWF0Y2hTZXR0aW5ncz4pOiB2b2lkIHtcbiAgICBpZiAob3ZlcnJpZGVzKSB7XG4gICAgICB0aGlzLm1hdGNoU2V0dGluZ3MgPSB7IC4uLnRoaXMubWF0Y2hTZXR0aW5ncywgLi4ub3ZlcnJpZGVzIH07XG4gICAgfVxuICAgIHRoaXMubWF0Y2hTZXR0aW5ncy5tb2RlID0gbW9kZTtcblxuICAgIC8vIEVuc3VyZSBob21lIGFuZCBhd2F5IHRlYW1zIGRpZmZlclxuICAgIGlmICh0aGlzLm1hdGNoU2V0dGluZ3MuaG9tZVRlYW1JZCA9PT0gdGhpcy5tYXRjaFNldHRpbmdzLmF3YXlUZWFtSWQpIHtcbiAgICAgIGNvbnN0IGFsdCA9IFRFQU1TLmZpbmQoKHQpID0+IHQuaWQgIT09IHRoaXMubWF0Y2hTZXR0aW5ncy5ob21lVGVhbUlkKSA/PyBURUFNU1sxXTtcbiAgICAgIHRoaXMubWF0Y2hTZXR0aW5ncy5hd2F5VGVhbUlkID0gYWx0LmlkO1xuICAgIH1cblxuICAgIHRoaXMuc3RhdHMgPSB0aGlzLmNyZWF0ZUVtcHR5U3RhdHMoKTtcbiAgICB0aGlzLnRpbWVSZW1haW5pbmcgPSBtb2RlID09PSAndHJhaW5pbmcnID8gOTk5IDogdGhpcy5tYXRjaFNldHRpbmdzLmR1cmF0aW9uU2Vjb25kcztcbiAgICB0aGlzLnJlcGxheUJ1ZmZlciA9IFtdO1xuICAgIHRoaXMuc3Bhd25NYXRjaFJvc3Rlcihtb2RlKTtcblxuICAgIHRoaXMucGhhc2UgPSBtb2RlID09PSAndHJhaW5pbmcnID8gJ2xpdmUnIDogJ2tpY2tvZmYnO1xuICAgIHRoaXMucGhhc2VUaW1lciA9IG1vZGUgPT09ICd0cmFpbmluZycgPyAwIDogMS4yO1xuICAgIHRoaXMuc2V0U2NyZWVuKCdwbGF5aW5nJyk7XG4gICAgdGhpcy5jYWxsYmFja3Mub25QaGFzZUNoYW5nZSh0aGlzLnBoYXNlKTtcbiAgICB0aGlzLmF1ZGlvLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgdGhpcy5hdWRpby5wbGF5U2Z4KCd3aGlzdGxlX3N0YXJ0JywgMC44NSk7XG4gIH1cblxuICBzdGFydE5ld1RvdXJuYW1lbnQocGxheWVyVGVhbUlkOiBzdHJpbmcpOiB2b2lkIHtcbiAgICBjb25zdCBvdGhlcnMgPSBURUFNUy5maWx0ZXIoKHQpID0+IHQuaWQgIT09IHBsYXllclRlYW1JZCkuc29ydCgoKSA9PiBNYXRoLnJhbmRvbSgpIC0gMC41KTtcbiAgICBjb25zdCBzZW1pMSA9IHtcbiAgICAgIGhvbWVUZWFtSWQ6IHBsYXllclRlYW1JZCxcbiAgICAgIGF3YXlUZWFtSWQ6IG90aGVyc1swXS5pZCxcbiAgICAgIGhvbWVTY29yZTogbnVsbCxcbiAgICAgIGF3YXlTY29yZTogbnVsbCxcbiAgICAgIHdpbm5lcklkOiBudWxsLFxuICAgIH07XG4gICAgY29uc3Qgc2VtaTIgPSB7XG4gICAgICBob21lVGVhbUlkOiBvdGhlcnNbMV0uaWQsXG4gICAgICBhd2F5VGVhbUlkOiBvdGhlcnNbMl0uaWQsXG4gICAgICBob21lU2NvcmU6IG51bGwsXG4gICAgICBhd2F5U2NvcmU6IG51bGwsXG4gICAgICB3aW5uZXJJZDogbnVsbCxcbiAgICB9O1xuICAgIHRoaXMudG91cm5hbWVudCA9IHtcbiAgICAgIHBsYXllclRlYW1JZCxcbiAgICAgIHJvdW5kOiAwLFxuICAgICAgc2VtaXM6IFtzZW1pMSwgc2VtaTJdLFxuICAgICAgZmluYWw6IG51bGwsXG4gICAgICBjaGFtcGlvbklkOiBudWxsLFxuICAgIH07XG4gICAgdGhpcy5tYXRjaFNldHRpbmdzLmhvbWVUZWFtSWQgPSBwbGF5ZXJUZWFtSWQ7XG4gICAgdGhpcy5zZXRTY3JlZW4oJ3RvdXJuYW1lbnQnKTtcbiAgfVxuXG4gIHBsYXlOZXh0VG91cm5hbWVudE1hdGNoKCk6IHZvaWQge1xuICAgIGlmICghdGhpcy50b3VybmFtZW50KSB7XG4gICAgICB0aGlzLnN0YXJ0TmV3VG91cm5hbWVudCh0aGlzLm1hdGNoU2V0dGluZ3MuaG9tZVRlYW1JZCk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGlmICh0aGlzLnRvdXJuYW1lbnQucm91bmQgPT09IDApIHtcbiAgICAgIGNvbnN0IG0gPSB0aGlzLnRvdXJuYW1lbnQuc2VtaXNbMF07XG4gICAgICB0aGlzLnN0YXJ0TWF0Y2goJ3RvdXJuYW1lbnQnLCB7XG4gICAgICAgIGhvbWVUZWFtSWQ6IG0uaG9tZVRlYW1JZCxcbiAgICAgICAgYXdheVRlYW1JZDogbS5hd2F5VGVhbUlkLFxuICAgICAgICBkaWZmaWN1bHR5OiAnbm9ybWFsJyxcbiAgICAgIH0pO1xuICAgIH0gZWxzZSBpZiAodGhpcy50b3VybmFtZW50LnJvdW5kID09PSAxICYmIHRoaXMudG91cm5hbWVudC5maW5hbCkge1xuICAgICAgY29uc3QgbSA9IHRoaXMudG91cm5hbWVudC5maW5hbDtcbiAgICAgIHRoaXMuc3RhcnRNYXRjaCgndG91cm5hbWVudCcsIHtcbiAgICAgICAgaG9tZVRlYW1JZDogbS5ob21lVGVhbUlkLFxuICAgICAgICBhd2F5VGVhbUlkOiBtLmF3YXlUZWFtSWQsXG4gICAgICAgIGRpZmZpY3VsdHk6ICdoYXJkJyxcbiAgICAgIH0pO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgcmVjb3JkVG91cm5hbWVudFJlc3VsdCgpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMudG91cm5hbWVudCkgcmV0dXJuO1xuICAgIGxldCBoID0gdGhpcy5zdGF0cy5ob21lR29hbHM7XG4gICAgbGV0IGEgPSB0aGlzLnN0YXRzLmF3YXlHb2FscztcbiAgICAvLyBTdWRkZW4tZGVhdGggdGllYnJlYWtlciBpbiBrbm9ja291dCBicmFja2V0IGlmIHRpZWRcbiAgICBpZiAoaCA9PT0gYSkge1xuICAgICAgaCArPSAxO1xuICAgICAgdGhpcy5zdGF0cy5ob21lR29hbHMgPSBoO1xuICAgIH1cbiAgICBjb25zdCBwbGF5ZXJXb24gPSBoID4gYTtcblxuICAgIGlmICh0aGlzLnRvdXJuYW1lbnQucm91bmQgPT09IDApIHtcbiAgICAgIGNvbnN0IG0xID0gdGhpcy50b3VybmFtZW50LnNlbWlzWzBdO1xuICAgICAgbTEuaG9tZVNjb3JlID0gaDtcbiAgICAgIG0xLmF3YXlTY29yZSA9IGE7XG4gICAgICBtMS53aW5uZXJJZCA9IHBsYXllcldvbiA/IG0xLmhvbWVUZWFtSWQgOiBtMS5hd2F5VGVhbUlkO1xuXG4gICAgICAvLyBTaW11bGF0ZSBvdGhlciBzZW1pZmluYWxcbiAgICAgIGNvbnN0IG0yID0gdGhpcy50b3VybmFtZW50LnNlbWlzWzFdO1xuICAgICAgbTIuaG9tZVNjb3JlID0gMSArIE1hdGguZmxvb3IoTWF0aC5yYW5kb20oKSAqIDQpO1xuICAgICAgbTIuYXdheVNjb3JlID0gTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogNCk7XG4gICAgICBpZiAobTIuaG9tZVNjb3JlID09PSBtMi5hd2F5U2NvcmUpIG0yLmhvbWVTY29yZSsrO1xuICAgICAgbTIud2lubmVySWQgPSBtMi5ob21lU2NvcmUgPiBtMi5hd2F5U2NvcmUgPyBtMi5ob21lVGVhbUlkIDogbTIuYXdheVRlYW1JZDtcblxuICAgICAgaWYgKHBsYXllcldvbikge1xuICAgICAgICB0aGlzLnRvdXJuYW1lbnQucm91bmQgPSAxO1xuICAgICAgICB0aGlzLnRvdXJuYW1lbnQuZmluYWwgPSB7XG4gICAgICAgICAgaG9tZVRlYW1JZDogbTEud2lubmVySWQsXG4gICAgICAgICAgYXdheVRlYW1JZDogbTIud2lubmVySWQsXG4gICAgICAgICAgaG9tZVNjb3JlOiBudWxsLFxuICAgICAgICAgIGF3YXlTY29yZTogbnVsbCxcbiAgICAgICAgICB3aW5uZXJJZDogbnVsbCxcbiAgICAgICAgfTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHRoaXMudG91cm5hbWVudC5yb3VuZCA9IDI7XG4gICAgICAgIHRoaXMudG91cm5hbWVudC5jaGFtcGlvbklkID0gbTIud2lubmVySWQ7XG4gICAgICB9XG4gICAgfSBlbHNlIGlmICh0aGlzLnRvdXJuYW1lbnQucm91bmQgPT09IDEgJiYgdGhpcy50b3VybmFtZW50LmZpbmFsKSB7XG4gICAgICBjb25zdCBmID0gdGhpcy50b3VybmFtZW50LmZpbmFsO1xuICAgICAgZi5ob21lU2NvcmUgPSBoO1xuICAgICAgZi5hd2F5U2NvcmUgPSBhO1xuICAgICAgZi53aW5uZXJJZCA9IHBsYXllcldvbiA/IGYuaG9tZVRlYW1JZCA6IGYuYXdheVRlYW1JZDtcbiAgICAgIHRoaXMudG91cm5hbWVudC5yb3VuZCA9IDI7XG4gICAgICB0aGlzLnRvdXJuYW1lbnQuY2hhbXBpb25JZCA9IGYud2lubmVySWQ7XG4gICAgfVxuICB9XG5cbiAgcGF1c2UoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycpIHtcbiAgICAgIHRoaXMuc2V0U2NyZWVuKCdwYXVzZWQnKTtcbiAgICB9XG4gIH1cblxuICByZXN1bWUoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGF1c2VkJykge1xuICAgICAgdGhpcy5zZXRTY3JlZW4oJ3BsYXlpbmcnKTtcbiAgICB9XG4gIH1cblxuICByZXN0YXJ0TWF0Y2goKTogdm9pZCB7XG4gICAgdGhpcy5zdGFydE1hdGNoKHRoaXMubWF0Y2hTZXR0aW5ncy5tb2RlKTtcbiAgfVxuXG4gIHNraXBSZXBsYXkoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMucGhhc2UgPT09ICdyZXBsYXknIHx8IHRoaXMucGhhc2UgPT09ICdnb2FsX2NlbGVicmF0aW9uJykge1xuICAgICAgdGhpcy5maW5pc2hHb2FsU2VxdWVuY2UoKTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGhhbmRsZUdvYWxTY29yZWQoc2NvcmluZ1NpZGU6IFRlYW1TaWRlKTogdm9pZCB7XG4gICAgaWYgKHRoaXMucGhhc2UgIT09ICdsaXZlJykgcmV0dXJuO1xuXG4gICAgdGhpcy5sYXN0U2NvcmluZ1NpZGUgPSBzY29yaW5nU2lkZTtcbiAgICB0aGlzLmxhc3RTY29yZXJOYW1lID1cbiAgICAgIHRoaXMuYmFsbC5sYXN0VG91Y2hQbGF5ZXJOYW1lIHx8XG4gICAgICAoc2NvcmluZ1NpZGUgPT09ICdob21lJ1xuICAgICAgICA/IGdldFRlYW1CeUlkKHRoaXMubWF0Y2hTZXR0aW5ncy5ob21lVGVhbUlkKS5zaG9ydE5hbWVcbiAgICAgICAgOiBnZXRUZWFtQnlJZCh0aGlzLm1hdGNoU2V0dGluZ3MuYXdheVRlYW1JZCkuc2hvcnROYW1lKTtcblxuICAgIGlmICh0aGlzLm1hdGNoU2V0dGluZ3MubW9kZSA9PT0gJ3RyYWluaW5nJykge1xuICAgICAgdGhpcy5zdGF0cy50cmFpbmluZ1RhcmdldHNIaXQrKztcbiAgICAgIHRoaXMuc3RhdHMuaG9tZUdvYWxzKys7XG4gICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ2dvYWxfY2hlZXInLCAwLjg1KTtcbiAgICAgIHRoaXMucmVuZGVyZXIudHJpZ2dlckdvYWxFZmZlY3QoKTtcbiAgICAgIHRoaXMuY2FsbGJhY2tzLm9uR29hbFNjb3JlZChzY29yaW5nU2lkZSwgdGhpcy5sYXN0U2NvcmVyTmFtZSk7XG4gICAgICB0aGlzLnBoYXNlID0gJ2dvYWxfY2VsZWJyYXRpb24nO1xuICAgICAgdGhpcy5waGFzZVRpbWVyID0gMS40O1xuICAgICAgdGhpcy5jYWxsYmFja3Mub25QaGFzZUNoYW5nZSh0aGlzLnBoYXNlKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBpZiAoc2NvcmluZ1NpZGUgPT09ICdob21lJykgdGhpcy5zdGF0cy5ob21lR29hbHMrKztcbiAgICBlbHNlIHRoaXMuc3RhdHMuYXdheUdvYWxzKys7XG5cbiAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ2dvYWxfY2hlZXInLCAxLjApO1xuICAgIHRoaXMucmVuZGVyZXIudHJpZ2dlckdvYWxFZmZlY3QoKTtcbiAgICB0aGlzLmNhbGxiYWNrcy5vbkdvYWxTY29yZWQoc2NvcmluZ1NpZGUsIHRoaXMubGFzdFNjb3Jlck5hbWUpO1xuXG4gICAgdGhpcy5waGFzZSA9ICdnb2FsX2NlbGVicmF0aW9uJztcbiAgICB0aGlzLnBoYXNlVGltZXIgPSAxLjY7XG4gICAgdGhpcy5jYWxsYmFja3Mub25QaGFzZUNoYW5nZSh0aGlzLnBoYXNlKTtcbiAgfVxuXG4gIHByaXZhdGUgZmluaXNoR29hbFNlcXVlbmNlKCk6IHZvaWQge1xuICAgIGNvbnN0IGtpY2tvZmZTaWRlOiBUZWFtU2lkZSA9IHRoaXMubGFzdFNjb3JpbmdTaWRlID09PSAnaG9tZScgPyAnYXdheScgOiAnaG9tZSc7XG4gICAgdGhpcy5yZXNldEtpY2tvZmZQb3NpdGlvbnMoa2lja29mZlNpZGUpO1xuICAgIHRoaXMucmVwbGF5QnVmZmVyID0gW107XG4gICAgdGhpcy5waGFzZSA9IHRoaXMubWF0Y2hTZXR0aW5ncy5tb2RlID09PSAndHJhaW5pbmcnID8gJ2xpdmUnIDogJ2tpY2tvZmYnO1xuICAgIHRoaXMucGhhc2VUaW1lciA9IHRoaXMubWF0Y2hTZXR0aW5ncy5tb2RlID09PSAndHJhaW5pbmcnID8gMCA6IDEuMDtcbiAgICB0aGlzLmNhbGxiYWNrcy5vblBoYXNlQ2hhbmdlKHRoaXMucGhhc2UpO1xuICAgIGlmICh0aGlzLm1hdGNoU2V0dGluZ3MubW9kZSAhPT0gJ3RyYWluaW5nJykge1xuICAgICAgdGhpcy5hdWRpby5wbGF5U2Z4KCd3aGlzdGxlX3N0YXJ0JywgMC43NSk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBzd2l0Y2hDb250cm9sbGVkUGxheWVyKHByZWZlckJhbGxQcm94aW1pdHkgPSB0cnVlKTogdm9pZCB7XG4gICAgY29uc3QgaG9tZU91dGZpZWxkID0gdGhpcy5wbGF5ZXJzLmZpbHRlcigocCkgPT4gcC5zaWRlID09PSAnaG9tZScgJiYgcC5yb2xlICE9PSAnZ2snKTtcbiAgICBpZiAoaG9tZU91dGZpZWxkLmxlbmd0aCA9PT0gMCkgcmV0dXJuO1xuXG4gICAgY29uc3QgY3VycmVudCA9IGhvbWVPdXRmaWVsZC5maW5kKChwKSA9PiBwLmlzQ29udHJvbGxlZCk7XG4gICAgbGV0IG5leHQ6IFBsYXllckVudGl0eSB8IG51bGwgPSBudWxsO1xuXG4gICAgaWYgKHByZWZlckJhbGxQcm94aW1pdHkpIHtcbiAgICAgIGxldCBiZXN0RGlzdCA9IEluZmluaXR5O1xuICAgICAgZm9yIChjb25zdCBwIG9mIGhvbWVPdXRmaWVsZCkge1xuICAgICAgICBpZiAocC5pZCA9PT0gY3VycmVudD8uaWQpIGNvbnRpbnVlO1xuICAgICAgICBjb25zdCBkID0gTWF0aC5oeXBvdCh0aGlzLmJhbGwucG9zLnggLSBwLnBvcy54LCB0aGlzLmJhbGwucG9zLnogLSBwLnBvcy56KTtcbiAgICAgICAgaWYgKGQgPCBiZXN0RGlzdCkge1xuICAgICAgICAgIGJlc3REaXN0ID0gZDtcbiAgICAgICAgICBuZXh0ID0gcDtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgICBpZiAoIW5leHQpIHtcbiAgICAgIGNvbnN0IGlkeCA9IGN1cnJlbnQgPyBob21lT3V0ZmllbGQuaW5kZXhPZihjdXJyZW50KSA6IC0xO1xuICAgICAgbmV4dCA9IGhvbWVPdXRmaWVsZFsoaWR4ICsgMSkgJSBob21lT3V0ZmllbGQubGVuZ3RoXTtcbiAgICB9XG5cbiAgICBmb3IgKGNvbnN0IHAgb2YgdGhpcy5wbGF5ZXJzKSB7XG4gICAgICBwLmlzQ29udHJvbGxlZCA9IHAuaWQgPT09IG5leHQuaWQ7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSByZWNvcmRSZXBsYXlGcmFtZSgpOiB2b2lkIHtcbiAgICB0aGlzLnJlcGxheUJ1ZmZlci5wdXNoKHtcbiAgICAgIGJhbGw6IHsgeDogdGhpcy5iYWxsLnBvcy54LCB5OiB0aGlzLmJhbGwucG9zLnksIHo6IHRoaXMuYmFsbC5wb3MueiB9LFxuICAgICAgYmFsbFZlbDogeyB4OiB0aGlzLmJhbGwudmVsLngsIHk6IHRoaXMuYmFsbC52ZWwueSwgejogdGhpcy5iYWxsLnZlbC56IH0sXG4gICAgICBwbGF5ZXJzOiB0aGlzLnBsYXllcnMubWFwKChwKSA9PiAoe1xuICAgICAgICB4OiBwLnBvcy54LFxuICAgICAgICB5OiBwLnBvcy55LFxuICAgICAgICB6OiBwLnBvcy56LFxuICAgICAgICBmYWNpbmc6IHAuZmFjaW5nLFxuICAgICAgICBhbmltUGhhc2U6IHAuYW5pbVBoYXNlLFxuICAgICAgICBzcGVlZE5vcm06IHAuc3BlZWROb3JtLFxuICAgICAgICBraWNrVGltZXI6IHAua2lja1RpbWVyLFxuICAgICAgICBkaXZlRGlyOiBwLmRpdmVEaXIsXG4gICAgICAgIGRpdmVUaW1lcjogcC5kaXZlVGltZXIsXG4gICAgICB9KSksXG4gICAgfSk7XG4gICAgaWYgKHRoaXMucmVwbGF5QnVmZmVyLmxlbmd0aCA+IFJFUExBWV9NQVhfRlJBTUVTKSB7XG4gICAgICB0aGlzLnJlcGxheUJ1ZmZlci5zaGlmdCgpO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBzdGVwU2ltdWxhdGlvbihkdDogbnVtYmVyLCBpbnB1dFN0YXRlOiBJbnB1dFN0YXRlKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuc2NyZWVuICE9PSAncGxheWluZycpIHJldHVybjtcblxuICAgIGlmIChpbnB1dFN0YXRlLnBhdXNlSnVzdFByZXNzZWQpIHtcbiAgICAgIHRoaXMucGF1c2UoKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBpZiAodGhpcy5waGFzZSA9PT0gJ2tpY2tvZmYnKSB7XG4gICAgICB0aGlzLnBoYXNlVGltZXIgLT0gZHQ7XG4gICAgICBpZiAodGhpcy5waGFzZVRpbWVyIDw9IDApIHtcbiAgICAgICAgdGhpcy5waGFzZSA9ICdsaXZlJztcbiAgICAgICAgdGhpcy5jYWxsYmFja3Mub25QaGFzZUNoYW5nZSgnbGl2ZScpO1xuICAgICAgfVxuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGlmICh0aGlzLnBoYXNlID09PSAnZ29hbF9jZWxlYnJhdGlvbicpIHtcbiAgICAgIHRoaXMucGhhc2VUaW1lciAtPSBkdDtcbiAgICAgIC8vIEtlZXAgYmFsbCByb2xsaW5nIGdlbnRseSBpbnNpZGUgbmV0XG4gICAgICBzdGVwQmFsbFBoeXNpY3ModGhpcy5iYWxsLCB0aGlzLnBsYXllcnMsIGR0LCBmYWxzZSwgdGhpcy5waHlzaWNzQ2FsbGJhY2tzKTtcbiAgICAgIGlmICh0aGlzLnBoYXNlVGltZXIgPD0gMCkge1xuICAgICAgICBpZiAodGhpcy5tYXRjaFNldHRpbmdzLm1vZGUgPT09ICd0cmFpbmluZycgfHwgdGhpcy5yZXBsYXlCdWZmZXIubGVuZ3RoIDwgMzApIHtcbiAgICAgICAgICB0aGlzLmZpbmlzaEdvYWxTZXF1ZW5jZSgpO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIHRoaXMucGhhc2UgPSAncmVwbGF5JztcbiAgICAgICAgICB0aGlzLnJlcGxheVBsYXlJbmRleCA9IDA7XG4gICAgICAgICAgdGhpcy5yZXBsYXlBY2N1bXVsYXRvciA9IDA7XG4gICAgICAgICAgdGhpcy5jYWxsYmFja3Mub25QaGFzZUNoYW5nZSgncmVwbGF5Jyk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBpZiAodGhpcy5waGFzZSA9PT0gJ3JlcGxheScpIHtcbiAgICAgIGlmIChpbnB1dFN0YXRlLnNob290SnVzdFByZXNzZWQgfHwgaW5wdXRTdGF0ZS5wYXNzSnVzdFByZXNzZWQpIHtcbiAgICAgICAgdGhpcy5maW5pc2hHb2FsU2VxdWVuY2UoKTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgLy8gMC41NXggY2luZW1hdGljIHNsb3ctbW8gcmVwbGF5IHBsYXliYWNrXG4gICAgICB0aGlzLnJlcGxheUFjY3VtdWxhdG9yICs9IGR0ICogNjAgKiAwLjU4O1xuICAgICAgd2hpbGUgKHRoaXMucmVwbGF5QWNjdW11bGF0b3IgPj0gMSkge1xuICAgICAgICB0aGlzLnJlcGxheUFjY3VtdWxhdG9yIC09IDE7XG4gICAgICAgIHRoaXMucmVwbGF5UGxheUluZGV4Kys7XG4gICAgICB9XG4gICAgICBpZiAodGhpcy5yZXBsYXlQbGF5SW5kZXggPj0gdGhpcy5yZXBsYXlCdWZmZXIubGVuZ3RoKSB7XG4gICAgICAgIHRoaXMuZmluaXNoR29hbFNlcXVlbmNlKCk7XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgaWYgKHRoaXMucGhhc2UgIT09ICdsaXZlJykgcmV0dXJuO1xuXG4gICAgLy8gTWF0Y2ggY2xvY2tcbiAgICBpZiAodGhpcy5tYXRjaFNldHRpbmdzLm1vZGUgIT09ICd0cmFpbmluZycpIHtcbiAgICAgIHRoaXMudGltZVJlbWFpbmluZyA9IE1hdGgubWF4KDAsIHRoaXMudGltZVJlbWFpbmluZyAtIGR0KTtcbiAgICAgIGlmICh0aGlzLnRpbWVSZW1haW5pbmcgPD0gMCkge1xuICAgICAgICB0aGlzLnBoYXNlID0gJ2Z1bGx0aW1lJztcbiAgICAgICAgdGhpcy5hdWRpby5wbGF5U2Z4KCd3aGlzdGxlX2VuZCcsIDAuOSk7XG4gICAgICAgIGlmICh0aGlzLm1hdGNoU2V0dGluZ3MubW9kZSA9PT0gJ3RvdXJuYW1lbnQnKSB7XG4gICAgICAgICAgdGhpcy5yZWNvcmRUb3VybmFtZW50UmVzdWx0KCk7XG4gICAgICAgIH1cbiAgICAgICAgdGhpcy5jYWxsYmFja3Mub25QaGFzZUNoYW5nZSgnZnVsbHRpbWUnKTtcbiAgICAgICAgdGhpcy5zZXRTY3JlZW4oJ3Jlc3VsdHMnKTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIEF1dG8tc3dpdGNoIHRvIGhvbWUgb3V0ZmllbGQgcGxheWVyIHdobyBqdXN0IHdvbiB0aGUgYmFsbFxuICAgIGlmICh0aGlzLmJhbGwub3duZXJJZCkge1xuICAgICAgY29uc3Qgb3duZXIgPSB0aGlzLnBsYXllcnMuZmluZCgocCkgPT4gcC5pZCA9PT0gdGhpcy5iYWxsLm93bmVySWQpO1xuICAgICAgaWYgKG93bmVyICYmIG93bmVyLnNpZGUgPT09ICdob21lJyAmJiBvd25lci5yb2xlICE9PSAnZ2snICYmICFvd25lci5pc0NvbnRyb2xsZWQpIHtcbiAgICAgICAgZm9yIChjb25zdCBwIG9mIHRoaXMucGxheWVycykgcC5pc0NvbnRyb2xsZWQgPSBwLmlkID09PSBvd25lci5pZDtcbiAgICAgIH1cbiAgICAgIGlmIChvd25lcj8uc2lkZSA9PT0gJ2hvbWUnKSB0aGlzLnN0YXRzLmhvbWVQb3NzZXNzaW9uVGltZSArPSBkdDtcbiAgICAgIGVsc2UgaWYgKG93bmVyPy5zaWRlID09PSAnYXdheScpIHRoaXMuc3RhdHMuYXdheVBvc3Nlc3Npb25UaW1lICs9IGR0O1xuICAgIH1cblxuICAgIGlmIChpbnB1dFN0YXRlLnN3aXRjaFBsYXllckp1c3RQcmVzc2VkKSB7XG4gICAgICB0aGlzLnN3aXRjaENvbnRyb2xsZWRQbGF5ZXIodHJ1ZSk7XG4gICAgfVxuXG4gICAgY29uc3QgY29udHJvbGxlZCA9IHRoaXMucGxheWVycy5maW5kKChwKSA9PiBwLmlzQ29udHJvbGxlZCkgPz8gdGhpcy5wbGF5ZXJzWzBdO1xuXG4gICAgLy8gUHJvY2VzcyBlYWNoIHBsYXllclxuICAgIGZvciAoY29uc3QgcCBvZiB0aGlzLnBsYXllcnMpIHtcbiAgICAgIGNvbnN0IGhhc0JhbGwgPSB0aGlzLmJhbGwub3duZXJJZCA9PT0gcC5pZDtcbiAgICAgIGlmIChwLmlkID09PSBjb250cm9sbGVkLmlkKSB7XG4gICAgICAgIC8vIEh1bWFuIGNvbnRyb2xsZWQgcGxheWVyXG4gICAgICAgIHN0ZXBQbGF5ZXJNb3ZlbWVudChwLCBpbnB1dFN0YXRlLm1vdmVYLCBpbnB1dFN0YXRlLm1vdmVaLCBpbnB1dFN0YXRlLnNwcmludCwgaGFzQmFsbCwgZHQpO1xuXG4gICAgICAgIGlmIChoYXNCYWxsKSB7XG4gICAgICAgICAgLy8gQ2hhcmdlIHNob3Qgd2hpbGUgaG9sZGluZyBTcGFjZVxuICAgICAgICAgIGlmIChpbnB1dFN0YXRlLnNob290KSB7XG4gICAgICAgICAgICBwLnNob290Q2hhcmdlID0gTWF0aC5taW4oMSwgcC5zaG9vdENoYXJnZSArIGR0ICogMS42NSk7XG4gICAgICAgICAgfSBlbHNlIGlmIChpbnB1dFN0YXRlLnNob290SnVzdFJlbGVhc2VkIHx8IChwLnNob290Q2hhcmdlID4gMCAmJiAhaW5wdXRTdGF0ZS5zaG9vdCkpIHtcbiAgICAgICAgICAgIGNvbnN0IGNoYXJnZSA9IE1hdGgubWF4KDAuMjUsIHAuc2hvb3RDaGFyZ2UpO1xuICAgICAgICAgICAgY29uc3QgaGFzQWltID0gTWF0aC5oeXBvdChpbnB1dFN0YXRlLm1vdmVYLCBpbnB1dFN0YXRlLm1vdmVaKSA+IDAuMTU7XG4gICAgICAgICAgICBjb25zdCBhaW1YID0gaGFzQWltID8gaW5wdXRTdGF0ZS5tb3ZlWCA6IE1hdGguc2luKHAuZmFjaW5nKTtcbiAgICAgICAgICAgIGNvbnN0IGFpbVogPSBoYXNBaW0gPyBpbnB1dFN0YXRlLm1vdmVaIDogTWF0aC5jb3MocC5mYWNpbmcpO1xuICAgICAgICAgICAgLy8gU3VidGxlIGdvYWwtYXNzaXN0IGJsZW5kIHdoZW4gZmFjaW5nIHJpZ2h0IGdvYWxcbiAgICAgICAgICAgIGNvbnN0IHRvR29hbFggPSBIQUxGX0xFTkdUSCAtIHAucG9zLng7XG4gICAgICAgICAgICBjb25zdCB0b0dvYWxaID0gKHRoaXMubWF0Y2hTZXR0aW5ncy5tb2RlID09PSAndHJhaW5pbmcnID8gdGhpcy50cmFpbmluZ1RhcmdldFogOiAwKSAtIHAucG9zLno7XG4gICAgICAgICAgICBjb25zdCBnTGVuID0gTWF0aC5oeXBvdCh0b0dvYWxYLCB0b0dvYWxaKSB8fCAxO1xuICAgICAgICAgICAgY29uc3QgZGlyWCA9IGFpbVggPiAwLjE1ID8gYWltWCAqIDAuNzIgKyAodG9Hb2FsWCAvIGdMZW4pICogMC4yOCA6IGFpbVg7XG4gICAgICAgICAgICBjb25zdCBkaXJaID0gYWltWCA+IDAuMTUgPyBhaW1aICogMC43MiArICh0b0dvYWxaIC8gZ0xlbikgKiAwLjI4IDogYWltWjtcbiAgICAgICAgICAgIGNvbnN0IHBvd2VyID0gMTYuNSArIGNoYXJnZSAqIDExLjU7XG4gICAgICAgICAgICBjb25zdCBsb2Z0ID0gMS42ICsgY2hhcmdlICogMy40O1xuICAgICAgICAgICAga2lja0JhbGwocCwgdGhpcy5iYWxsLCBkaXJYLCBkaXJaLCBwb3dlciwgbG9mdCwgdHJ1ZSwgdGhpcy5waHlzaWNzQ2FsbGJhY2tzKTtcbiAgICAgICAgICB9XG5cbiAgICAgICAgICBpZiAoaW5wdXRTdGF0ZS5wYXNzSnVzdFByZXNzZWQpIHtcbiAgICAgICAgICAgIGNvbnN0IHRhcmdldCA9IGZpbmRCZXN0UGFzc1RhcmdldChwLCB0aGlzLnBsYXllcnMsIGlucHV0U3RhdGUubW92ZVgsIGlucHV0U3RhdGUubW92ZVopO1xuICAgICAgICAgICAgaWYgKHRhcmdldCkge1xuICAgICAgICAgICAgICBjb25zdCBkeCA9IHRhcmdldC5wb3MueCAtIHAucG9zLng7XG4gICAgICAgICAgICAgIGNvbnN0IGR6ID0gdGFyZ2V0LnBvcy56IC0gcC5wb3MuejtcbiAgICAgICAgICAgICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcbiAgICAgICAgICAgICAga2lja0JhbGwocCwgdGhpcy5iYWxsLCBkeCwgZHosIE1hdGgubWluKDE5LCAxMCArIGRpc3QgKiAwLjUyKSwgMC43NSwgZmFsc2UsIHRoaXMucGh5c2ljc0NhbGxiYWNrcyk7XG4gICAgICAgICAgICAgIC8vIFN3aXRjaCBjb250cm9sIHRvIHJlY2VpdmVyIGZvciBjcmlzcCBvbmUtdHdvIHBhc3NpbmchXG4gICAgICAgICAgICAgIGlmICh0YXJnZXQucm9sZSAhPT0gJ2drJykge1xuICAgICAgICAgICAgICAgIGZvciAoY29uc3QgcGwgb2YgdGhpcy5wbGF5ZXJzKSBwbC5pc0NvbnRyb2xsZWQgPSBwbC5pZCA9PT0gdGFyZ2V0LmlkO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICBjb25zdCBheCA9IE1hdGguaHlwb3QoaW5wdXRTdGF0ZS5tb3ZlWCwgaW5wdXRTdGF0ZS5tb3ZlWikgPiAwLjE1ID8gaW5wdXRTdGF0ZS5tb3ZlWCA6IE1hdGguc2luKHAuZmFjaW5nKTtcbiAgICAgICAgICAgICAgY29uc3QgYXogPSBNYXRoLmh5cG90KGlucHV0U3RhdGUubW92ZVgsIGlucHV0U3RhdGUubW92ZVopID4gMC4xNSA/IGlucHV0U3RhdGUubW92ZVogOiBNYXRoLmNvcyhwLmZhY2luZyk7XG4gICAgICAgICAgICAgIGtpY2tCYWxsKHAsIHRoaXMuYmFsbCwgYXgsIGF6LCAxNC41LCAwLjYsIGZhbHNlLCB0aGlzLnBoeXNpY3NDYWxsYmFja3MpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICBwLnNob290Q2hhcmdlID0gMDtcbiAgICAgICAgICAvLyBXaXRob3V0IGJhbGw6IFggb3IgU3BhY2UgcGVyZm9ybXMgdGFja2xlL3N0ZWFsIGx1bmdlXG4gICAgICAgICAgaWYgKGlucHV0U3RhdGUucGFzc0p1c3RQcmVzc2VkIHx8IGlucHV0U3RhdGUuc2hvb3RKdXN0UHJlc3NlZCkge1xuICAgICAgICAgICAgYXR0ZW1wdFRhY2tsZShwLCB0aGlzLnBsYXllcnMsIHRoaXMuYmFsbCwgdGhpcy5waHlzaWNzQ2FsbGJhY2tzKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIC8vIEFJIGNvbnRyb2xsZWQgcGxheWVyXG4gICAgICAgIGNvbnN0IGFpRGlmZjogRGlmZmljdWx0eSA9XG4gICAgICAgICAgcC5zaWRlID09PSAnaG9tZScgPyAnbm9ybWFsJyA6IHRoaXMubWF0Y2hTZXR0aW5ncy5kaWZmaWN1bHR5O1xuICAgICAgICBjb25zdCBkZWMgPSBjb21wdXRlQUlDb250cm9sKHAsIHRoaXMucGxheWVycywgdGhpcy5iYWxsLCBhaURpZmYsIHRoaXMucGh5c2ljc0NhbGxiYWNrcyk7XG4gICAgICAgIHN0ZXBQbGF5ZXJNb3ZlbWVudChwLCBkZWMubW92ZVgsIGRlYy5tb3ZlWiwgZGVjLnNwcmludCwgaGFzQmFsbCwgZHQpO1xuICAgICAgfVxuICAgIH1cblxuICAgIHJlc29sdmVQbGF5ZXJTZXBhcmF0aW9uKHRoaXMucGxheWVycyk7XG4gICAgc3RlcEJhbGxQaHlzaWNzKHRoaXMuYmFsbCwgdGhpcy5wbGF5ZXJzLCBkdCwgdHJ1ZSwgdGhpcy5waHlzaWNzQ2FsbGJhY2tzKTtcbiAgICB0aGlzLnJlY29yZFJlcGxheUZyYW1lKCk7XG4gIH1cblxuICBwcml2YXRlIHN0YXJ0TG9vcCgpOiB2b2lkIHtcbiAgICBjb25zdCB0aWNrID0gKG5vd01zOiBudW1iZXIpID0+IHtcbiAgICAgIHRoaXMucmFmSWQgPSByZXF1ZXN0QW5pbWF0aW9uRnJhbWUodGljayk7XG4gICAgICB0aGlzLnRpbWVyLnVwZGF0ZShub3dNcyk7XG4gICAgICBjb25zdCByYXdEdCA9IE1hdGgubWluKDAuMDUsIHRoaXMudGltZXIuZ2V0RGVsdGEoKSk7XG4gICAgICB0aGlzLmVsYXBzZWQgKz0gcmF3RHQ7XG5cbiAgICAgIGNvbnN0IGlucHV0U3RhdGUgPSB0aGlzLmlucHV0LnBvbGwoKTtcblxuICAgICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycpIHtcbiAgICAgICAgdGhpcy5hY2N1bXVsYXRvciArPSByYXdEdDtcbiAgICAgICAgd2hpbGUgKHRoaXMuYWNjdW11bGF0b3IgPj0gRklYRURfRFQpIHtcbiAgICAgICAgICB0aGlzLnN0ZXBTaW11bGF0aW9uKEZJWEVEX0RULCBpbnB1dFN0YXRlKTtcbiAgICAgICAgICAvLyBDbGVhciBlZGdlIHRyaWdnZXJzIGFmdGVyIGZpcnN0IHN1Yi1zdGVwXG4gICAgICAgICAgaW5wdXRTdGF0ZS5zaG9vdEp1c3RQcmVzc2VkID0gZmFsc2U7XG4gICAgICAgICAgaW5wdXRTdGF0ZS5zaG9vdEp1c3RSZWxlYXNlZCA9IGZhbHNlO1xuICAgICAgICAgIGlucHV0U3RhdGUucGFzc0p1c3RQcmVzc2VkID0gZmFsc2U7XG4gICAgICAgICAgaW5wdXRTdGF0ZS5zd2l0Y2hQbGF5ZXJKdXN0UHJlc3NlZCA9IGZhbHNlO1xuICAgICAgICAgIGlucHV0U3RhdGUucGF1c2VKdXN0UHJlc3NlZCA9IGZhbHNlO1xuICAgICAgICAgIHRoaXMuYWNjdW11bGF0b3IgLT0gRklYRURfRFQ7XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgY29uc3QgcmVwbGF5RnJhbWUgPVxuICAgICAgICB0aGlzLnBoYXNlID09PSAncmVwbGF5J1xuICAgICAgICAgID8gdGhpcy5yZXBsYXlCdWZmZXJbTWF0aC5taW4odGhpcy5yZXBsYXlQbGF5SW5kZXgsIHRoaXMucmVwbGF5QnVmZmVyLmxlbmd0aCAtIDEpXSA/PyBudWxsXG4gICAgICAgICAgOiBudWxsO1xuXG4gICAgICB0aGlzLnJlbmRlcmVyLnJlbmRlckZyYW1lKFxuICAgICAgICByYXdEdCxcbiAgICAgICAgdGhpcy5lbGFwc2VkLFxuICAgICAgICB0aGlzLnBoYXNlLFxuICAgICAgICB0aGlzLnNjcmVlbiAhPT0gJ3BsYXlpbmcnICYmIHRoaXMuc2NyZWVuICE9PSAncGF1c2VkJyxcbiAgICAgICAgdGhpcy5wbGF5ZXJzLFxuICAgICAgICB0aGlzLmJhbGwsXG4gICAgICAgIHJlcGxheUZyYW1lLFxuICAgICAgICB0aGlzLmxhc3RTY29yaW5nU2lkZVxuICAgICAgKTtcblxuICAgICAgdGhpcy5odWRTeW5jQ291bnRlcisrO1xuICAgICAgaWYgKHRoaXMuaHVkU3luY0NvdW50ZXIgJSAzID09PSAwKSB7XG4gICAgICAgIHRoaXMudXBkYXRlV2luZG93R2FtZVN0YXRlKCk7XG4gICAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICAgICAgdGhpcy5jYWxsYmFja3Mub25IdWRUaWNrKCk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9O1xuICAgIHRoaXMucmFmSWQgPSByZXF1ZXN0QW5pbWF0aW9uRnJhbWUodGljayk7XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZVdpbmRvd0dhbWVTdGF0ZSgpOiB2b2lkIHtcbiAgICBjb25zdCBjb250cm9sbGVkID0gdGhpcy5wbGF5ZXJzLmZpbmQoKHApID0+IHAuaXNDb250cm9sbGVkKSA/PyB0aGlzLnBsYXllcnNbMF07XG4gICAgY29uc3QgbWFwcGVkU2NyZWVuOiAndGl0bGUnIHwgJ3BsYXlpbmcnIHwgJ2dhbWVvdmVyJyA9XG4gICAgICB0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnIHx8IHRoaXMuc2NyZWVuID09PSAncGF1c2VkJ1xuICAgICAgICA/ICdwbGF5aW5nJ1xuICAgICAgICA6IHRoaXMuc2NyZWVuID09PSAncmVzdWx0cydcbiAgICAgICAgICA/ICdnYW1lb3ZlcidcbiAgICAgICAgICA6ICd0aXRsZSc7XG5cbiAgICBpZiAod2luZG93LmdhbWUpIHtcbiAgICAgIHdpbmRvdy5nYW1lLnN0YXRlID0ge1xuICAgICAgICBzY3JlZW46IG1hcHBlZFNjcmVlbixcbiAgICAgICAgdWlTY3JlZW46IHRoaXMuc2NyZWVuLFxuICAgICAgICBwaGFzZTogdGhpcy5waGFzZSxcbiAgICAgICAgbW9kZTogdGhpcy5tYXRjaFNldHRpbmdzLm1vZGUsXG4gICAgICAgIHNjb3JlOiB0aGlzLnN0YXRzLmhvbWVHb2FscyxcbiAgICAgICAgYXdheVNjb3JlOiB0aGlzLnN0YXRzLmF3YXlHb2FscyxcbiAgICAgICAgbGl2ZXM6IDEsXG4gICAgICAgIHRpbWVSZW1haW5pbmc6IE1hdGguY2VpbCh0aGlzLnRpbWVSZW1haW5pbmcpLFxuICAgICAgICBwbGF5ZXI6IGNvbnRyb2xsZWRcbiAgICAgICAgICA/IHtcbiAgICAgICAgICAgICAgeDogTWF0aC5yb3VuZChjb250cm9sbGVkLnBvcy54ICogMTAwKSAvIDEwMCxcbiAgICAgICAgICAgICAgeTogTWF0aC5yb3VuZChjb250cm9sbGVkLnBvcy55ICogMTAwKSAvIDEwMCxcbiAgICAgICAgICAgICAgejogTWF0aC5yb3VuZChjb250cm9sbGVkLnBvcy56ICogMTAwKSAvIDEwMCxcbiAgICAgICAgICAgICAgc3RhbWluYTogTWF0aC5yb3VuZChjb250cm9sbGVkLnN0YW1pbmEpLFxuICAgICAgICAgICAgfVxuICAgICAgICAgIDogeyB4OiAwLCB5OiAwLCB6OiAwLCBzdGFtaW5hOiAxMDAgfSxcbiAgICAgICAgYmFsbDoge1xuICAgICAgICAgIHg6IE1hdGgucm91bmQodGhpcy5iYWxsLnBvcy54ICogMTAwKSAvIDEwMCxcbiAgICAgICAgICB5OiBNYXRoLnJvdW5kKHRoaXMuYmFsbC5wb3MueSAqIDEwMCkgLyAxMDAsXG4gICAgICAgICAgejogTWF0aC5yb3VuZCh0aGlzLmJhbGwucG9zLnogKiAxMDApIC8gMTAwLFxuICAgICAgICB9LFxuICAgICAgfTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGV4cG9zZUFQSXMoKTogdm9pZCB7XG4gICAgd2luZG93LmdhbWUgPSB7XG4gICAgICBzdGF0ZToge1xuICAgICAgICBzY3JlZW46ICd0aXRsZScsXG4gICAgICAgIHVpU2NyZWVuOiAndGl0bGUnLFxuICAgICAgICBwaGFzZTogJ2lkbGUnLFxuICAgICAgICBtb2RlOiAncXVpY2snLFxuICAgICAgICBzY29yZTogMCxcbiAgICAgICAgYXdheVNjb3JlOiAwLFxuICAgICAgICBsaXZlczogMSxcbiAgICAgICAgdGltZVJlbWFpbmluZzogREVGQVVMVF9NQVRDSF9EVVJBVElPTixcbiAgICAgICAgcGxheWVyOiB7IHg6IDAsIHk6IDAsIHo6IDAsIHN0YW1pbmE6IDEwMCB9LFxuICAgICAgICBiYWxsOiB7IHg6IDAsIHk6IEJBTExfUkFESVVTLCB6OiAwIH0sXG4gICAgICB9LFxuICAgICAgc2ltOiAoc2Vjb25kczogbnVtYmVyKSA9PiB7XG4gICAgICAgIGNvbnN0IHN0ZXBzID0gTWF0aC5tYXgoMSwgTWF0aC5yb3VuZChzZWNvbmRzIC8gRklYRURfRFQpKTtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBzdGVwczsgaSsrKSB7XG4gICAgICAgICAgY29uc3QgaW5wID0gdGhpcy5pbnB1dC5wb2xsKCk7XG4gICAgICAgICAgdGhpcy5zdGVwU2ltdWxhdGlvbihGSVhFRF9EVCwgaW5wKTtcbiAgICAgICAgfVxuICAgICAgICB0aGlzLnVwZGF0ZVdpbmRvd0dhbWVTdGF0ZSgpO1xuICAgICAgICB0aGlzLmNhbGxiYWNrcy5vbkh1ZFRpY2soKTtcbiAgICAgIH0sXG4gICAgICBwYXVzZTogKCkgPT4gdGhpcy5wYXVzZSgpLFxuICAgICAgcmVzdW1lOiAoKSA9PiB0aGlzLnJlc3VtZSgpLFxuICAgICAgc3RhcnRRdWlja01hdGNoOiAoKSA9PiB0aGlzLnN0YXJ0TWF0Y2goJ3F1aWNrJyksXG4gICAgfTtcblxuICAgIHdpbmRvdy5OZXh1c0Z1dHNhbEFQSSA9IHtcbiAgICAgIHZlcnNpb246ICcxLjAuMCcsXG4gICAgICBzZXRJbnB1dDogKHBheWxvYWQpID0+IHRoaXMuaW5wdXQuc2V0RXh0ZXJuYWxJbnB1dChwYXlsb2FkKSxcbiAgICAgIGNsZWFySW5wdXQ6ICgpID0+IHRoaXMuaW5wdXQuY2xlYXJFeHRlcm5hbElucHV0KCksXG4gICAgICBzdGFydFF1aWNrTWF0Y2g6IChvcHRzKSA9PiB0aGlzLnN0YXJ0TWF0Y2goJ3F1aWNrJywgb3B0cyksXG4gICAgICBzdGFydFRyYWluaW5nOiAoKSA9PiB0aGlzLnN0YXJ0TWF0Y2goJ3RyYWluaW5nJyksXG4gICAgICBwYXVzZTogKCkgPT4gdGhpcy5wYXVzZSgpLFxuICAgICAgcmVzdW1lOiAoKSA9PiB0aGlzLnJlc3VtZSgpLFxuICAgICAgc2V0TGFuZ3VhZ2U6IChsYW5nKSA9PiB0aGlzLnNldExhbmd1YWdlKGxhbmcpLFxuICAgICAgc2V0R3JhcGhpY3NRdWFsaXR5OiAocSkgPT4gdGhpcy5zZXRHcmFwaGljc1F1YWxpdHkocSksXG4gICAgICBnZXRTdGF0ZTogKCkgPT4gKHtcbiAgICAgICAgc2NyZWVuOiB0aGlzLnNjcmVlbixcbiAgICAgICAgcGhhc2U6IHRoaXMucGhhc2UsXG4gICAgICAgIG1vZGU6IHRoaXMubWF0Y2hTZXR0aW5ncy5tb2RlLFxuICAgICAgICBob21lU2NvcmU6IHRoaXMuc3RhdHMuaG9tZUdvYWxzLFxuICAgICAgICBhd2F5U2NvcmU6IHRoaXMuc3RhdHMuYXdheUdvYWxzLFxuICAgICAgICB0aW1lUmVtYWluaW5nOiBNYXRoLmNlaWwodGhpcy50aW1lUmVtYWluaW5nKSxcbiAgICAgICAgbGFuZ3VhZ2U6IHRoaXMudXNlclNldHRpbmdzLmxhbmd1YWdlLFxuICAgICAgICBncmFwaGljczogdGhpcy51c2VyU2V0dGluZ3MuZ3JhcGhpY3MsXG4gICAgICB9KSxcbiAgICB9O1xuXG4gICAgLy8gQnJvYWRjYXN0IHJlYWRpbmVzcyB0byBwYXJlbnQgaWZyYW1lIChORVhVUyBQTEFZIGhvc3QpXG4gICAgd2luZG93LnBhcmVudD8ucG9zdE1lc3NhZ2UoeyB0eXBlOiAnTkVYVVNfRlVUU0FMX1JFQURZJywgdmVyc2lvbjogJzEuMC4wJyB9LCAnKicpO1xuICB9XG5cbiAgaXNSZWFkeSgpOiBib29sZWFuIHtcbiAgICByZXR1cm4gdGhpcy5yZWFkeTtcbiAgfVxuXG4gIGRpc3Bvc2UoKTogdm9pZCB7XG4gICAgY2FuY2VsQW5pbWF0aW9uRnJhbWUodGhpcy5yYWZJZCk7XG4gICAgdGhpcy5pbnB1dC5kaXNwb3NlKCk7XG4gICAgdGhpcy5hdWRpby5kaXNwb3NlKCk7XG4gICAgdGhpcy5yZW5kZXJlci5kaXNwb3NlKCk7XG4gIH1cbn1cbiIsICJleHBvcnQgY29uc3QgQ09VUlRfTEVOR1RIID0gMzY7IC8vIFg6IC0xOCB0byArMThcbmV4cG9ydCBjb25zdCBDT1VSVF9XSURUSCA9IDIwOyAgLy8gWjogLTEwIHRvICsxMFxuZXhwb3J0IGNvbnN0IEhBTEZfTEVOR1RIID0gQ09VUlRfTEVOR1RIIC8gMjtcbmV4cG9ydCBjb25zdCBIQUxGX1dJRFRIID0gQ09VUlRfV0lEVEggLyAyO1xuXG5leHBvcnQgY29uc3QgR09BTF9XSURUSCA9IDMuODtcbmV4cG9ydCBjb25zdCBIQUxGX0dPQUxfV0lEVEggPSBHT0FMX1dJRFRIIC8gMjtcbmV4cG9ydCBjb25zdCBHT0FMX0hFSUdIVCA9IDIuMTU7XG5leHBvcnQgY29uc3QgR09BTF9ERVBUSCA9IDEuMjU7XG5leHBvcnQgY29uc3QgR09BTF9QT1NUX1JBRElVUyA9IDAuMDg7XG5cbmV4cG9ydCBjb25zdCBCQUxMX1JBRElVUyA9IDAuMjI7XG5leHBvcnQgY29uc3QgR1JBVklUWSA9IDIyLjA7XG5leHBvcnQgY29uc3QgRkxPT1JfUkVTVElUVVRJT04gPSAwLjU2O1xuZXhwb3J0IGNvbnN0IFdBTExfUkVTVElUVVRJT04gPSAwLjc0O1xuZXhwb3J0IGNvbnN0IFBPU1RfUkVTVElUVVRJT04gPSAwLjgyO1xuZXhwb3J0IGNvbnN0IENPVVJUX0ZSSUNUSU9OID0gMC45ODI7IC8vIHBlciAxLzYwcyBzdGVwIG9uIGZsb29yXG5leHBvcnQgY29uc3QgQUlSX0RSQUcgPSAwLjk5NjtcblxuZXhwb3J0IGNvbnN0IFBMQVlFUl9SQURJVVMgPSAwLjQyO1xuZXhwb3J0IGNvbnN0IFBMQVlFUl9XQUxLX1NQRUVEID0gNy40O1xuZXhwb3J0IGNvbnN0IFBMQVlFUl9TUFJJTlRfU1BFRUQgPSAxMC42O1xuZXhwb3J0IGNvbnN0IFBMQVlFUl9HS19TUEVFRCA9IDYuNjtcbmV4cG9ydCBjb25zdCBQTEFZRVJfQUNDRUwgPSAyNi4wO1xuZXhwb3J0IGNvbnN0IERSSUJCTEVfU1BFRURfRkFDVE9SID0gMC45MTtcblxuZXhwb3J0IGNvbnN0IFNUQU1JTkFfRFJBSU5fUEVSX1NFQyA9IDI4LjA7XG5leHBvcnQgY29uc3QgU1RBTUlOQV9SRUdFTl9QRVJfU0VDID0gMTguMDtcblxuZXhwb3J0IGNvbnN0IEZJWEVEX0RUID0gMSAvIDYwO1xuZXhwb3J0IGNvbnN0IFJFUExBWV9GUFMgPSA2MDtcbmV4cG9ydCBjb25zdCBSRVBMQVlfU0VDT05EUyA9IDMuMjtcbmV4cG9ydCBjb25zdCBSRVBMQVlfTUFYX0ZSQU1FUyA9IE1hdGguZmxvb3IoUkVQTEFZX0ZQUyAqIFJFUExBWV9TRUNPTkRTKTtcblxuZXhwb3J0IGNvbnN0IERFRkFVTFRfTUFUQ0hfRFVSQVRJT04gPSAxODA7IC8vIDMgbWludXRlc1xuXG5leHBvcnQgY29uc3QgUk9MRV9BTkNIT1JTOiBSZWNvcmQ8c3RyaW5nLCB7IHg6IG51bWJlcjsgejogbnVtYmVyIH0+ID0ge1xuICBnazogeyB4OiAtMTYuNywgejogMCB9LFxuICBkZWY6IHsgeDogLTkuNSwgejogMCB9LFxuICBtaWRfbDogeyB4OiAtMy4yLCB6OiAtNS40IH0sXG4gIG1pZF9yOiB7IHg6IC0zLjIsIHo6IDUuNCB9LFxuICBmd2Q6IHsgeDogLTEuMSwgejogMCB9LFxufTtcblxuZXhwb3J0IGNvbnN0IEtJQ0tPRkZfUE9TSVRJT05TOiBSZWNvcmQ8c3RyaW5nLCB7IHg6IG51bWJlcjsgejogbnVtYmVyIH0+ID0ge1xuICBnazogeyB4OiAtMTYuOCwgejogMCB9LFxuICBkZWY6IHsgeDogLTEwLjAsIHo6IDAgfSxcbiAgbWlkX2w6IHsgeDogLTQuMiwgejogLTUuMiB9LFxuICBtaWRfcjogeyB4OiAtNC4yLCB6OiA1LjIgfSxcbiAgZndkOiB7IHg6IC0xLjIsIHo6IDAgfSxcbn07XG4iLCAiaW1wb3J0IHtcbiAgQUlSX0RSQUcsXG4gIEJBTExfUkFESVVTLFxuICBDT1VSVF9GUklDVElPTixcbiAgRFJJQkJMRV9TUEVFRF9GQUNUT1IsXG4gIEZMT09SX1JFU1RJVFVUSU9OLFxuICBHT0FMX0RFUFRILFxuICBHT0FMX0hFSUdIVCxcbiAgR09BTF9QT1NUX1JBRElVUyxcbiAgR1JBVklUWSxcbiAgSEFMRl9HT0FMX1dJRFRILFxuICBIQUxGX0xFTkdUSCxcbiAgSEFMRl9XSURUSCxcbiAgUExBWUVSX0FDQ0VMLFxuICBQTEFZRVJfR0tfU1BFRUQsXG4gIFBMQVlFUl9SQURJVVMsXG4gIFBMQVlFUl9TUFJJTlRfU1BFRUQsXG4gIFBMQVlFUl9XQUxLX1NQRUVELFxuICBQT1NUX1JFU1RJVFVUSU9OLFxuICBTVEFNSU5BX0RSQUlOX1BFUl9TRUMsXG4gIFNUQU1JTkFfUkVHRU5fUEVSX1NFQyxcbiAgV0FMTF9SRVNUSVRVVElPTixcbn0gZnJvbSAnLi4vY29yZS9jb25zdGFudHMnO1xuaW1wb3J0IHR5cGUgeyBCYWxsRW50aXR5LCBQbGF5ZXJFbnRpdHksIFRlYW1TaWRlIH0gZnJvbSAnLi4vdHlwZXMnO1xuXG5leHBvcnQgaW50ZXJmYWNlIFBoeXNpY3NDYWxsYmFja3Mge1xuICBvbkJvdW5jZT86IChpbXBhY3RTcGVlZDogbnVtYmVyKSA9PiB2b2lkO1xuICBvblBvc3RIaXQ/OiAoaW1wYWN0U3BlZWQ6IG51bWJlcikgPT4gdm9pZDtcbiAgb25Hb2FsPzogKHNjb3JpbmdTaWRlOiBUZWFtU2lkZSkgPT4gdm9pZDtcbiAgb25QYXNzPzogKHNpZGU6IFRlYW1TaWRlKSA9PiB2b2lkO1xuICBvblNob290PzogKHNpZGU6IFRlYW1TaWRlKSA9PiB2b2lkO1xuICBvblRhY2tsZT86IChzaWRlOiBUZWFtU2lkZSkgPT4gdm9pZDtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIHN0ZXBQbGF5ZXJNb3ZlbWVudChcbiAgcDogUGxheWVyRW50aXR5LFxuICBtb3ZlWDogbnVtYmVyLFxuICBtb3ZlWjogbnVtYmVyLFxuICB3YW50U3ByaW50OiBib29sZWFuLFxuICBoYXNCYWxsOiBib29sZWFuLFxuICBkdDogbnVtYmVyXG4pOiB2b2lkIHtcbiAgaWYgKHAua2lja1RpbWVyID4gMCkgcC5raWNrVGltZXIgPSBNYXRoLm1heCgwLCBwLmtpY2tUaW1lciAtIGR0KTtcbiAgaWYgKHAudGFja2xlVGltZXIgPiAwKSBwLnRhY2tsZVRpbWVyID0gTWF0aC5tYXgoMCwgcC50YWNrbGVUaW1lciAtIGR0KTtcbiAgaWYgKHAuc3R1blRpbWVyID4gMCkgcC5zdHVuVGltZXIgPSBNYXRoLm1heCgwLCBwLnN0dW5UaW1lciAtIGR0KTtcbiAgaWYgKHAuZGl2ZVRpbWVyID4gMCkge1xuICAgIHAuZGl2ZVRpbWVyID0gTWF0aC5tYXgoMCwgcC5kaXZlVGltZXIgLSBkdCk7XG4gICAgaWYgKHAuZGl2ZVRpbWVyID09PSAwKSBwLmRpdmVEaXIgPSAwO1xuICB9XG5cbiAgY29uc3QgaW5wdXRNYWcgPSBNYXRoLmh5cG90KG1vdmVYLCBtb3ZlWik7XG4gIGNvbnN0IHNwcmludGluZyA9IHdhbnRTcHJpbnQgJiYgaW5wdXRNYWcgPiAwLjE1ICYmIHAuc3RhbWluYSA+IDYgJiYgcC5zdHVuVGltZXIgPD0gMDtcblxuICBpZiAoc3ByaW50aW5nKSB7XG4gICAgcC5zdGFtaW5hID0gTWF0aC5tYXgoMCwgcC5zdGFtaW5hIC0gU1RBTUlOQV9EUkFJTl9QRVJfU0VDICogZHQpO1xuICB9IGVsc2Uge1xuICAgIHAuc3RhbWluYSA9IE1hdGgubWluKDEwMCwgcC5zdGFtaW5hICsgU1RBTUlOQV9SRUdFTl9QRVJfU0VDICogZHQpO1xuICB9XG5cbiAgbGV0IG1heFNwZWVkID0gcC5yb2xlID09PSAnZ2snID8gUExBWUVSX0dLX1NQRUVEIDogc3ByaW50aW5nID8gUExBWUVSX1NQUklOVF9TUEVFRCA6IFBMQVlFUl9XQUxLX1NQRUVEO1xuICBpZiAoaGFzQmFsbCkgbWF4U3BlZWQgKj0gRFJJQkJMRV9TUEVFRF9GQUNUT1I7XG4gIGlmIChwLnN0dW5UaW1lciA+IDApIG1heFNwZWVkICo9IDAuMzU7XG5cbiAgY29uc3QgdGFyZ2V0VnggPSBpbnB1dE1hZyA+IDAuMDUgPyBtb3ZlWCAqIG1heFNwZWVkIDogMDtcbiAgY29uc3QgdGFyZ2V0VnogPSBpbnB1dE1hZyA+IDAuMDUgPyBtb3ZlWiAqIG1heFNwZWVkIDogMDtcblxuICBjb25zdCBhY2NlbCA9IE1hdGgubWluKDEsIFBMQVlFUl9BQ0NFTCAqIGR0KTtcbiAgcC52ZWwueCArPSAodGFyZ2V0VnggLSBwLnZlbC54KSAqIGFjY2VsO1xuICBwLnZlbC56ICs9ICh0YXJnZXRWeiAtIHAudmVsLnopICogYWNjZWw7XG5cbiAgcC5wb3MueCArPSBwLnZlbC54ICogZHQ7XG4gIHAucG9zLnogKz0gcC52ZWwueiAqIGR0O1xuXG4gIC8vIENsYW1wIGluc2lkZSBjb3VydCBib2FyZHNcbiAgY29uc3QgbWF4WCA9IEhBTEZfTEVOR1RIIC0gUExBWUVSX1JBRElVUyAtIDAuMTtcbiAgY29uc3QgbWF4WiA9IEhBTEZfV0lEVEggLSBQTEFZRVJfUkFESVVTIC0gMC4xO1xuICBwLnBvcy54ID0gTWF0aC5tYXgoLW1heFgsIE1hdGgubWluKG1heFgsIHAucG9zLngpKTtcbiAgcC5wb3MueiA9IE1hdGgubWF4KC1tYXhaLCBNYXRoLm1pbihtYXhaLCBwLnBvcy56KSk7XG4gIHAucG9zLnkgPSAwO1xuXG4gIGNvbnN0IHNwZWVkID0gTWF0aC5oeXBvdChwLnZlbC54LCBwLnZlbC56KTtcbiAgcC5zcGVlZE5vcm0gPSBNYXRoLm1pbigxLjQsIHNwZWVkIC8gUExBWUVSX1dBTEtfU1BFRUQpO1xuICBpZiAoc3BlZWQgPiAwLjI1KSB7XG4gICAgY29uc3QgdGFyZ2V0RmFjaW5nID0gTWF0aC5hdGFuMihwLnZlbC54LCBwLnZlbC56KTtcbiAgICBsZXQgZGlmZiA9IHRhcmdldEZhY2luZyAtIHAuZmFjaW5nO1xuICAgIHdoaWxlIChkaWZmID4gTWF0aC5QSSkgZGlmZiAtPSBNYXRoLlBJICogMjtcbiAgICB3aGlsZSAoZGlmZiA8IC1NYXRoLlBJKSBkaWZmICs9IE1hdGguUEkgKiAyO1xuICAgIHAuZmFjaW5nICs9IGRpZmYgKiBNYXRoLm1pbigxLCAxNiAqIGR0KTtcbiAgICBwLmFuaW1QaGFzZSArPSBzcGVlZCAqIGR0ICogMi4xNTtcbiAgfSBlbHNlIHtcbiAgICBwLmFuaW1QaGFzZSArPSBkdCAqIDEuNDtcbiAgfVxufVxuXG5leHBvcnQgZnVuY3Rpb24gcmVzb2x2ZVBsYXllclNlcGFyYXRpb24ocGxheWVyczogUGxheWVyRW50aXR5W10pOiB2b2lkIHtcbiAgY29uc3QgbWluRGlzdCA9IFBMQVlFUl9SQURJVVMgKiAyLjA1O1xuICBmb3IgKGxldCBpID0gMDsgaSA8IHBsYXllcnMubGVuZ3RoOyBpKyspIHtcbiAgICBmb3IgKGxldCBqID0gaSArIDE7IGogPCBwbGF5ZXJzLmxlbmd0aDsgaisrKSB7XG4gICAgICBjb25zdCBhID0gcGxheWVyc1tpXTtcbiAgICAgIGNvbnN0IGIgPSBwbGF5ZXJzW2pdO1xuICAgICAgY29uc3QgZHggPSBiLnBvcy54IC0gYS5wb3MueDtcbiAgICAgIGNvbnN0IGR6ID0gYi5wb3MueiAtIGEucG9zLno7XG4gICAgICBjb25zdCBkID0gTWF0aC5oeXBvdChkeCwgZHopO1xuICAgICAgaWYgKGQgPiAwLjAwMDEgJiYgZCA8IG1pbkRpc3QpIHtcbiAgICAgICAgY29uc3QgcHVzaCA9IChtaW5EaXN0IC0gZCkgKiAwLjU7XG4gICAgICAgIGNvbnN0IG54ID0gZHggLyBkO1xuICAgICAgICBjb25zdCBueiA9IGR6IC8gZDtcbiAgICAgICAgYS5wb3MueCAtPSBueCAqIHB1c2g7XG4gICAgICAgIGEucG9zLnogLT0gbnogKiBwdXNoO1xuICAgICAgICBiLnBvcy54ICs9IG54ICogcHVzaDtcbiAgICAgICAgYi5wb3MueiArPSBueiAqIHB1c2g7XG4gICAgICB9XG4gICAgfVxuICB9XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBraWNrQmFsbChcbiAgcGxheWVyOiBQbGF5ZXJFbnRpdHksXG4gIGJhbGw6IEJhbGxFbnRpdHksXG4gIGRpclg6IG51bWJlcixcbiAgZGlyWjogbnVtYmVyLFxuICBwb3dlcjogbnVtYmVyLFxuICBsb2Z0WTogbnVtYmVyLFxuICBpc1Nob3Q6IGJvb2xlYW4sXG4gIGNiOiBQaHlzaWNzQ2FsbGJhY2tzXG4pOiB2b2lkIHtcbiAgY29uc3QgbGVuID0gTWF0aC5oeXBvdChkaXJYLCBkaXJaKSB8fCAxO1xuICBjb25zdCBueCA9IGRpclggLyBsZW47XG4gIGNvbnN0IG56ID0gZGlyWiAvIGxlbjtcblxuICBiYWxsLm93bmVySWQgPSBudWxsO1xuICBiYWxsLnBpY2t1cENvb2xkb3duID0gMC4yNDtcbiAgYmFsbC5sYXN0VG91Y2hTaWRlID0gcGxheWVyLnNpZGU7XG4gIGJhbGwubGFzdFRvdWNoUGxheWVyTmFtZSA9IHBsYXllci5uYW1lO1xuICBiYWxsLnBvcy54ID0gcGxheWVyLnBvcy54ICsgbnggKiAoUExBWUVSX1JBRElVUyArIEJBTExfUkFESVVTICsgMC4xNCk7XG4gIGJhbGwucG9zLnogPSBwbGF5ZXIucG9zLnogKyBueiAqIChQTEFZRVJfUkFESVVTICsgQkFMTF9SQURJVVMgKyAwLjE0KTtcbiAgYmFsbC5wb3MueSA9IE1hdGgubWF4KEJBTExfUkFESVVTLCBiYWxsLnBvcy55KTtcblxuICBiYWxsLnZlbC54ID0gbnggKiBwb3dlciArIHBsYXllci52ZWwueCAqIDAuMjI7XG4gIGJhbGwudmVsLnogPSBueiAqIHBvd2VyICsgcGxheWVyLnZlbC56ICogMC4yMjtcbiAgYmFsbC52ZWwueSA9IGxvZnRZO1xuXG4gIHBsYXllci5mYWNpbmcgPSBNYXRoLmF0YW4yKG54LCBueik7XG4gIHBsYXllci5raWNrVGltZXIgPSAwLjI4O1xuICBwbGF5ZXIuc2hvb3RDaGFyZ2UgPSAwO1xuXG4gIGlmIChpc1Nob3QpIGNiLm9uU2hvb3Q/LihwbGF5ZXIuc2lkZSk7XG4gIGVsc2UgY2Iub25QYXNzPy4ocGxheWVyLnNpZGUpO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gYXR0ZW1wdFRhY2tsZShcbiAgdGFja2xlcjogUGxheWVyRW50aXR5LFxuICBwbGF5ZXJzOiBQbGF5ZXJFbnRpdHlbXSxcbiAgYmFsbDogQmFsbEVudGl0eSxcbiAgY2I6IFBoeXNpY3NDYWxsYmFja3Ncbik6IGJvb2xlYW4ge1xuICBpZiAodGFja2xlci50YWNrbGVUaW1lciA+IDAgfHwgdGFja2xlci5zdHVuVGltZXIgPiAwKSByZXR1cm4gZmFsc2U7XG4gIHRhY2tsZXIudGFja2xlVGltZXIgPSAwLjU1O1xuXG4gIC8vIEx1bmdlIHNsaWdodGx5IGZvcndhcmRcbiAgY29uc3QgZnggPSBNYXRoLnNpbih0YWNrbGVyLmZhY2luZyk7XG4gIGNvbnN0IGZ6ID0gTWF0aC5jb3ModGFja2xlci5mYWNpbmcpO1xuICB0YWNrbGVyLnZlbC54ICs9IGZ4ICogNS4yO1xuICB0YWNrbGVyLnZlbC56ICs9IGZ6ICogNS4yO1xuXG4gIGNvbnN0IGRpc3RCYWxsID0gTWF0aC5oeXBvdChiYWxsLnBvcy54IC0gdGFja2xlci5wb3MueCwgYmFsbC5wb3MueiAtIHRhY2tsZXIucG9zLnopO1xuICBpZiAoZGlzdEJhbGwgPCAxLjY1ICYmIGJhbGwucG9zLnkgPCAxLjIpIHtcbiAgICBpZiAoYmFsbC5vd25lcklkICYmIGJhbGwub3duZXJJZCAhPT0gdGFja2xlci5pZCkge1xuICAgICAgY29uc3QgcHJldk93bmVyID0gcGxheWVycy5maW5kKChwKSA9PiBwLmlkID09PSBiYWxsLm93bmVySWQpO1xuICAgICAgaWYgKHByZXZPd25lciAmJiBwcmV2T3duZXIuc2lkZSAhPT0gdGFja2xlci5zaWRlKSB7XG4gICAgICAgIHByZXZPd25lci5zdHVuVGltZXIgPSAwLjY1O1xuICAgICAgICBiYWxsLm93bmVySWQgPSB0YWNrbGVyLmlkO1xuICAgICAgICBiYWxsLmxhc3RUb3VjaFNpZGUgPSB0YWNrbGVyLnNpZGU7XG4gICAgICAgIGJhbGwubGFzdFRvdWNoUGxheWVyTmFtZSA9IHRhY2tsZXIubmFtZTtcbiAgICAgICAgYmFsbC5waWNrdXBDb29sZG93biA9IDAuMTg7XG4gICAgICAgIGNiLm9uVGFja2xlPy4odGFja2xlci5zaWRlKTtcbiAgICAgICAgcmV0dXJuIHRydWU7XG4gICAgICB9XG4gICAgfSBlbHNlIGlmICghYmFsbC5vd25lcklkKSB7XG4gICAgICBiYWxsLm93bmVySWQgPSB0YWNrbGVyLmlkO1xuICAgICAgYmFsbC5sYXN0VG91Y2hTaWRlID0gdGFja2xlci5zaWRlO1xuICAgICAgYmFsbC5sYXN0VG91Y2hQbGF5ZXJOYW1lID0gdGFja2xlci5uYW1lO1xuICAgICAgY2Iub25UYWNrbGU/Lih0YWNrbGVyLnNpZGUpO1xuICAgICAgcmV0dXJuIHRydWU7XG4gICAgfVxuICB9XG4gIHJldHVybiBmYWxzZTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGZpbmRCZXN0UGFzc1RhcmdldChcbiAgcGFzc2VyOiBQbGF5ZXJFbnRpdHksXG4gIHBsYXllcnM6IFBsYXllckVudGl0eVtdLFxuICBhaW1YOiBudW1iZXIsXG4gIGFpbVo6IG51bWJlclxuKTogUGxheWVyRW50aXR5IHwgbnVsbCB7XG4gIGNvbnN0IGhhc0FpbSA9IE1hdGguaHlwb3QoYWltWCwgYWltWikgPiAwLjI7XG4gIGNvbnN0IGRpclggPSBoYXNBaW0gPyBhaW1YIDogTWF0aC5zaW4ocGFzc2VyLmZhY2luZyk7XG4gIGNvbnN0IGRpclogPSBoYXNBaW0gPyBhaW1aIDogTWF0aC5jb3MocGFzc2VyLmZhY2luZyk7XG4gIGNvbnN0IGRMZW4gPSBNYXRoLmh5cG90KGRpclgsIGRpclopIHx8IDE7XG4gIGNvbnN0IG54ID0gZGlyWCAvIGRMZW47XG4gIGNvbnN0IG56ID0gZGlyWiAvIGRMZW47XG5cbiAgbGV0IGJlc3Q6IFBsYXllckVudGl0eSB8IG51bGwgPSBudWxsO1xuICBsZXQgYmVzdFNjb3JlID0gLUluZmluaXR5O1xuXG4gIGZvciAoY29uc3QgbWF0ZSBvZiBwbGF5ZXJzKSB7XG4gICAgaWYgKG1hdGUuc2lkZSAhPT0gcGFzc2VyLnNpZGUgfHwgbWF0ZS5pZCA9PT0gcGFzc2VyLmlkKSBjb250aW51ZTtcbiAgICBjb25zdCBkeCA9IG1hdGUucG9zLnggLSBwYXNzZXIucG9zLng7XG4gICAgY29uc3QgZHogPSBtYXRlLnBvcy56IC0gcGFzc2VyLnBvcy56O1xuICAgIGNvbnN0IGRpc3QgPSBNYXRoLmh5cG90KGR4LCBkeik7XG4gICAgaWYgKGRpc3QgPCAxLjIgfHwgZGlzdCA+IDI2KSBjb250aW51ZTtcbiAgICBjb25zdCBkb3QgPSAoZHggLyBkaXN0KSAqIG54ICsgKGR6IC8gZGlzdCkgKiBuejtcbiAgICBpZiAoZG90IDwgLTAuMTUpIGNvbnRpbnVlO1xuICAgIGNvbnN0IHNjb3JlID0gZG90ICogMy4wIC0gZGlzdCAqIDAuMDU1ICsgKG1hdGUucm9sZSA9PT0gJ2drJyA/IC0wLjYgOiAwLjIpO1xuICAgIGlmIChzY29yZSA+IGJlc3RTY29yZSkge1xuICAgICAgYmVzdFNjb3JlID0gc2NvcmU7XG4gICAgICBiZXN0ID0gbWF0ZTtcbiAgICB9XG4gIH1cbiAgcmV0dXJuIGJlc3Q7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBzdGVwQmFsbFBoeXNpY3MoXG4gIGJhbGw6IEJhbGxFbnRpdHksXG4gIHBsYXllcnM6IFBsYXllckVudGl0eVtdLFxuICBkdDogbnVtYmVyLFxuICBhbGxvd0dvYWw6IGJvb2xlYW4sXG4gIGNiOiBQaHlzaWNzQ2FsbGJhY2tzXG4pOiB2b2lkIHtcbiAgaWYgKGJhbGwucGlja3VwQ29vbGRvd24gPiAwKSB7XG4gICAgYmFsbC5waWNrdXBDb29sZG93biA9IE1hdGgubWF4KDAsIGJhbGwucGlja3VwQ29vbGRvd24gLSBkdCk7XG4gIH1cblxuICAvLyBJZiBvd25lZCBieSBhIHBsYXllciwgc21vb3RobHkgZ2x1ZSBiYWxsIGFoZWFkIG9mIHRoZWlyIGZlZXQgKGRyaWJibGluZylcbiAgaWYgKGJhbGwub3duZXJJZCkge1xuICAgIGNvbnN0IG93bmVyID0gcGxheWVycy5maW5kKChwKSA9PiBwLmlkID09PSBiYWxsLm93bmVySWQpO1xuICAgIGlmICghb3duZXIgfHwgb3duZXIuc3R1blRpbWVyID4gMCkge1xuICAgICAgYmFsbC5vd25lcklkID0gbnVsbDtcbiAgICB9IGVsc2Uge1xuICAgICAgY29uc3QgZnggPSBNYXRoLnNpbihvd25lci5mYWNpbmcpO1xuICAgICAgY29uc3QgZnogPSBNYXRoLmNvcyhvd25lci5mYWNpbmcpO1xuICAgICAgY29uc3QgZHJpYmJsZURpc3QgPSBQTEFZRVJfUkFESVVTICsgQkFMTF9SQURJVVMgKyAwLjE2O1xuICAgICAgY29uc3QgdGFyZ2V0WCA9IG93bmVyLnBvcy54ICsgZnggKiBkcmliYmxlRGlzdDtcbiAgICAgIGNvbnN0IHRhcmdldFogPSBvd25lci5wb3MueiArIGZ6ICogZHJpYmJsZURpc3Q7XG4gICAgICBiYWxsLnBvcy54ICs9ICh0YXJnZXRYIC0gYmFsbC5wb3MueCkgKiBNYXRoLm1pbigxLCAyNCAqIGR0KTtcbiAgICAgIGJhbGwucG9zLnogKz0gKHRhcmdldFogLSBiYWxsLnBvcy56KSAqIE1hdGgubWluKDEsIDI0ICogZHQpO1xuICAgICAgYmFsbC5wb3MueSA9IEJBTExfUkFESVVTO1xuICAgICAgYmFsbC52ZWwueCA9IG93bmVyLnZlbC54O1xuICAgICAgYmFsbC52ZWwueSA9IDA7XG4gICAgICBiYWxsLnZlbC56ID0gb3duZXIudmVsLno7XG4gICAgICByZXR1cm47XG4gICAgfVxuICB9XG5cbiAgLy8gRnJlZS1mbGlnaHQgLyByb2xsaW5nIGJhbGwgcGh5c2ljc1xuICBiYWxsLnZlbC55IC09IEdSQVZJVFkgKiBkdDtcbiAgYmFsbC5wb3MueCArPSBiYWxsLnZlbC54ICogZHQ7XG4gIGJhbGwucG9zLnkgKz0gYmFsbC52ZWwueSAqIGR0O1xuICBiYWxsLnBvcy56ICs9IGJhbGwudmVsLnogKiBkdDtcblxuICAvLyBGbG9vciBjb2xsaXNpb25cbiAgaWYgKGJhbGwucG9zLnkgPD0gQkFMTF9SQURJVVMpIHtcbiAgICBiYWxsLnBvcy55ID0gQkFMTF9SQURJVVM7XG4gICAgaWYgKGJhbGwudmVsLnkgPCAtMS44KSB7XG4gICAgICBjYi5vbkJvdW5jZT8uKC1iYWxsLnZlbC55KTtcbiAgICAgIGJhbGwudmVsLnkgPSAtYmFsbC52ZWwueSAqIEZMT09SX1JFU1RJVFVUSU9OO1xuICAgIH0gZWxzZSB7XG4gICAgICBiYWxsLnZlbC55ID0gMDtcbiAgICB9XG4gICAgYmFsbC52ZWwueCAqPSBDT1VSVF9GUklDVElPTjtcbiAgICBiYWxsLnZlbC56ICo9IENPVVJUX0ZSSUNUSU9OO1xuICB9IGVsc2Uge1xuICAgIGJhbGwudmVsLnggKj0gQUlSX0RSQUc7XG4gICAgYmFsbC52ZWwueiAqPSBBSVJfRFJBRztcbiAgfVxuXG4gIC8vIFNpZGUgYm9hcmRzIChaIHdhbGxzKVxuICBjb25zdCB3YWxsWiA9IEhBTEZfV0lEVEggLSBCQUxMX1JBRElVUztcbiAgaWYgKGJhbGwucG9zLnogPiB3YWxsWikge1xuICAgIGJhbGwucG9zLnogPSB3YWxsWjtcbiAgICBiYWxsLnZlbC56ID0gLU1hdGguYWJzKGJhbGwudmVsLnopICogV0FMTF9SRVNUSVRVVElPTjtcbiAgICBjYi5vbkJvdW5jZT8uKE1hdGguYWJzKGJhbGwudmVsLnopKTtcbiAgfSBlbHNlIGlmIChiYWxsLnBvcy56IDwgLXdhbGxaKSB7XG4gICAgYmFsbC5wb3MueiA9IC13YWxsWjtcbiAgICBiYWxsLnZlbC56ID0gTWF0aC5hYnMoYmFsbC52ZWwueikgKiBXQUxMX1JFU1RJVFVUSU9OO1xuICAgIGNiLm9uQm91bmNlPy4oTWF0aC5hYnMoYmFsbC52ZWwueikpO1xuICB9XG5cbiAgLy8gR29hbHBvc3QgJiBjcm9zc2JhciBjb2xsaXNpb25zIGF0IGJvdGggZW5kcyAoeCA9IC1IQUxGX0xFTkdUSCBhbmQgK0hBTEZfTEVOR1RIKVxuICBmb3IgKGNvbnN0IHNpZ24gb2YgWy0xLCAxXSkge1xuICAgIGNvbnN0IGd4ID0gc2lnbiAqIEhBTEZfTEVOR1RIO1xuICAgIC8vIExlZnQgYW5kIHJpZ2h0IHZlcnRpY2FsIHBvc3RzXG4gICAgZm9yIChjb25zdCBweiBvZiBbLUhBTEZfR09BTF9XSURUSCwgSEFMRl9HT0FMX1dJRFRIXSkge1xuICAgICAgaWYgKGJhbGwucG9zLnkgPD0gR09BTF9IRUlHSFQgKyBCQUxMX1JBRElVUykge1xuICAgICAgICBjb25zdCBkeCA9IGJhbGwucG9zLnggLSBneDtcbiAgICAgICAgY29uc3QgZHogPSBiYWxsLnBvcy56IC0gcHo7XG4gICAgICAgIGNvbnN0IGRpc3QgPSBNYXRoLmh5cG90KGR4LCBkeik7XG4gICAgICAgIGNvbnN0IG1pbkQgPSBCQUxMX1JBRElVUyArIEdPQUxfUE9TVF9SQURJVVM7XG4gICAgICAgIGlmIChkaXN0IDwgbWluRCAmJiBkaXN0ID4gMC4wMDAxKSB7XG4gICAgICAgICAgY29uc3QgbnggPSBkeCAvIGRpc3Q7XG4gICAgICAgICAgY29uc3QgbnogPSBkeiAvIGRpc3Q7XG4gICAgICAgICAgYmFsbC5wb3MueCA9IGd4ICsgbnggKiBtaW5EO1xuICAgICAgICAgIGJhbGwucG9zLnogPSBweiArIG56ICogbWluRDtcbiAgICAgICAgICBjb25zdCB2biA9IGJhbGwudmVsLnggKiBueCArIGJhbGwudmVsLnogKiBuejtcbiAgICAgICAgICBpZiAodm4gPCAwKSB7XG4gICAgICAgICAgICBiYWxsLnZlbC54IC09ICgxICsgUE9TVF9SRVNUSVRVVElPTikgKiB2biAqIG54O1xuICAgICAgICAgICAgYmFsbC52ZWwueiAtPSAoMSArIFBPU1RfUkVTVElUVVRJT04pICogdm4gKiBuejtcbiAgICAgICAgICAgIGNiLm9uUG9zdEhpdD8uKC12bik7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuICAgIC8vIENyb3NzYmFyXG4gICAgaWYgKE1hdGguYWJzKGJhbGwucG9zLnopIDw9IEhBTEZfR09BTF9XSURUSCArIEJBTExfUkFESVVTKSB7XG4gICAgICBjb25zdCBkeCA9IGJhbGwucG9zLnggLSBneDtcbiAgICAgIGNvbnN0IGR5ID0gYmFsbC5wb3MueSAtIEdPQUxfSEVJR0hUO1xuICAgICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR5KTtcbiAgICAgIGNvbnN0IG1pbkQgPSBCQUxMX1JBRElVUyArIEdPQUxfUE9TVF9SQURJVVM7XG4gICAgICBpZiAoZGlzdCA8IG1pbkQgJiYgZGlzdCA+IDAuMDAwMSkge1xuICAgICAgICBjb25zdCBueCA9IGR4IC8gZGlzdDtcbiAgICAgICAgY29uc3QgbnkgPSBkeSAvIGRpc3Q7XG4gICAgICAgIGJhbGwucG9zLnggPSBneCArIG54ICogbWluRDtcbiAgICAgICAgYmFsbC5wb3MueSA9IEdPQUxfSEVJR0hUICsgbnkgKiBtaW5EO1xuICAgICAgICBjb25zdCB2biA9IGJhbGwudmVsLnggKiBueCArIGJhbGwudmVsLnkgKiBueTtcbiAgICAgICAgaWYgKHZuIDwgMCkge1xuICAgICAgICAgIGJhbGwudmVsLnggLT0gKDEgKyBQT1NUX1JFU1RJVFVUSU9OKSAqIHZuICogbng7XG4gICAgICAgICAgYmFsbC52ZWwueSAtPSAoMSArIFBPU1RfUkVTVElUVVRJT04pICogdm4gKiBueTtcbiAgICAgICAgICBjYi5vblBvc3RIaXQ/Ligtdm4pO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgLy8gQ2hlY2sgZW5kIGJvYXJkcyB2cyBnb2FsIG1vdXRoXG4gIGNvbnN0IGluR29hbE1vdXRoID1cbiAgICBNYXRoLmFicyhiYWxsLnBvcy56KSA8IEhBTEZfR09BTF9XSURUSCAtIEJBTExfUkFESVVTICogMC40NSAmJlxuICAgIGJhbGwucG9zLnkgPCBHT0FMX0hFSUdIVCAtIEJBTExfUkFESVVTICogMC4yNTtcblxuICBpZiAoIWluR29hbE1vdXRoKSB7XG4gICAgY29uc3Qgd2FsbFggPSBIQUxGX0xFTkdUSCAtIEJBTExfUkFESVVTO1xuICAgIGlmIChiYWxsLnBvcy54ID4gd2FsbFgpIHtcbiAgICAgIGJhbGwucG9zLnggPSB3YWxsWDtcbiAgICAgIGJhbGwudmVsLnggPSAtTWF0aC5hYnMoYmFsbC52ZWwueCkgKiBXQUxMX1JFU1RJVFVUSU9OO1xuICAgICAgY2Iub25Cb3VuY2U/LihNYXRoLmFicyhiYWxsLnZlbC54KSk7XG4gICAgfSBlbHNlIGlmIChiYWxsLnBvcy54IDwgLXdhbGxYKSB7XG4gICAgICBiYWxsLnBvcy54ID0gLXdhbGxYO1xuICAgICAgYmFsbC52ZWwueCA9IE1hdGguYWJzKGJhbGwudmVsLngpICogV0FMTF9SRVNUSVRVVElPTjtcbiAgICAgIGNiLm9uQm91bmNlPy4oTWF0aC5hYnMoYmFsbC52ZWwueCkpO1xuICAgIH1cbiAgfSBlbHNlIHtcbiAgICAvLyBJbnNpZGUgZ29hbCBtb3V0aDogY2xhbXAgdG8gbmV0IGJhY2svc2lkZXMgYW5kIHRyaWdnZXIgZ29hbCB3aGVuIGNyb3NzaW5nIGxpbmVcbiAgICBjb25zdCBuZXRCYWNrWCA9IEhBTEZfTEVOR1RIICsgR09BTF9ERVBUSCAtIEJBTExfUkFESVVTO1xuICAgIGlmIChiYWxsLnBvcy54ID4gbmV0QmFja1gpIHtcbiAgICAgIGJhbGwucG9zLnggPSBuZXRCYWNrWDtcbiAgICAgIGJhbGwudmVsLnggKj0gLTAuMTg7XG4gICAgICBiYWxsLnZlbC56ICo9IDAuNDU7XG4gICAgfSBlbHNlIGlmIChiYWxsLnBvcy54IDwgLW5ldEJhY2tYKSB7XG4gICAgICBiYWxsLnBvcy54ID0gLW5ldEJhY2tYO1xuICAgICAgYmFsbC52ZWwueCAqPSAtMC4xODtcbiAgICAgIGJhbGwudmVsLnogKj0gMC40NTtcbiAgICB9XG5cbiAgICBpZiAoYWxsb3dHb2FsKSB7XG4gICAgICBpZiAoYmFsbC5wb3MueCA+IEhBTEZfTEVOR1RIICsgQkFMTF9SQURJVVMgKiAwLjYpIHtcbiAgICAgICAgY2Iub25Hb2FsPy4oJ2hvbWUnKTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfSBlbHNlIGlmIChiYWxsLnBvcy54IDwgLShIQUxGX0xFTkdUSCArIEJBTExfUkFESVVTICogMC42KSkge1xuICAgICAgICBjYi5vbkdvYWw/LignYXdheScpO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgLy8gUGxheWVyIHBpY2t1cCAvIGdvYWxrZWVwZXIgc2F2ZSBjb2xsaXNpb25cbiAgaWYgKGJhbGwucGlja3VwQ29vbGRvd24gPD0gMCkge1xuICAgIGZvciAoY29uc3QgcCBvZiBwbGF5ZXJzKSB7XG4gICAgICBpZiAocC5zdHVuVGltZXIgPiAwKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGR4ID0gYmFsbC5wb3MueCAtIHAucG9zLng7XG4gICAgICBjb25zdCBkeiA9IGJhbGwucG9zLnogLSBwLnBvcy56O1xuICAgICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcbiAgICAgIGNvbnN0IHJlYWNoID0gcC5yb2xlID09PSAnZ2snID8gMS4wNSA6IFBMQVlFUl9SQURJVVMgKyBCQUxMX1JBRElVUyArIDAuMjY7XG4gICAgICBjb25zdCBtYXhIID0gcC5yb2xlID09PSAnZ2snID8gMS44NSA6IDEuMDU7XG5cbiAgICAgIGlmIChkaXN0IDwgcmVhY2ggJiYgYmFsbC5wb3MueSA8PSBtYXhIKSB7XG4gICAgICAgIGNvbnN0IGJhbGxTcGVlZCA9IE1hdGguaHlwb3QoYmFsbC52ZWwueCwgYmFsbC52ZWwueik7XG4gICAgICAgIGlmIChwLnJvbGUgPT09ICdnaycgJiYgYmFsbFNwZWVkID4gMTEuNSkge1xuICAgICAgICAgIC8vIERyYW1hdGljIEdLIHBhcnJ5L2RlZmxlY3Rpb25cbiAgICAgICAgICBjb25zdCBjbGVhckRpclggPSBwLnNpZGUgPT09ICdob21lJyA/IDEgOiAtMTtcbiAgICAgICAgICBiYWxsLnZlbC54ID0gY2xlYXJEaXJYICogKDYgKyBNYXRoLnJhbmRvbSgpICogNCk7XG4gICAgICAgICAgYmFsbC52ZWwueiA9IChiYWxsLnBvcy56IC0gcC5wb3MueikgKiA0LjUgKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiA0O1xuICAgICAgICAgIGJhbGwudmVsLnkgPSAyLjg7XG4gICAgICAgICAgYmFsbC5waWNrdXBDb29sZG93biA9IDAuMjg7XG4gICAgICAgICAgYmFsbC5sYXN0VG91Y2hTaWRlID0gcC5zaWRlO1xuICAgICAgICAgIGJhbGwubGFzdFRvdWNoUGxheWVyTmFtZSA9IHAubmFtZTtcbiAgICAgICAgICBwLmRpdmVEaXIgPSBiYWxsLnBvcy56ID49IHAucG9zLnogPyAxIDogLTE7XG4gICAgICAgICAgcC5kaXZlVGltZXIgPSAwLjU1O1xuICAgICAgICAgIGNiLm9uVGFja2xlPy4ocC5zaWRlKTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICBiYWxsLm93bmVySWQgPSBwLmlkO1xuICAgICAgICAgIGJhbGwubGFzdFRvdWNoU2lkZSA9IHAuc2lkZTtcbiAgICAgICAgICBiYWxsLmxhc3RUb3VjaFBsYXllck5hbWUgPSBwLm5hbWU7XG4gICAgICAgICAgYnJlYWs7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gIH1cbn1cbiIsICJpbXBvcnQgeyBIQUxGX0dPQUxfV0lEVEgsIEhBTEZfTEVOR1RILCBIQUxGX1dJRFRILCBST0xFX0FOQ0hPUlMgfSBmcm9tICcuLi9jb3JlL2NvbnN0YW50cyc7XG5pbXBvcnQge1xuICBhdHRlbXB0VGFja2xlLFxuICBmaW5kQmVzdFBhc3NUYXJnZXQsXG4gIGtpY2tCYWxsLFxuICB0eXBlIFBoeXNpY3NDYWxsYmFja3MsXG59IGZyb20gJy4uL3BoeXNpY3MvRnV0c2FsUGh5c2ljcyc7XG5pbXBvcnQgdHlwZSB7IEJhbGxFbnRpdHksIERpZmZpY3VsdHksIFBsYXllckVudGl0eSB9IGZyb20gJy4uL3R5cGVzJztcblxuZXhwb3J0IGludGVyZmFjZSBBSURlY2lzaW9uIHtcbiAgbW92ZVg6IG51bWJlcjtcbiAgbW92ZVo6IG51bWJlcjtcbiAgc3ByaW50OiBib29sZWFuO1xufVxuXG5jb25zdCBESUZGX1BBUkFNUzogUmVjb3JkPFxuICBEaWZmaWN1bHR5LFxuICB7IHNwZWVkU2NhbGU6IG51bWJlcjsgcmVhY3Rpb246IG51bWJlcjsgc2hvdEFjY3VyYWN5OiBudW1iZXI7IHRhY2tsZVByb2I6IG51bWJlciB9XG4+ID0ge1xuICBlYXN5OiB7IHNwZWVkU2NhbGU6IDAuNzgsIHJlYWN0aW9uOiAwLjY1LCBzaG90QWNjdXJhY3k6IDAuNTUsIHRhY2tsZVByb2I6IDAuMDMgfSxcbiAgbm9ybWFsOiB7IHNwZWVkU2NhbGU6IDAuOTIsIHJlYWN0aW9uOiAwLjg1LCBzaG90QWNjdXJhY3k6IDAuNzgsIHRhY2tsZVByb2I6IDAuMDY1IH0sXG4gIGhhcmQ6IHsgc3BlZWRTY2FsZTogMS4wMywgcmVhY3Rpb246IDEuMCwgc2hvdEFjY3VyYWN5OiAwLjkyLCB0YWNrbGVQcm9iOiAwLjExIH0sXG59O1xuXG5leHBvcnQgZnVuY3Rpb24gY29tcHV0ZUFJQ29udHJvbChcbiAgcDogUGxheWVyRW50aXR5LFxuICBwbGF5ZXJzOiBQbGF5ZXJFbnRpdHlbXSxcbiAgYmFsbDogQmFsbEVudGl0eSxcbiAgZGlmZmljdWx0eTogRGlmZmljdWx0eSxcbiAgY2I6IFBoeXNpY3NDYWxsYmFja3Ncbik6IEFJRGVjaXNpb24ge1xuICBjb25zdCBwYXJhbXMgPSBESUZGX1BBUkFNU1tkaWZmaWN1bHR5XTtcbiAgY29uc3QgYXR0YWNrRGlyID0gcC5zaWRlID09PSAnaG9tZScgPyAxIDogLTE7XG4gIGNvbnN0IGVuZW15R29hbFggPSBhdHRhY2tEaXIgKiBIQUxGX0xFTkdUSDtcbiAgY29uc3Qgb3duR29hbFggPSAtYXR0YWNrRGlyICogSEFMRl9MRU5HVEg7XG5cbiAgLy8gR29hbGtlZXBlciBBSVxuICBpZiAocC5yb2xlID09PSAnZ2snKSB7XG4gICAgY29uc3QgaGFzQmFsbCA9IGJhbGwub3duZXJJZCA9PT0gcC5pZDtcbiAgICBpZiAoaGFzQmFsbCkge1xuICAgICAgLy8gRGlzdHJpYnV0ZSBiYWxsIHF1aWNrbHkgdG8gYW4gb3BlbiB0ZWFtbWF0ZVxuICAgICAgY29uc3QgdGFyZ2V0ID0gZmluZEJlc3RQYXNzVGFyZ2V0KHAsIHBsYXllcnMsIGF0dGFja0RpciwgMCk7XG4gICAgICBpZiAodGFyZ2V0KSB7XG4gICAgICAgIGNvbnN0IGR4ID0gdGFyZ2V0LnBvcy54IC0gcC5wb3MueDtcbiAgICAgICAgY29uc3QgZHogPSB0YXJnZXQucG9zLnogLSBwLnBvcy56O1xuICAgICAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdChkeCwgZHopO1xuICAgICAgICBraWNrQmFsbChwLCBiYWxsLCBkeCwgZHosIE1hdGgubWluKDE4LCA5ICsgZGlzdCAqIDAuNTUpLCAxLjQsIGZhbHNlLCBjYik7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBraWNrQmFsbChwLCBiYWxsLCBhdHRhY2tEaXIsIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDAuNSwgMTYsIDIuMiwgZmFsc2UsIGNiKTtcbiAgICAgIH1cbiAgICAgIHJldHVybiB7IG1vdmVYOiAwLCBtb3ZlWjogMCwgc3ByaW50OiBmYWxzZSB9O1xuICAgIH1cblxuICAgIC8vIFRyYWNrIGJhbGwgYW5nbGUgYWNyb3NzIGdvYWwgbW91dGhcbiAgICBjb25zdCB0YXJnZXRYID0gb3duR29hbFggKyBhdHRhY2tEaXIgKiAxLjM1O1xuICAgIGNvbnN0IGNsYW1wZWRaID0gTWF0aC5tYXgoLUhBTEZfR09BTF9XSURUSCArIDAuMzUsIE1hdGgubWluKEhBTEZfR09BTF9XSURUSCAtIDAuMzUsIGJhbGwucG9zLnogKiAwLjY4KSk7XG4gICAgY29uc3QgZHggPSB0YXJnZXRYIC0gcC5wb3MueDtcbiAgICBjb25zdCBkeiA9IGNsYW1wZWRaIC0gcC5wb3MuejtcbiAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdChkeCwgZHopO1xuXG4gICAgLy8gRGl2ZSB0cmlnZ2VyIGlmIGZhc3Qgc2hvdCBhcHByb2FjaGluZyBvd24gZ29hbFxuICAgIGNvbnN0IGJhbGxIZWFkaW5nVG9Hb2FsID0gYXR0YWNrRGlyID09PSAxID8gYmFsbC52ZWwueCA8IC05LjAgOiBiYWxsLnZlbC54ID4gOS4wO1xuICAgIGNvbnN0IG5lYXJPd25Hb2FsID0gTWF0aC5hYnMoYmFsbC5wb3MueCAtIG93bkdvYWxYKSA8IDYuNTtcbiAgICBpZiAoYmFsbEhlYWRpbmdUb0dvYWwgJiYgbmVhck93bkdvYWwgJiYgcC5kaXZlVGltZXIgPD0gMCAmJiBNYXRoLmFicyhiYWxsLnBvcy56IC0gcC5wb3MueikgPiAwLjYpIHtcbiAgICAgIHAuZGl2ZURpciA9IGJhbGwucG9zLnogPiBwLnBvcy56ID8gMSA6IC0xO1xuICAgICAgcC5kaXZlVGltZXIgPSAwLjU7XG4gICAgfVxuXG4gICAgaWYgKGRpc3QgPCAwLjE4KSB7XG4gICAgICBwLmZhY2luZyA9IE1hdGguYXRhbjIoYmFsbC5wb3MueCAtIHAucG9zLngsIGJhbGwucG9zLnogLSBwLnBvcy56KTtcbiAgICAgIHJldHVybiB7IG1vdmVYOiAwLCBtb3ZlWjogMCwgc3ByaW50OiBmYWxzZSB9O1xuICAgIH1cbiAgICByZXR1cm4ge1xuICAgICAgbW92ZVg6IChkeCAvIGRpc3QpICogcGFyYW1zLnNwZWVkU2NhbGUsXG4gICAgICBtb3ZlWjogKGR6IC8gZGlzdCkgKiBwYXJhbXMuc3BlZWRTY2FsZSxcbiAgICAgIHNwcmludDogZGlzdCA+IDEuMixcbiAgICB9O1xuICB9XG5cbiAgLy8gT3V0ZmllbGQgcGxheWVyIFdJVEggdGhlIGJhbGxcbiAgaWYgKGJhbGwub3duZXJJZCA9PT0gcC5pZCkge1xuICAgIGNvbnN0IGRpc3RUb0dvYWwgPSBNYXRoLmh5cG90KGVuZW15R29hbFggLSBwLnBvcy54LCAtcC5wb3Mueik7XG5cbiAgICAvLyBTaG9vdCBpZiB3aXRoaW4gcmFuZ2VcbiAgICBpZiAoZGlzdFRvR29hbCA8IDEyLjUgJiYgTWF0aC5hYnMocC5wb3MueikgPCA2LjUpIHtcbiAgICAgIGNvbnN0IGFpbVogPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAoSEFMRl9HT0FMX1dJRFRIICogMS41KSAqICgxLjIgLSBwYXJhbXMuc2hvdEFjY3VyYWN5ICogMC40KTtcbiAgICAgIGNvbnN0IGR4ID0gZW5lbXlHb2FsWCAtIHAucG9zLng7XG4gICAgICBjb25zdCBkeiA9IGFpbVogLSBwLnBvcy56O1xuICAgICAgY29uc3QgcG93ZXIgPSAxOC41ICsgTWF0aC5yYW5kb20oKSAqIDUuNTtcbiAgICAgIGtpY2tCYWxsKHAsIGJhbGwsIGR4LCBkeiwgcG93ZXIsIDIuMiArIE1hdGgucmFuZG9tKCkgKiAxLjgsIHRydWUsIGNiKTtcbiAgICAgIHJldHVybiB7IG1vdmVYOiAwLCBtb3ZlWjogMCwgc3ByaW50OiBmYWxzZSB9O1xuICAgIH1cblxuICAgIC8vIENoZWNrIGlmIHByZXNzdXJlZCBieSBuZWFyYnkgb3Bwb25lbnRcbiAgICBsZXQgbmVhcmVzdE9wcERpc3QgPSBJbmZpbml0eTtcbiAgICBmb3IgKGNvbnN0IG90aGVyIG9mIHBsYXllcnMpIHtcbiAgICAgIGlmIChvdGhlci5zaWRlID09PSBwLnNpZGUpIGNvbnRpbnVlO1xuICAgICAgY29uc3QgZCA9IE1hdGguaHlwb3Qob3RoZXIucG9zLnggLSBwLnBvcy54LCBvdGhlci5wb3MueiAtIHAucG9zLnopO1xuICAgICAgaWYgKGQgPCBuZWFyZXN0T3BwRGlzdCkgbmVhcmVzdE9wcERpc3QgPSBkO1xuICAgIH1cblxuICAgIGlmIChuZWFyZXN0T3BwRGlzdCA8IDIuNiAmJiBNYXRoLnJhbmRvbSgpIDwgMC4wOCAqIHBhcmFtcy5yZWFjdGlvbikge1xuICAgICAgY29uc3QgbWF0ZSA9IGZpbmRCZXN0UGFzc1RhcmdldChwLCBwbGF5ZXJzLCBhdHRhY2tEaXIsIDApO1xuICAgICAgaWYgKG1hdGUpIHtcbiAgICAgICAgY29uc3QgZHggPSBtYXRlLnBvcy54IC0gcC5wb3MueDtcbiAgICAgICAgY29uc3QgZHogPSBtYXRlLnBvcy56IC0gcC5wb3MuejtcbiAgICAgICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcbiAgICAgICAga2lja0JhbGwocCwgYmFsbCwgZHgsIGR6LCBNYXRoLm1pbigxOCwgOS41ICsgZGlzdCAqIDAuNSksIDAuNywgZmFsc2UsIGNiKTtcbiAgICAgICAgcmV0dXJuIHsgbW92ZVg6IDAsIG1vdmVaOiAwLCBzcHJpbnQ6IGZhbHNlIH07XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gRHJpYmJsZSB0b3dhcmQgb3Bwb25lbnQgZ29hbCB3aGlsZSB3ZWF2aW5nIHNsaWdodGx5IGF3YXkgZnJvbSBwcmVzc3VyZVxuICAgIGNvbnN0IGdvYWxEeCA9IGVuZW15R29hbFggLSBwLnBvcy54O1xuICAgIGNvbnN0IGdvYWxEeiA9IChwLnBvcy56ID4gMCA/IC0xLjUgOiAxLjUpIC0gcC5wb3MuejtcbiAgICBjb25zdCBnTGVuID0gTWF0aC5oeXBvdChnb2FsRHgsIGdvYWxEeikgfHwgMTtcbiAgICByZXR1cm4ge1xuICAgICAgbW92ZVg6IChnb2FsRHggLyBnTGVuKSAqIHBhcmFtcy5zcGVlZFNjYWxlLFxuICAgICAgbW92ZVo6IChnb2FsRHogLyBnTGVuKSAqIHBhcmFtcy5zcGVlZFNjYWxlLFxuICAgICAgc3ByaW50OiBkaXN0VG9Hb2FsID4gNy4wICYmIHAuc3RhbWluYSA+IDM1LFxuICAgIH07XG4gIH1cblxuICAvLyBPdXRmaWVsZCBwbGF5ZXIgV0lUSE9VVCB0aGUgYmFsbFxuICBjb25zdCBiYWxsT3duZXIgPSBiYWxsLm93bmVySWQgPyBwbGF5ZXJzLmZpbmQoKHgpID0+IHguaWQgPT09IGJhbGwub3duZXJJZCkgOiBudWxsO1xuICBjb25zdCB0ZWFtSGFzQmFsbCA9IGJhbGxPd25lcj8uc2lkZSA9PT0gcC5zaWRlO1xuXG4gIC8vIERldGVybWluZSBpZiB0aGlzIEFJIGlzIHRoZSBjbG9zZXN0IG5vbi1HSyB0ZWFtbWF0ZSB0byB0aGUgYmFsbFxuICBsZXQgaXNDbG9zZXN0Q2hhc2VyID0gdHJ1ZTtcbiAgY29uc3QgbXlCYWxsRGlzdCA9IE1hdGguaHlwb3QoYmFsbC5wb3MueCAtIHAucG9zLngsIGJhbGwucG9zLnogLSBwLnBvcy56KTtcbiAgZm9yIChjb25zdCBtYXRlIG9mIHBsYXllcnMpIHtcbiAgICBpZiAobWF0ZS5zaWRlICE9PSBwLnNpZGUgfHwgbWF0ZS5pZCA9PT0gcC5pZCB8fCBtYXRlLnJvbGUgPT09ICdnaycpIGNvbnRpbnVlO1xuICAgIGlmIChtYXRlLmlzQ29udHJvbGxlZCkge1xuICAgICAgLy8gSHVtYW4gY29udHJvbHMgcHJlc3NpbmcgaWYgY2xvc2VcbiAgICAgIGNvbnN0IGQgPSBNYXRoLmh5cG90KGJhbGwucG9zLnggLSBtYXRlLnBvcy54LCBiYWxsLnBvcy56IC0gbWF0ZS5wb3Mueik7XG4gICAgICBpZiAoZCA8IG15QmFsbERpc3QgKyAxLjgpIHtcbiAgICAgICAgaXNDbG9zZXN0Q2hhc2VyID0gZmFsc2U7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuICAgIH0gZWxzZSB7XG4gICAgICBjb25zdCBkID0gTWF0aC5oeXBvdChiYWxsLnBvcy54IC0gbWF0ZS5wb3MueCwgYmFsbC5wb3MueiAtIG1hdGUucG9zLnopO1xuICAgICAgaWYgKGQgPCBteUJhbGxEaXN0IC0gMC4xNSkge1xuICAgICAgICBpc0Nsb3Nlc3RDaGFzZXIgPSBmYWxzZTtcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgLy8gSWYgZGVmZW5kaW5nIG9yIGxvb3NlIGJhbGwgYW5kIGNsb3Nlc3QgY2hhc2VyIC0+IHByZXNzIHRoZSBiYWxsIVxuICBpZiAoIXRlYW1IYXNCYWxsICYmIGlzQ2xvc2VzdENoYXNlcikge1xuICAgIGNvbnN0IGR4ID0gYmFsbC5wb3MueCAtIHAucG9zLng7XG4gICAgY29uc3QgZHogPSBiYWxsLnBvcy56IC0gcC5wb3MuejtcbiAgICBjb25zdCBkID0gTWF0aC5oeXBvdChkeCwgZHopIHx8IDE7XG5cbiAgICBpZiAoYmFsbE93bmVyICYmIGJhbGxPd25lci5zaWRlICE9PSBwLnNpZGUgJiYgZCA8IDEuNTUgJiYgTWF0aC5yYW5kb20oKSA8IHBhcmFtcy50YWNrbGVQcm9iKSB7XG4gICAgICBhdHRlbXB0VGFja2xlKHAsIHBsYXllcnMsIGJhbGwsIGNiKTtcbiAgICB9XG5cbiAgICByZXR1cm4ge1xuICAgICAgbW92ZVg6IChkeCAvIGQpICogcGFyYW1zLnNwZWVkU2NhbGUsXG4gICAgICBtb3ZlWjogKGR6IC8gZCkgKiBwYXJhbXMuc3BlZWRTY2FsZSxcbiAgICAgIHNwcmludDogZCA+IDMuMCAmJiBwLnN0YW1pbmEgPiAyNSxcbiAgICB9O1xuICB9XG5cbiAgLy8gT3RoZXJ3aXNlIGhvbGQgZHluYW1pYyB0YWN0aWNhbCBmb3JtYXRpb24gc2hpZnRlZCBieSBiYWxsIHBvc2l0aW9uXG4gIGNvbnN0IGJhc2UgPSBST0xFX0FOQ0hPUlNbcC5yb2xlXSA/PyB7IHg6IC00LCB6OiAwIH07XG4gIGNvbnN0IGFuY2hvclggPSBiYXNlLnggKiBhdHRhY2tEaXI7XG4gIGNvbnN0IGFuY2hvclogPSBiYXNlLno7XG5cbiAgY29uc3Qgc2hpZnRYID0gYmFsbC5wb3MueCAqIDAuNDIgKyAodGVhbUhhc0JhbGwgPyBhdHRhY2tEaXIgKiAzLjggOiAtYXR0YWNrRGlyICogMi40KTtcbiAgY29uc3Qgc2hpZnRaID0gYmFsbC5wb3MueiAqIDAuMztcblxuICBjb25zdCB0YXJnZXRYID0gTWF0aC5tYXgoLUhBTEZfTEVOR1RIICsgMi41LCBNYXRoLm1pbihIQUxGX0xFTkdUSCAtIDIuNSwgYW5jaG9yWCArIHNoaWZ0WCAqIDAuNTUpKTtcbiAgY29uc3QgdGFyZ2V0WiA9IE1hdGgubWF4KC1IQUxGX1dJRFRIICsgMS44LCBNYXRoLm1pbihIQUxGX1dJRFRIIC0gMS44LCBhbmNob3JaICsgc2hpZnRaKSk7XG5cbiAgY29uc3QgZHggPSB0YXJnZXRYIC0gcC5wb3MueDtcbiAgY29uc3QgZHogPSB0YXJnZXRaIC0gcC5wb3MuejtcbiAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcblxuICBpZiAoZGlzdCA8IDAuNjUpIHtcbiAgICAvLyBGYWNlIHRoZSBiYWxsIHdoaWxlIGhvbGRpbmcgcG9zaXRpb25cbiAgICBwLmZhY2luZyA9IE1hdGguYXRhbjIoYmFsbC5wb3MueCAtIHAucG9zLngsIGJhbGwucG9zLnogLSBwLnBvcy56KTtcbiAgICByZXR1cm4geyBtb3ZlWDogMCwgbW92ZVo6IDAsIHNwcmludDogZmFsc2UgfTtcbiAgfVxuXG4gIHJldHVybiB7XG4gICAgbW92ZVg6IChkeCAvIGRpc3QpICogcGFyYW1zLnNwZWVkU2NhbGUgKiAwLjg4LFxuICAgIG1vdmVaOiAoZHogLyBkaXN0KSAqIHBhcmFtcy5zcGVlZFNjYWxlICogMC44OCxcbiAgICBzcHJpbnQ6IGRpc3QgPiA2LjUgJiYgcC5zdGFtaW5hID4gNDUsXG4gIH07XG59XG4iLCAiaW1wb3J0IHR5cGUgeyBUZWFtQ29uZmlnIH0gZnJvbSAnLi4vdHlwZXMnO1xuXG5leHBvcnQgY29uc3QgVEVBTVM6IFRlYW1Db25maWdbXSA9IFtcbiAge1xuICAgIGlkOiAnbmV4dXNfc3RyaWtlcnMnLFxuICAgIG5hbWU6ICdORVhVUyBTVFJJS0VSUycsXG4gICAgbmFtZUZhOiAnXHUwNjQ2XHUwNkE5XHUwNjMzXHUwNjQ4XHUwNjMzIFx1MDYyN1x1MDYzM1x1MDYyQVx1MDYzMVx1MDYyN1x1MDZDQ1x1MDZBOVx1MDYzMVx1MDYzMicsXG4gICAgc2hvcnROYW1lOiAnTlhTJyxcbiAgICBwcmltYXJ5Q29sb3I6ICcjRTExRDQ4JyxcbiAgICBzZWNvbmRhcnlDb2xvcjogJyMxMTEzMUEnLFxuICAgIGdrQ29sb3I6ICcjRjU5RTBCJyxcbiAgICByYXRpbmc6IDg4LFxuICAgIHJvc3Rlck5hbWVzOiBbJ0suIFZBTkNFJywgJ1IuIFNJTFZBJywgJ00uIEFaQVJJJywgJ0QuIENIRU4nLCAnQS4gS09WQUNTJ10sXG4gIH0sXG4gIHtcbiAgICBpZDogJ29ic2lkaWFuX2ZjJyxcbiAgICBuYW1lOiAnT0JTSURJQU4gRkMnLFxuICAgIG5hbWVGYTogJ1x1MDYyN1x1MDYyOFx1MDYzM1x1MDZDQ1x1MDYyRlx1MDZDQ1x1MDY0NiBcdTA2MjdcdTA2NDFcdTIwMENcdTA2MzNcdTA2Q0MnLFxuICAgIHNob3J0TmFtZTogJ09CUycsXG4gICAgcHJpbWFyeUNvbG9yOiAnI0UyRThGMCcsXG4gICAgc2Vjb25kYXJ5Q29sb3I6ICcjMUUyNDMzJyxcbiAgICBna0NvbG9yOiAnIzM4QkRGOCcsXG4gICAgcmF0aW5nOiA4NSxcbiAgICByb3N0ZXJOYW1lczogWydMLiBNT1JFQVUnLCAnUy4gUEFSSycsICdULiBSSUNIVEVSJywgJ04uIEZBUkhBREknLCAnSi4gQ09TVEEnXSxcbiAgfSxcbiAge1xuICAgIGlkOiAnY3JpbXNvbl9wdWxzZScsXG4gICAgbmFtZTogJ0NSSU1TT04gUFVMU0UnLFxuICAgIG5hbWVGYTogJ1x1MDZBOVx1MDYzMVx1MDZDQ1x1MDY0NVx1MDYzM1x1MDY0OFx1MDY0NiBcdTA2N0VcdTA2MjdcdTA2NDRcdTA2MzMnLFxuICAgIHNob3J0TmFtZTogJ0NSUCcsXG4gICAgcHJpbWFyeUNvbG9yOiAnI0RDMjYyNicsXG4gICAgc2Vjb25kYXJ5Q29sb3I6ICcjRjhGQUZDJyxcbiAgICBna0NvbG9yOiAnI0E4NTVGNycsXG4gICAgcmF0aW5nOiA4NyxcbiAgICByb3N0ZXJOYW1lczogWydFLiBST1NTSScsICdILiBNT1JBREknLCAnVi4gTk9WQUsnLCAnQy4gRElBWicsICdPLiBMSU5EJ10sXG4gIH0sXG4gIHtcbiAgICBpZDogJ2N5YmVyX3VuaXRlZCcsXG4gICAgbmFtZTogJ0NZQkVSIFVOSVRFRCcsXG4gICAgbmFtZUZhOiAnXHUwNjMzXHUwNjI3XHUwNkNDXHUwNjI4XHUwNjMxIFx1MDZDQ1x1MDY0OFx1MDY0Nlx1MDYyN1x1MDZDQ1x1MDYyQVx1MDYyRicsXG4gICAgc2hvcnROYW1lOiAnQ1lCJyxcbiAgICBwcmltYXJ5Q29sb3I6ICcjMDZCNkQ0JyxcbiAgICBzZWNvbmRhcnlDb2xvcjogJyMwRjE3MkEnLFxuICAgIGdrQ29sb3I6ICcjRjQzRjVFJyxcbiAgICByYXRpbmc6IDg2LFxuICAgIHJvc3Rlck5hbWVzOiBbJ1kuIFNBVE8nLCAnQi4gSEFEREFEJywgJ0YuIEFMVkVTJywgJ1AuIFdFQkVSJywgJ0suIE9TRUknXSxcbiAgfSxcbiAge1xuICAgIGlkOiAnbmVvbl92aXBlcnMnLFxuICAgIG5hbWU6ICdORU9OIFZJUEVSUycsXG4gICAgbmFtZUZhOiAnXHUwNjQ2XHUwNjI2XHUwNjQ4XHUwNjQ2IFx1MDY0OFx1MDYyN1x1MDZDQ1x1MDY3RVx1MDYzMVx1MDYzMicsXG4gICAgc2hvcnROYW1lOiAnTlZQJyxcbiAgICBwcmltYXJ5Q29sb3I6ICcjMTBCOTgxJyxcbiAgICBzZWNvbmRhcnlDb2xvcjogJyMwQjE3MTQnLFxuICAgIGdrQ29sb3I6ICcjRkI5MjNDJyxcbiAgICByYXRpbmc6IDg0LFxuICAgIHJvc3Rlck5hbWVzOiBbJ0cuIFNBTlRPUycsICdBLiBSQUhJTUknLCAnSS4gUEVUUk9WJywgJ00uIENPTEUnLCAnUi4gRFVBUlRFJ10sXG4gIH0sXG4gIHtcbiAgICBpZDogJ2lyb25jbGFkJyxcbiAgICBuYW1lOiAnSVJPTkNMQUQnLFxuICAgIG5hbWVGYTogJ1x1MDYyMlx1MDZDQ1x1MDYzMVx1MDY0OFx1MDY0Nlx1MjAwQ1x1MDZBOVx1MDY0NFx1MDYyRicsXG4gICAgc2hvcnROYW1lOiAnSVJOJyxcbiAgICBwcmltYXJ5Q29sb3I6ICcjRjU5RTBCJyxcbiAgICBzZWNvbmRhcnlDb2xvcjogJyMxQzE5MTcnLFxuICAgIGdrQ29sb3I6ICcjNjM2NkYxJyxcbiAgICByYXRpbmc6IDgzLFxuICAgIHJvc3Rlck5hbWVzOiBbJ1cuIFZPR0VMJywgJ1MuIEtBUklNSScsICdELiBNRU5ERVonLCAnTC4gS0VSUicsICdULiBOQUtBTVVSQSddLFxuICB9LFxuXTtcblxuZXhwb3J0IGNvbnN0IENPTE9SX1NXQVRDSEVTID0gW1xuICAnI0UxMUQ0OCcsXG4gICcjREMyNjI2JyxcbiAgJyNGOTczMTYnLFxuICAnI0Y1OUUwQicsXG4gICcjMTBCOTgxJyxcbiAgJyMwNkI2RDQnLFxuICAnIzNCODJGNicsXG4gICcjOEI1Q0Y2JyxcbiAgJyNFQzQ4OTknLFxuICAnI0Y4RkFGQycsXG4gICcjOTRBM0I4JyxcbiAgJyMxMTEzMUEnLFxuXTtcblxuZXhwb3J0IGZ1bmN0aW9uIGdldFRlYW1CeUlkKGlkOiBzdHJpbmcpOiBUZWFtQ29uZmlnIHtcbiAgcmV0dXJuIFRFQU1TLmZpbmQoKHQpID0+IHQuaWQgPT09IGlkKSA/PyBURUFNU1swXTtcbn1cbiIsICJpbXBvcnQgdHlwZSB7IEV4dGVybmFsQ29udHJvbGxlclBheWxvYWQsIElucHV0U3RhdGUgfSBmcm9tICcuLi90eXBlcyc7XG5cbmV4cG9ydCBjbGFzcyBJbnB1dE1hbmFnZXIge1xuICBwcml2YXRlIGtleXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgcHJpdmF0ZSBwcmV2U2hvb3QgPSBmYWxzZTtcbiAgcHJpdmF0ZSBwcmV2UGFzcyA9IGZhbHNlO1xuICBwcml2YXRlIHByZXZTd2l0Y2ggPSBmYWxzZTtcbiAgcHJpdmF0ZSBwcmV2UGF1c2UgPSBmYWxzZTtcblxuICAvLyBWaXJ0dWFsIHRvdWNoIHN0YXRlIChtb2JpbGUgbGFuZHNjYXBlIGNvbnRyb2xzKVxuICBwcml2YXRlIHRvdWNoTW92ZVggPSAwO1xuICBwcml2YXRlIHRvdWNoTW92ZVogPSAwO1xuICBwcml2YXRlIHRvdWNoU2hvb3QgPSBmYWxzZTtcbiAgcHJpdmF0ZSB0b3VjaFBhc3MgPSBmYWxzZTtcbiAgcHJpdmF0ZSB0b3VjaFNwcmludCA9IGZhbHNlO1xuICBwcml2YXRlIHRvdWNoU3dpdGNoID0gZmFsc2U7XG5cbiAgLy8gRXh0ZXJuYWwgTkVYVVMgUExBWSBBUEkgLyBwb3N0TWVzc2FnZSBjb250cm9sbGVyIHN0YXRlXG4gIHByaXZhdGUgZXh0TW92ZVggPSAwO1xuICBwcml2YXRlIGV4dE1vdmVaID0gMDtcbiAgcHJpdmF0ZSBleHRTaG9vdCA9IGZhbHNlO1xuICBwcml2YXRlIGV4dFBhc3MgPSBmYWxzZTtcbiAgcHJpdmF0ZSBleHRTcHJpbnQgPSBmYWxzZTtcbiAgcHJpdmF0ZSBleHRTd2l0Y2ggPSBmYWxzZTtcbiAgcHJpdmF0ZSBleHRQYXVzZSA9IGZhbHNlO1xuXG4gIHByaXZhdGUgYm91bmRLZXlEb3duOiAoZTogS2V5Ym9hcmRFdmVudCkgPT4gdm9pZDtcbiAgcHJpdmF0ZSBib3VuZEtleVVwOiAoZTogS2V5Ym9hcmRFdmVudCkgPT4gdm9pZDtcbiAgcHJpdmF0ZSBib3VuZEJsdXI6ICgpID0+IHZvaWQ7XG4gIHByaXZhdGUgYm91bmRNZXNzYWdlOiAoZTogTWVzc2FnZUV2ZW50KSA9PiB2b2lkO1xuXG4gIHB1YmxpYyBvbkZpcnN0R2VzdHVyZT86ICgpID0+IHZvaWQ7XG4gIHByaXZhdGUgZ2VzdHVyZUZpcmVkID0gZmFsc2U7XG5cbiAgY29uc3RydWN0b3IoKSB7XG4gICAgdGhpcy5ib3VuZEtleURvd24gPSAoZTogS2V5Ym9hcmRFdmVudCkgPT4ge1xuICAgICAgdGhpcy5maXJlR2VzdHVyZSgpO1xuICAgICAgaWYgKFxuICAgICAgICBlLmNvZGUgPT09ICdTcGFjZScgfHxcbiAgICAgICAgZS5jb2RlID09PSAnQXJyb3dVcCcgfHxcbiAgICAgICAgZS5jb2RlID09PSAnQXJyb3dEb3duJyB8fFxuICAgICAgICBlLmNvZGUgPT09ICdBcnJvd0xlZnQnIHx8XG4gICAgICAgIGUuY29kZSA9PT0gJ0Fycm93UmlnaHQnXG4gICAgICApIHtcbiAgICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgICAgfVxuICAgICAgdGhpcy5rZXlzLmFkZChlLmNvZGUpO1xuICAgIH07XG5cbiAgICB0aGlzLmJvdW5kS2V5VXAgPSAoZTogS2V5Ym9hcmRFdmVudCkgPT4ge1xuICAgICAgdGhpcy5rZXlzLmRlbGV0ZShlLmNvZGUpO1xuICAgIH07XG5cbiAgICB0aGlzLmJvdW5kQmx1ciA9ICgpID0+IHtcbiAgICAgIHRoaXMua2V5cy5jbGVhcigpO1xuICAgICAgdGhpcy50b3VjaE1vdmVYID0gMDtcbiAgICAgIHRoaXMudG91Y2hNb3ZlWiA9IDA7XG4gICAgICB0aGlzLnRvdWNoU2hvb3QgPSBmYWxzZTtcbiAgICAgIHRoaXMudG91Y2hQYXNzID0gZmFsc2U7XG4gICAgICB0aGlzLnRvdWNoU3ByaW50ID0gZmFsc2U7XG4gICAgICB0aGlzLnRvdWNoU3dpdGNoID0gZmFsc2U7XG4gICAgfTtcblxuICAgIHRoaXMuYm91bmRNZXNzYWdlID0gKGU6IE1lc3NhZ2VFdmVudCkgPT4ge1xuICAgICAgY29uc3QgZGF0YSA9IGUuZGF0YTtcbiAgICAgIGlmICghZGF0YSB8fCB0eXBlb2YgZGF0YSAhPT0gJ29iamVjdCcpIHJldHVybjtcbiAgICAgIGlmIChkYXRhLnR5cGUgPT09ICdORVhVU19JTlBVVCcpIHtcbiAgICAgICAgdGhpcy5zZXRFeHRlcm5hbElucHV0KGRhdGEgYXMgRXh0ZXJuYWxDb250cm9sbGVyUGF5bG9hZCk7XG4gICAgICB9IGVsc2UgaWYgKGRhdGEudHlwZSA9PT0gJ05FWFVTX0NMRUFSX0lOUFVUJykge1xuICAgICAgICB0aGlzLmNsZWFyRXh0ZXJuYWxJbnB1dCgpO1xuICAgICAgfVxuICAgIH07XG5cbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigna2V5ZG93bicsIHRoaXMuYm91bmRLZXlEb3duLCB7IHBhc3NpdmU6IGZhbHNlIH0pO1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdrZXl1cCcsIHRoaXMuYm91bmRLZXlVcCk7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ2JsdXInLCB0aGlzLmJvdW5kQmx1cik7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ21lc3NhZ2UnLCB0aGlzLmJvdW5kTWVzc2FnZSk7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJkb3duJywgKCkgPT4gdGhpcy5maXJlR2VzdHVyZSgpLCB7IHBhc3NpdmU6IHRydWUgfSk7XG4gIH1cblxuICBwcml2YXRlIGZpcmVHZXN0dXJlKCk6IHZvaWQge1xuICAgIGlmICghdGhpcy5nZXN0dXJlRmlyZWQpIHtcbiAgICAgIHRoaXMuZ2VzdHVyZUZpcmVkID0gdHJ1ZTtcbiAgICAgIHRoaXMub25GaXJzdEdlc3R1cmU/LigpO1xuICAgIH1cbiAgfVxuXG4gIHNldEV4dGVybmFsSW5wdXQocGF5bG9hZDogRXh0ZXJuYWxDb250cm9sbGVyUGF5bG9hZCk6IHZvaWQge1xuICAgIGlmICh0eXBlb2YgcGF5bG9hZC5tb3ZlWCA9PT0gJ251bWJlcicgJiYgTnVtYmVyLmlzRmluaXRlKHBheWxvYWQubW92ZVgpKSB7XG4gICAgICB0aGlzLmV4dE1vdmVYID0gTWF0aC5tYXgoLTEsIE1hdGgubWluKDEsIHBheWxvYWQubW92ZVgpKTtcbiAgICB9XG4gICAgaWYgKHR5cGVvZiBwYXlsb2FkLm1vdmVaID09PSAnbnVtYmVyJyAmJiBOdW1iZXIuaXNGaW5pdGUocGF5bG9hZC5tb3ZlWikpIHtcbiAgICAgIHRoaXMuZXh0TW92ZVogPSBNYXRoLm1heCgtMSwgTWF0aC5taW4oMSwgcGF5bG9hZC5tb3ZlWikpO1xuICAgIH1cbiAgICBpZiAodHlwZW9mIHBheWxvYWQuc2hvb3QgPT09ICdib29sZWFuJykgdGhpcy5leHRTaG9vdCA9IHBheWxvYWQuc2hvb3Q7XG4gICAgaWYgKHR5cGVvZiBwYXlsb2FkLnBhc3MgPT09ICdib29sZWFuJykgdGhpcy5leHRQYXNzID0gcGF5bG9hZC5wYXNzO1xuICAgIGlmICh0eXBlb2YgcGF5bG9hZC5zcHJpbnQgPT09ICdib29sZWFuJykgdGhpcy5leHRTcHJpbnQgPSBwYXlsb2FkLnNwcmludDtcbiAgICBpZiAodHlwZW9mIHBheWxvYWQuc3dpdGNoUGxheWVyID09PSAnYm9vbGVhbicpIHRoaXMuZXh0U3dpdGNoID0gcGF5bG9hZC5zd2l0Y2hQbGF5ZXI7XG4gICAgaWYgKHR5cGVvZiBwYXlsb2FkLnBhdXNlID09PSAnYm9vbGVhbicpIHRoaXMuZXh0UGF1c2UgPSBwYXlsb2FkLnBhdXNlO1xuICB9XG5cbiAgY2xlYXJFeHRlcm5hbElucHV0KCk6IHZvaWQge1xuICAgIHRoaXMuZXh0TW92ZVggPSAwO1xuICAgIHRoaXMuZXh0TW92ZVogPSAwO1xuICAgIHRoaXMuZXh0U2hvb3QgPSBmYWxzZTtcbiAgICB0aGlzLmV4dFBhc3MgPSBmYWxzZTtcbiAgICB0aGlzLmV4dFNwcmludCA9IGZhbHNlO1xuICAgIHRoaXMuZXh0U3dpdGNoID0gZmFsc2U7XG4gICAgdGhpcy5leHRQYXVzZSA9IGZhbHNlO1xuICB9XG5cbiAgc2V0VG91Y2hBeGlzKHg6IG51bWJlciwgejogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5maXJlR2VzdHVyZSgpO1xuICAgIHRoaXMudG91Y2hNb3ZlWCA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCB4KSk7XG4gICAgdGhpcy50b3VjaE1vdmVaID0gTWF0aC5tYXgoLTEsIE1hdGgubWluKDEsIHopKTtcbiAgfVxuXG4gIHNldFRvdWNoQnV0dG9uKGJ0bjogJ3Nob290JyB8ICdwYXNzJyB8ICdzcHJpbnQnIHwgJ3N3aXRjaCcsIGFjdGl2ZTogYm9vbGVhbik6IHZvaWQge1xuICAgIHRoaXMuZmlyZUdlc3R1cmUoKTtcbiAgICBpZiAoYnRuID09PSAnc2hvb3QnKSB0aGlzLnRvdWNoU2hvb3QgPSBhY3RpdmU7XG4gICAgZWxzZSBpZiAoYnRuID09PSAncGFzcycpIHRoaXMudG91Y2hQYXNzID0gYWN0aXZlO1xuICAgIGVsc2UgaWYgKGJ0biA9PT0gJ3NwcmludCcpIHRoaXMudG91Y2hTcHJpbnQgPSBhY3RpdmU7XG4gICAgZWxzZSBpZiAoYnRuID09PSAnc3dpdGNoJykgdGhpcy50b3VjaFN3aXRjaCA9IGFjdGl2ZTtcbiAgfVxuXG4gIHBvbGwoKTogSW5wdXRTdGF0ZSB7XG4gICAgbGV0IG1vdmVYID0gMDtcbiAgICBsZXQgbW92ZVogPSAwO1xuXG4gICAgaWYgKHRoaXMua2V5cy5oYXMoJ0tleUQnKSB8fCB0aGlzLmtleXMuaGFzKCdBcnJvd1JpZ2h0JykpIG1vdmVYICs9IDE7XG4gICAgaWYgKHRoaXMua2V5cy5oYXMoJ0tleUEnKSB8fCB0aGlzLmtleXMuaGFzKCdBcnJvd0xlZnQnKSkgbW92ZVggLT0gMTtcbiAgICBpZiAodGhpcy5rZXlzLmhhcygnS2V5UycpIHx8IHRoaXMua2V5cy5oYXMoJ0Fycm93RG93bicpKSBtb3ZlWiArPSAxO1xuICAgIGlmICh0aGlzLmtleXMuaGFzKCdLZXlXJykgfHwgdGhpcy5rZXlzLmhhcygnQXJyb3dVcCcpKSBtb3ZlWiAtPSAxO1xuXG4gICAgbGV0IHNob290ID0gdGhpcy5rZXlzLmhhcygnU3BhY2UnKSB8fCB0aGlzLnRvdWNoU2hvb3QgfHwgdGhpcy5leHRTaG9vdDtcbiAgICBsZXQgcGFzcyA9IHRoaXMua2V5cy5oYXMoJ0tleVgnKSB8fCB0aGlzLnRvdWNoUGFzcyB8fCB0aGlzLmV4dFBhc3M7XG4gICAgbGV0IHNwcmludCA9XG4gICAgICB0aGlzLmtleXMuaGFzKCdTaGlmdExlZnQnKSB8fFxuICAgICAgdGhpcy5rZXlzLmhhcygnU2hpZnRSaWdodCcpIHx8XG4gICAgICB0aGlzLnRvdWNoU3ByaW50IHx8XG4gICAgICB0aGlzLmV4dFNwcmludDtcbiAgICBsZXQgc3cgPSB0aGlzLmtleXMuaGFzKCdLZXlDJykgfHwgdGhpcy50b3VjaFN3aXRjaCB8fCB0aGlzLmV4dFN3aXRjaDtcbiAgICBsZXQgcGF1c2UgPSB0aGlzLmtleXMuaGFzKCdFc2NhcGUnKSB8fCB0aGlzLmtleXMuaGFzKCdLZXlQJykgfHwgdGhpcy5leHRQYXVzZTtcblxuICAgIC8vIEhhcmR3YXJlIGdhbWVwYWQgcG9sbGluZ1xuICAgIGNvbnN0IHBhZHMgPSBuYXZpZ2F0b3IuZ2V0R2FtZXBhZHMgPyBuYXZpZ2F0b3IuZ2V0R2FtZXBhZHMoKSA6IFtdO1xuICAgIGZvciAoY29uc3QgZ3Agb2YgcGFkcykge1xuICAgICAgaWYgKCFncCkgY29udGludWU7XG4gICAgICBjb25zdCBheDAgPSBncC5heGVzWzBdID8/IDA7XG4gICAgICBjb25zdCBheDEgPSBncC5heGVzWzFdID8/IDA7XG4gICAgICBpZiAoTWF0aC5hYnMoYXgwKSA+IDAuMTgpIG1vdmVYICs9IGF4MDtcbiAgICAgIGlmIChNYXRoLmFicyhheDEpID4gMC4xOCkgbW92ZVogKz0gYXgxO1xuICAgICAgaWYgKGdwLmJ1dHRvbnNbMTVdPy5wcmVzc2VkKSBtb3ZlWCArPSAxO1xuICAgICAgaWYgKGdwLmJ1dHRvbnNbMTRdPy5wcmVzc2VkKSBtb3ZlWCAtPSAxO1xuICAgICAgaWYgKGdwLmJ1dHRvbnNbMTNdPy5wcmVzc2VkKSBtb3ZlWiArPSAxO1xuICAgICAgaWYgKGdwLmJ1dHRvbnNbMTJdPy5wcmVzc2VkKSBtb3ZlWiAtPSAxO1xuICAgICAgaWYgKGdwLmJ1dHRvbnNbMF0/LnByZXNzZWQpIHBhc3MgPSB0cnVlO1xuICAgICAgaWYgKGdwLmJ1dHRvbnNbMV0/LnByZXNzZWQgfHwgZ3AuYnV0dG9uc1syXT8ucHJlc3NlZCkgc2hvb3QgPSB0cnVlO1xuICAgICAgaWYgKGdwLmJ1dHRvbnNbNV0/LnByZXNzZWQgfHwgZ3AuYnV0dG9uc1s3XT8ucHJlc3NlZCkgc3ByaW50ID0gdHJ1ZTtcbiAgICAgIGlmIChncC5idXR0b25zWzNdPy5wcmVzc2VkIHx8IGdwLmJ1dHRvbnNbNF0/LnByZXNzZWQpIHN3ID0gdHJ1ZTtcbiAgICAgIGlmIChncC5idXR0b25zWzldPy5wcmVzc2VkKSBwYXVzZSA9IHRydWU7XG4gICAgICBicmVhaztcbiAgICB9XG5cbiAgICAvLyBNZXJnZSB2aXJ0dWFsIHRvdWNoICYgZXh0ZXJuYWwgTkVYVVMgUExBWSBjb250cm9sbGVyXG4gICAgaWYgKE1hdGguYWJzKHRoaXMudG91Y2hNb3ZlWCkgPiAwLjA1IHx8IE1hdGguYWJzKHRoaXMudG91Y2hNb3ZlWikgPiAwLjA1KSB7XG4gICAgICBtb3ZlWCArPSB0aGlzLnRvdWNoTW92ZVg7XG4gICAgICBtb3ZlWiArPSB0aGlzLnRvdWNoTW92ZVo7XG4gICAgfVxuICAgIGlmIChNYXRoLmFicyh0aGlzLmV4dE1vdmVYKSA+IDAuMDEgfHwgTWF0aC5hYnModGhpcy5leHRNb3ZlWikgPiAwLjAxKSB7XG4gICAgICBtb3ZlWCArPSB0aGlzLmV4dE1vdmVYO1xuICAgICAgbW92ZVogKz0gdGhpcy5leHRNb3ZlWjtcbiAgICB9XG5cbiAgICBjb25zdCBtYWcgPSBNYXRoLmh5cG90KG1vdmVYLCBtb3ZlWik7XG4gICAgaWYgKG1hZyA+IDEpIHtcbiAgICAgIG1vdmVYIC89IG1hZztcbiAgICAgIG1vdmVaIC89IG1hZztcbiAgICB9XG5cbiAgICBjb25zdCBzdGF0ZTogSW5wdXRTdGF0ZSA9IHtcbiAgICAgIG1vdmVYLFxuICAgICAgbW92ZVosXG4gICAgICBzaG9vdCxcbiAgICAgIHNob290SnVzdFByZXNzZWQ6IHNob290ICYmICF0aGlzLnByZXZTaG9vdCxcbiAgICAgIHNob290SnVzdFJlbGVhc2VkOiAhc2hvb3QgJiYgdGhpcy5wcmV2U2hvb3QsXG4gICAgICBwYXNzLFxuICAgICAgcGFzc0p1c3RQcmVzc2VkOiBwYXNzICYmICF0aGlzLnByZXZQYXNzLFxuICAgICAgc3ByaW50LFxuICAgICAgc3dpdGNoUGxheWVySnVzdFByZXNzZWQ6IHN3ICYmICF0aGlzLnByZXZTd2l0Y2gsXG4gICAgICBwYXVzZUp1c3RQcmVzc2VkOiBwYXVzZSAmJiAhdGhpcy5wcmV2UGF1c2UsXG4gICAgfTtcblxuICAgIHRoaXMucHJldlNob290ID0gc2hvb3Q7XG4gICAgdGhpcy5wcmV2UGFzcyA9IHBhc3M7XG4gICAgdGhpcy5wcmV2U3dpdGNoID0gc3c7XG4gICAgdGhpcy5wcmV2UGF1c2UgPSBwYXVzZTtcblxuICAgIHJldHVybiBzdGF0ZTtcbiAgfVxuXG4gIGRpc3Bvc2UoKTogdm9pZCB7XG4gICAgd2luZG93LnJlbW92ZUV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCB0aGlzLmJvdW5kS2V5RG93bik7XG4gICAgd2luZG93LnJlbW92ZUV2ZW50TGlzdGVuZXIoJ2tleXVwJywgdGhpcy5ib3VuZEtleVVwKTtcbiAgICB3aW5kb3cucmVtb3ZlRXZlbnRMaXN0ZW5lcignYmx1cicsIHRoaXMuYm91bmRCbHVyKTtcbiAgICB3aW5kb3cucmVtb3ZlRXZlbnRMaXN0ZW5lcignbWVzc2FnZScsIHRoaXMuYm91bmRNZXNzYWdlKTtcbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCB7IEdMVEZMb2FkZXIgfSBmcm9tICd0aHJlZS9hZGRvbnMvbG9hZGVycy9HTFRGTG9hZGVyLmpzJztcbmltcG9ydCB7XG4gIEJBTExfUkFESVVTLFxuICBDT1VSVF9MRU5HVEgsXG4gIENPVVJUX1dJRFRILFxuICBHT0FMX0RFUFRILFxuICBHT0FMX0hFSUdIVCxcbiAgR09BTF9XSURUSCxcbiAgSEFMRl9HT0FMX1dJRFRILFxuICBIQUxGX0xFTkdUSCxcbiAgSEFMRl9XSURUSCxcbn0gZnJvbSAnLi4vY29yZS9jb25zdGFudHMnO1xuaW1wb3J0IHR5cGUge1xuICBCYWxsRW50aXR5LFxuICBHcmFwaGljc1F1YWxpdHksXG4gIE1hdGNoUGhhc2UsXG4gIFBsYXllckVudGl0eSxcbiAgUmVwbGF5RnJhbWUsXG4gIFRlYW1Db25maWcsXG59IGZyb20gJy4uL3R5cGVzJztcbmltcG9ydCB7IHdhcm11cFNoYWRlcnMgfSBmcm9tICcuL3NoYWRlcldhcm11cCc7XG5cbmludGVyZmFjZSBQbGF5ZXJSaWcge1xuICByb290OiBUSFJFRS5Hcm91cDtcbiAgbW9kZWw6IFRIUkVFLk9iamVjdDNEO1xuICBwZWx2aXM6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgdG9yc286IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgaGVhZDogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICBhcm1MOiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIGFybVI6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgbGVnTDogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICBsZWdSOiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHNoYWRvdzogVEhSRUUuTWVzaDtcbiAgcHJpbWFyeU1hdDogVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwgfCBudWxsO1xuICBzZWNvbmRhcnlNYXQ6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsIHwgbnVsbDtcbiAgbnVtYmVyQmFkZ2U6IFRIUkVFLk1lc2g7XG59XG5cbmNvbnN0IFNLSU5fVE9ORVMgPSBbMHhkOGE0ODQsIDB4YzY4YjY3LCAweDhkNTUzOCwgMHhlOGJlOWUsIDB4YTg2ZjRjXTtcbmNvbnN0IEhBSVJfVE9ORVMgPSBbMHgxNDEyMTgsIDB4MmIxZTE2LCAweDRhMzQyMCwgMHgxYTE4MjIsIDB4M2IyODFjXTtcblxuZXhwb3J0IGNsYXNzIEFyZW5hUmVuZGVyZXIge1xuICBwdWJsaWMgcmVhZG9ubHkgcmVuZGVyZXI6IFRIUkVFLldlYkdMUmVuZGVyZXI7XG4gIHB1YmxpYyByZWFkb25seSBzY2VuZTogVEhSRUUuU2NlbmU7XG4gIHB1YmxpYyByZWFkb25seSBjYW1lcmE6IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhO1xuXG4gIHByaXZhdGUga2V5TGlnaHQhOiBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0O1xuICBwcml2YXRlIHJpbUxpZ2h0ITogVEhSRUUuRGlyZWN0aW9uYWxMaWdodDtcbiAgcHJpdmF0ZSBoZW1pTGlnaHQhOiBUSFJFRS5IZW1pc3BoZXJlTGlnaHQ7XG5cbiAgcHJpdmF0ZSBwbGF5ZXJUZW1wbGF0ZTogVEhSRUUuT2JqZWN0M0QgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBwbGF5ZXJSaWdzID0gbmV3IE1hcDxzdHJpbmcsIFBsYXllclJpZz4oKTtcbiAgcHJpdmF0ZSBiYWxsR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgcHJpdmF0ZSBiYWxsU3BpblBpdm90ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHByaXZhdGUgYmFsbFNoYWRvdyE6IFRIUkVFLk1lc2g7XG5cbiAgcHJpdmF0ZSBzZWxlY3Rpb25SaW5nITogVEhSRUUuTWVzaDtcbiAgcHJpdmF0ZSBzZWxlY3Rpb25BcnJvdyE6IFRIUkVFLk1lc2g7XG4gIHByaXZhdGUgY29udGFjdFNoYWRvd01hdCE6IFRIUkVFLlNoYWRlck1hdGVyaWFsO1xuXG4gIHByaXZhdGUgY3Jvd2RNZXNoOiBUSFJFRS5JbnN0YW5jZWRNZXNoIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgY3Jvd2RDb3VudCA9IDA7XG4gIHByaXZhdGUgY3Jvd2RCYXNlVHJhbnNmb3JtczogQXJyYXk8eyB4OiBudW1iZXI7IHk6IG51bWJlcjsgejogbnVtYmVyOyByeTogbnVtYmVyOyBwaGFzZTogbnVtYmVyIH0+ID0gW107XG4gIHByaXZhdGUgZHVtbXkgPSBuZXcgVEhSRUUuT2JqZWN0M0QoKTtcblxuICBwcml2YXRlIG5ldE1lc2hlczogVEhSRUUuTWVzaFtdID0gW107XG4gIHByaXZhdGUgbmV0UmlwcGxlID0gMDtcbiAgcHJpdmF0ZSB0cmFpbmluZ1RhcmdldE1lc2ghOiBUSFJFRS5Hcm91cDtcblxuICBwcml2YXRlIGNhbVBvcyA9IG5ldyBUSFJFRS5WZWN0b3IzKDAsIDE1LCAyMik7XG4gIHByaXZhdGUgY2FtTG9vayA9IG5ldyBUSFJFRS5WZWN0b3IzKDAsIDAuNSwgMCk7XG4gIHByaXZhdGUgb3JiaXRBbmdsZSA9IDA7XG4gIHByaXZhdGUgcXVhbGl0eTogR3JhcGhpY3NRdWFsaXR5ID0gJ21lZGl1bSc7XG4gIHByaXZhdGUgY29udGV4dExvc3QgPSBmYWxzZTtcbiAgcHJpdmF0ZSBnb2FsQ2hlZXJUaW1lciA9IDA7XG5cbiAgcHJpdmF0ZSBib3VuZFJlc2l6ZTogKCkgPT4gdm9pZDtcblxuICBjb25zdHJ1Y3Rvcihwcml2YXRlIGNhbnZhczogSFRNTENhbnZhc0VsZW1lbnQpIHtcbiAgICB0aGlzLnJlbmRlcmVyID0gbmV3IFRIUkVFLldlYkdMUmVuZGVyZXIoe1xuICAgICAgY2FudmFzLFxuICAgICAgYW50aWFsaWFzOiB0cnVlLFxuICAgICAgcG93ZXJQcmVmZXJlbmNlOiAnaGlnaC1wZXJmb3JtYW5jZScsXG4gICAgfSk7XG4gICAgdGhpcy5yZW5kZXJlci5vdXRwdXRDb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gICAgdGhpcy5yZW5kZXJlci50b25lTWFwcGluZyA9IFRIUkVFLkFDRVNGaWxtaWNUb25lTWFwcGluZztcbiAgICB0aGlzLnJlbmRlcmVyLnRvbmVNYXBwaW5nRXhwb3N1cmUgPSAxLjEyO1xuICAgIHRoaXMucmVuZGVyZXIuc2hhZG93TWFwLmVuYWJsZWQgPSB0cnVlO1xuICAgIHRoaXMucmVuZGVyZXIuc2hhZG93TWFwLnR5cGUgPSBUSFJFRS5QQ0ZTaGFkb3dNYXA7XG5cbiAgICB0aGlzLnNjZW5lID0gbmV3IFRIUkVFLlNjZW5lKCk7XG4gICAgdGhpcy5zY2VuZS5iYWNrZ3JvdW5kID0gbmV3IFRIUkVFLkNvbG9yKCcjMDkwYjEyJyk7XG4gICAgdGhpcy5zY2VuZS5mb2cgPSBuZXcgVEhSRUUuRm9nKCcjMDkwYjEyJywgNDIsIDkyKTtcblxuICAgIHRoaXMuY2FtZXJhID0gbmV3IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhKDQ2LCAxNiAvIDksIDAuMiwgMTQwKTtcbiAgICB0aGlzLmNhbWVyYS5wb3NpdGlvbi5jb3B5KHRoaXMuY2FtUG9zKTtcblxuICAgIHRoaXMuY29udGFjdFNoYWRvd01hdCA9IHRoaXMuY3JlYXRlQ29udGFjdFNoYWRvd01hdGVyaWFsKCk7XG5cbiAgICB0aGlzLnNldHVwTGlnaHRzKCk7XG4gICAgdGhpcy5idWlsZEFyZW5hU2hlbGwoKTtcbiAgICB0aGlzLmJ1aWxkU2VsZWN0aW9uSW5kaWNhdG9ycygpO1xuICAgIHRoaXMuYnVpbGRUcmFpbmluZ1RhcmdldCgpO1xuXG4gICAgdGhpcy5jYW52YXMuYWRkRXZlbnRMaXN0ZW5lcignd2ViZ2xjb250ZXh0bG9zdCcsIChlKSA9PiB7XG4gICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICB0aGlzLmNvbnRleHRMb3N0ID0gdHJ1ZTtcbiAgICB9KTtcbiAgICB0aGlzLmNhbnZhcy5hZGRFdmVudExpc3RlbmVyKCd3ZWJnbGNvbnRleHRyZXN0b3JlZCcsICgpID0+IHtcbiAgICAgIHRoaXMuY29udGV4dExvc3QgPSBmYWxzZTtcbiAgICB9KTtcblxuICAgIHRoaXMuYm91bmRSZXNpemUgPSAoKSA9PiB0aGlzLnJlc2l6ZSgpO1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdyZXNpemUnLCB0aGlzLmJvdW5kUmVzaXplKTtcbiAgICB0aGlzLnJlc2l6ZSgpO1xuICB9XG5cbiAgcHJpdmF0ZSBjcmVhdGVDb250YWN0U2hhZG93TWF0ZXJpYWwoKTogVEhSRUUuU2hhZGVyTWF0ZXJpYWwge1xuICAgIHJldHVybiBuZXcgVEhSRUUuU2hhZGVyTWF0ZXJpYWwoe1xuICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgIHBvbHlnb25PZmZzZXQ6IHRydWUsXG4gICAgICBwb2x5Z29uT2Zmc2V0RmFjdG9yOiAtMSxcbiAgICAgIHVuaWZvcm1zOiB7IHVPcGFjaXR5OiB7IHZhbHVlOiAwLjQ4IH0gfSxcbiAgICAgIHZlcnRleFNoYWRlcjogYFxuICAgICAgICB2YXJ5aW5nIHZlYzIgdlV2O1xuICAgICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgICAgdlV2ID0gdXY7XG4gICAgICAgICAgZ2xfUG9zaXRpb24gPSBwcm9qZWN0aW9uTWF0cml4ICogbW9kZWxWaWV3TWF0cml4ICogdmVjNChwb3NpdGlvbiwgMS4wKTtcbiAgICAgICAgfVxuICAgICAgYCxcbiAgICAgIGZyYWdtZW50U2hhZGVyOiBgXG4gICAgICAgIHVuaWZvcm0gZmxvYXQgdU9wYWNpdHk7XG4gICAgICAgIHZhcnlpbmcgdmVjMiB2VXY7XG4gICAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgICBmbG9hdCBkID0gbGVuZ3RoKHZVdiAtIDAuNSkgKiAyLjA7XG4gICAgICAgICAgZmxvYXQgYWxwaGEgPSAoMS4wIC0gc21vb3Roc3RlcCgwLjEyLCAxLjAsIGQpKSAqIHVPcGFjaXR5O1xuICAgICAgICAgIGdsX0ZyYWdDb2xvciA9IHZlYzQoMC4wMiwgMC4wMiwgMC4wNSwgYWxwaGEpO1xuICAgICAgICB9XG4gICAgICBgLFxuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSBzZXR1cExpZ2h0cygpOiB2b2lkIHtcbiAgICB0aGlzLmhlbWlMaWdodCA9IG5ldyBUSFJFRS5IZW1pc3BoZXJlTGlnaHQoMHhkYmU4ZmYsIDB4MWUyNDM4LCAxLjM1KTtcbiAgICB0aGlzLnNjZW5lLmFkZCh0aGlzLmhlbWlMaWdodCk7XG5cbiAgICB0aGlzLmtleUxpZ2h0ID0gbmV3IFRIUkVFLkRpcmVjdGlvbmFsTGlnaHQoMHhmZmY4ZjIsIDIuMzUpO1xuICAgIHRoaXMua2V5TGlnaHQucG9zaXRpb24uc2V0KDEwLCAyNiwgMTQpO1xuICAgIHRoaXMua2V5TGlnaHQuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgdGhpcy5rZXlMaWdodC5zaGFkb3cubWFwU2l6ZS5zZXQoMTAyNCwgMTAyNCk7XG4gICAgdGhpcy5rZXlMaWdodC5zaGFkb3cuY2FtZXJhLm5lYXIgPSA0O1xuICAgIHRoaXMua2V5TGlnaHQuc2hhZG93LmNhbWVyYS5mYXIgPSA2NTtcbiAgICB0aGlzLmtleUxpZ2h0LnNoYWRvdy5jYW1lcmEubGVmdCA9IC0yNDtcbiAgICB0aGlzLmtleUxpZ2h0LnNoYWRvdy5jYW1lcmEucmlnaHQgPSAyNDtcbiAgICB0aGlzLmtleUxpZ2h0LnNoYWRvdy5jYW1lcmEudG9wID0gMTY7XG4gICAgdGhpcy5rZXlMaWdodC5zaGFkb3cuY2FtZXJhLmJvdHRvbSA9IC0xNjtcbiAgICB0aGlzLmtleUxpZ2h0LnNoYWRvdy5iaWFzID0gLTAuMDAwNTtcbiAgICB0aGlzLnNjZW5lLmFkZCh0aGlzLmtleUxpZ2h0KTtcblxuICAgIHRoaXMucmltTGlnaHQgPSBuZXcgVEhSRUUuRGlyZWN0aW9uYWxMaWdodCgweGUxMWQ0OCwgMC41NSk7XG4gICAgdGhpcy5yaW1MaWdodC5wb3NpdGlvbi5zZXQoLTE2LCAxNCwgLTE4KTtcbiAgICB0aGlzLnJpbUxpZ2h0LmNhc3RTaGFkb3cgPSBmYWxzZTtcbiAgICB0aGlzLnNjZW5lLmFkZCh0aGlzLnJpbUxpZ2h0KTtcbiAgfVxuXG4gIHByaXZhdGUgY3JlYXRlQ291cnRPdmVybGF5VGV4dHVyZSgpOiBUSFJFRS5DYW52YXNUZXh0dXJlIHtcbiAgICBjb25zdCBjdyA9IDIwNDg7XG4gICAgY29uc3QgY2ggPSAxMTUyO1xuICAgIGNvbnN0IGMgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdjYW52YXMnKTtcbiAgICBjLndpZHRoID0gY3c7XG4gICAgYy5oZWlnaHQgPSBjaDtcbiAgICBjb25zdCBjdHggPSBjLmdldENvbnRleHQoJzJkJykhO1xuXG4gICAgY3R4LmNsZWFyUmVjdCgwLCAwLCBjdywgY2gpO1xuXG4gICAgLy8gU3VidGxlIGdsb3NzeSBjb3VydCBzaGVlbiB6b25lcyAoc3VidGxlIGFsdGVybmF0aW5nIGJhbmRzKVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMTA7IGkrKykge1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IGkgJSAyID09PSAwID8gJ3JnYmEoMjU1LDI1NSwyNTUsMC4wMjgpJyA6ICdyZ2JhKDAsMCwwLDAuMDMpJztcbiAgICAgIGN0eC5maWxsUmVjdCgoaSAqIGN3KSAvIDEwLCAwLCBjdyAvIDEwLCBjaCk7XG4gICAgfVxuXG4gICAgLy8gU3VidGxlIGNyaW1zb24gb3V0ZXIgcGVyaW1ldGVyIGFwcm9uIGdsb3dcbiAgICBjb25zdCBwYWRYID0gY3cgKiAwLjAzO1xuICAgIGNvbnN0IHBhZFkgPSBjaCAqIDAuMDQ1O1xuICAgIGNvbnN0IGlubmVyVyA9IGN3IC0gcGFkWCAqIDI7XG4gICAgY29uc3QgaW5uZXJIID0gY2ggLSBwYWRZICogMjtcblxuICAgIC8vIFBlbmFsdHkgYXJlYSBzdWJ0bGUgY3JpbXNvbiB0aW50XG4gICAgY3R4LmZpbGxTdHlsZSA9ICdyZ2JhKDIyNSwgMjksIDcyLCAwLjA4KSc7XG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5hcmMocGFkWCwgY2ggLyAyLCBpbm5lckggKiAwLjMwLCAtTWF0aC5QSSAvIDIsIE1hdGguUEkgLyAyKTtcbiAgICBjdHguZmlsbCgpO1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKGN3IC0gcGFkWCwgY2ggLyAyLCBpbm5lckggKiAwLjMwLCBNYXRoLlBJIC8gMiwgKE1hdGguUEkgKiAzKSAvIDIpO1xuICAgIGN0eC5maWxsKCk7XG5cbiAgICAvLyBDZW50ZXIgY2lyY2xlIHN1YnRsZSBORVhVUyBlbWJsZW1cbiAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMjI1LCAyOSwgNzIsIDAuMTQpJztcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LmFyYyhjdyAvIDIsIGNoIC8gMiwgaW5uZXJIICogMC4xNTUsIDAsIE1hdGguUEkgKiAyKTtcbiAgICBjdHguZmlsbCgpO1xuXG4gICAgLy8gQ3Jpc3Agd2hpdGUgZnV0c2FsIGxpbmVzXG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoMjQxLCAyNDUsIDI0OSwgMC45MiknO1xuICAgIGN0eC5saW5lV2lkdGggPSA3O1xuICAgIGN0eC5zdHJva2VSZWN0KHBhZFgsIHBhZFksIGlubmVyVywgaW5uZXJIKTtcblxuICAgIC8vIEhhbGZ3YXkgbGluZVxuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgubW92ZVRvKGN3IC8gMiwgcGFkWSk7XG4gICAgY3R4LmxpbmVUbyhjdyAvIDIsIGNoIC0gcGFkWSk7XG4gICAgY3R4LnN0cm9rZSgpO1xuXG4gICAgLy8gQ2VudGVyIGNpcmNsZVxuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKGN3IC8gMiwgY2ggLyAyLCBpbm5lckggKiAwLjE1NSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgIGN0eC5zdHJva2UoKTtcblxuICAgIC8vIENlbnRlciBzcG90XG4gICAgY3R4LmZpbGxTdHlsZSA9ICcjRTExRDQ4JztcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LmFyYyhjdyAvIDIsIGNoIC8gMiwgMTIsIDAsIE1hdGguUEkgKiAyKTtcbiAgICBjdHguZmlsbCgpO1xuXG4gICAgLy8gUGVuYWx0eSBhcmNzICg2bSBmdXRzYWwgRC1hcmNzKVxuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKHBhZFgsIGNoIC8gMiwgaW5uZXJIICogMC4zMCwgLU1hdGguUEkgLyAyLCBNYXRoLlBJIC8gMik7XG4gICAgY3R4LnN0cm9rZSgpO1xuXG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5hcmMoY3cgLSBwYWRYLCBjaCAvIDIsIGlubmVySCAqIDAuMzAsIE1hdGguUEkgLyAyLCAoTWF0aC5QSSAqIDMpIC8gMik7XG4gICAgY3R4LnN0cm9rZSgpO1xuXG4gICAgLy8gUGVuYWx0eSBzcG90cyAoNm0gJiAxMG0pXG4gICAgY3R4LmZpbGxTdHlsZSA9ICcjRjhGQUZDJztcbiAgICBmb3IgKGNvbnN0IHB4IG9mIFtwYWRYICsgaW5uZXJXICogMC4xNiwgcGFkWCArIGlubmVyVyAqIDAuMjcsIGN3IC0gcGFkWCAtIGlubmVyVyAqIDAuMTYsIGN3IC0gcGFkWCAtIGlubmVyVyAqIDAuMjddKSB7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguYXJjKHB4LCBjaCAvIDIsIDgsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgfVxuXG4gICAgLy8gQ2VudGVyIHdhdGVybWFyayB0ZXh0XG4gICAgY3R4LnNhdmUoKTtcbiAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMjU1LCAyNTUsIDI1NSwgMC4xMyknO1xuICAgIGN0eC5mb250ID0gJzcwMCA0NHB4IFwiQ2hha3JhIFBldGNoXCIsIHNhbnMtc2VyaWYnO1xuICAgIGN0eC50ZXh0QWxpZ24gPSAnY2VudGVyJztcbiAgICBjdHgudGV4dEJhc2VsaW5lID0gJ21pZGRsZSc7XG4gICAgY3R4LmZpbGxUZXh0KCdORVhVUyBGVVRTQUwnLCBjdyAvIDIsIGNoIC8gMiAtIDQpO1xuICAgIGN0eC5yZXN0b3JlKCk7XG5cbiAgICBjb25zdCB0ZXggPSBuZXcgVEhSRUUuQ2FudmFzVGV4dHVyZShjKTtcbiAgICB0ZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICAgIHRleC5hbmlzb3Ryb3B5ID0gODtcbiAgICByZXR1cm4gdGV4O1xuICB9XG5cbiAgcHJpdmF0ZSBjcmVhdGVBZEJvYXJkVGV4dHVyZSgpOiBUSFJFRS5DYW52YXNUZXh0dXJlIHtcbiAgICBjb25zdCBjID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gICAgYy53aWR0aCA9IDEwMjQ7XG4gICAgYy5oZWlnaHQgPSAxMjg7XG4gICAgY29uc3QgY3R4ID0gYy5nZXRDb250ZXh0KCcyZCcpITtcblxuICAgIGN0eC5maWxsU3R5bGUgPSAnIzBkMTAxOCc7XG4gICAgY3R4LmZpbGxSZWN0KDAsIDAsIDEwMjQsIDEyOCk7XG5cbiAgICAvLyBTdWJ0bGUgcmVkIHRvcCAmIGJvdHRvbSBhY2NlbnQgbGluZXNcbiAgICBjdHguZmlsbFN0eWxlID0gJyNFMTFENDgnO1xuICAgIGN0eC5maWxsUmVjdCgwLCAwLCAxMDI0LCA2KTtcbiAgICBjdHguZmlsbFJlY3QoMCwgMTIyLCAxMDI0LCA2KTtcblxuICAgIGNvbnN0IHBhbmVscyA9IFsnTkVYVVMgUExBWScsICdORVhVUyBGVVRTQUwnLCAnUFJPIEFSRU5BIDV2NScsICdDWUJFUiBMRUFHVUUnXTtcbiAgICBjdHguZm9udCA9ICc3MDAgMjZweCBcIkNoYWtyYSBQZXRjaFwiLCBzYW5zLXNlcmlmJztcbiAgICBjdHgudGV4dEFsaWduID0gJ2NlbnRlcic7XG4gICAgY3R4LnRleHRCYXNlbGluZSA9ICdtaWRkbGUnO1xuXG4gICAgcGFuZWxzLmZvckVhY2goKGxhYmVsLCBpZHgpID0+IHtcbiAgICAgIGNvbnN0IHggPSBpZHggKiAyNTYgKyAxMjg7XG4gICAgICBpZiAoaWR4ICUgMiA9PT0gMSkge1xuICAgICAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMjI1LCAyOSwgNzIsIDAuMjApJztcbiAgICAgICAgY3R4LmZpbGxSZWN0KGlkeCAqIDI1NiArIDgsIDEyLCAyNDAsIDEwNCk7XG4gICAgICB9XG4gICAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMjU1LCAyNTUsIDI1NSwgMC4xNCknO1xuICAgICAgY3R4LmZpbGxSZWN0KGlkeCAqIDI1NiwgMTQsIDIsIDEwMCk7XG4gICAgICBjdHguZmlsbFN0eWxlID0gaWR4ICUgMiA9PT0gMCA/ICcjRjhGQUZDJyA6ICcjRkRBNEFGJztcbiAgICAgIGN0eC5maWxsVGV4dChsYWJlbCwgeCwgNjYpO1xuICAgIH0pO1xuXG4gICAgY29uc3QgdGV4ID0gbmV3IFRIUkVFLkNhbnZhc1RleHR1cmUoYyk7XG4gICAgdGV4LmNvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcbiAgICB0ZXgud3JhcFMgPSBUSFJFRS5SZXBlYXRXcmFwcGluZztcbiAgICB0ZXgucmVwZWF0LnNldCgzLCAxKTtcbiAgICByZXR1cm4gdGV4O1xuICB9XG5cbiAgcHJpdmF0ZSBjcmVhdGVOZXRUZXh0dXJlKCk6IFRIUkVFLkNhbnZhc1RleHR1cmUge1xuICAgIGNvbnN0IGMgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdjYW52YXMnKTtcbiAgICBjLndpZHRoID0gMTI4O1xuICAgIGMuaGVpZ2h0ID0gMTI4O1xuICAgIGNvbnN0IGN0eCA9IGMuZ2V0Q29udGV4dCgnMmQnKSE7XG4gICAgY3R4LmNsZWFyUmVjdCgwLCAwLCAxMjgsIDEyOCk7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoMjI2LCAyMzIsIDI0MCwgMC43MiknO1xuICAgIGN0eC5saW5lV2lkdGggPSA0O1xuICAgIGZvciAobGV0IGkgPSAtMTI4OyBpIDw9IDI1NjsgaSArPSAyNCkge1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4Lm1vdmVUbyhpLCAwKTtcbiAgICAgIGN0eC5saW5lVG8oaSArIDEyOCwgMTI4KTtcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5tb3ZlVG8oaSArIDEyOCwgMCk7XG4gICAgICBjdHgubGluZVRvKGksIDEyOCk7XG4gICAgICBjdHguc3Ryb2tlKCk7XG4gICAgfVxuICAgIGNvbnN0IHRleCA9IG5ldyBUSFJFRS5DYW52YXNUZXh0dXJlKGMpO1xuICAgIHRleC5jb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gICAgdGV4LndyYXBTID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gICAgdGV4LndyYXBUID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gICAgdGV4LnJlcGVhdC5zZXQoNSwgMyk7XG4gICAgcmV0dXJuIHRleDtcbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRBcmVuYVNoZWxsKCk6IHZvaWQge1xuICAgIC8vIDEuIENvdXJ0IGJhc2UgZmxvb3IgdXNpbmcgZ2VuZXJhdGVkIFBCUiB0ZXh0dXJlXG4gICAgY29uc3QgdGV4TG9hZGVyID0gbmV3IFRIUkVFLlRleHR1cmVMb2FkZXIoKTtcbiAgICBjb25zdCBzdXJmYWNlVGV4ID0gdGV4TG9hZGVyLmxvYWQoJ2Fzc2V0cy90ZXh0dXJlcy9jb3VydF9zdXJmYWNlLnBuZycpO1xuICAgIHN1cmZhY2VUZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICAgIHN1cmZhY2VUZXgud3JhcFMgPSBUSFJFRS5SZXBlYXRXcmFwcGluZztcbiAgICBzdXJmYWNlVGV4LndyYXBUID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gICAgc3VyZmFjZVRleC5yZXBlYXQuc2V0KDYsIDMuNSk7XG4gICAgc3VyZmFjZVRleC5hbmlzb3Ryb3B5ID0gODtcblxuICAgIGNvbnN0IG91dGVyRmxvb3IgPSBuZXcgVEhSRUUuTWVzaChcbiAgICAgIG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KENPVVJUX0xFTkdUSCArIDE4LCBDT1VSVF9XSURUSCArIDE2KSxcbiAgICAgIG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiAnIzExMTUyMCcsXG4gICAgICAgIHJvdWdobmVzczogMC43MixcbiAgICAgICAgbWV0YWxuZXNzOiAwLjEyLFxuICAgICAgfSlcbiAgICApO1xuICAgIG91dGVyRmxvb3Iucm90YXRpb24ueCA9IC1NYXRoLlBJIC8gMjtcbiAgICBvdXRlckZsb29yLnBvc2l0aW9uLnkgPSAtMC4wMjtcbiAgICBvdXRlckZsb29yLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgIHRoaXMuc2NlbmUuYWRkKG91dGVyRmxvb3IpO1xuXG4gICAgY29uc3QgY291cnRCYXNlID0gbmV3IFRIUkVFLk1lc2goXG4gICAgICBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeShDT1VSVF9MRU5HVEggKyAxLjQsIENPVVJUX1dJRFRIICsgMS40KSxcbiAgICAgIG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIG1hcDogc3VyZmFjZVRleCxcbiAgICAgICAgY29sb3I6ICcjZDRkY2U4JyxcbiAgICAgICAgcm91Z2huZXNzOiAwLjQyLFxuICAgICAgICBtZXRhbG5lc3M6IDAuMDgsXG4gICAgICB9KVxuICAgICk7XG4gICAgY291cnRCYXNlLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgY291cnRCYXNlLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgIHRoaXMuc2NlbmUuYWRkKGNvdXJ0QmFzZSk7XG5cbiAgICAvLyBDcmlzcCBmdXRzYWwgbWFya2luZ3Mgb3ZlcmxheSBwbGFuZVxuICAgIGNvbnN0IG1hcmtpbmdzID0gbmV3IFRIUkVFLk1lc2goXG4gICAgICBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeShDT1VSVF9MRU5HVEggKyAxLjIsIENPVVJUX1dJRFRIICsgMS4yKSxcbiAgICAgIG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIG1hcDogdGhpcy5jcmVhdGVDb3VydE92ZXJsYXlUZXh0dXJlKCksXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICByb3VnaG5lc3M6IDAuMzUsXG4gICAgICAgIG1ldGFsbmVzczogMC4wNSxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICAgIHBvbHlnb25PZmZzZXQ6IHRydWUsXG4gICAgICAgIHBvbHlnb25PZmZzZXRGYWN0b3I6IC0xLFxuICAgICAgfSlcbiAgICApO1xuICAgIG1hcmtpbmdzLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgbWFya2luZ3MucG9zaXRpb24ueSA9IDAuMDA4O1xuICAgIG1hcmtpbmdzLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgIHRoaXMuc2NlbmUuYWRkKG1hcmtpbmdzKTtcblxuICAgIC8vIDIuIFBlcmltZXRlciBkYXNoZXIgYm9hcmRzICsgTkVYVVMgTEVEIGFkIGJvYXJkc1xuICAgIGNvbnN0IGFkVGV4ID0gdGhpcy5jcmVhdGVBZEJvYXJkVGV4dHVyZSgpO1xuICAgIGNvbnN0IGJvYXJkTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIG1hcDogYWRUZXgsXG4gICAgICBlbWlzc2l2ZTogbmV3IFRIUkVFLkNvbG9yKCcjMWMwYjEyJyksXG4gICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC40NSxcbiAgICAgIHJvdWdobmVzczogMC40LFxuICAgICAgbWV0YWxuZXNzOiAwLjI1LFxuICAgIH0pO1xuICAgIGNvbnN0IGRhcmtUcmltTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAnIzEyMTUxZicsXG4gICAgICByb3VnaG5lc3M6IDAuNSxcbiAgICAgIG1ldGFsbmVzczogMC40LFxuICAgIH0pO1xuICAgIGNvbnN0IHJlZExlZE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogJyNFMTFENDgnLFxuICAgICAgZW1pc3NpdmU6IG5ldyBUSFJFRS5Db2xvcignI0UxMUQ0OCcpLFxuICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDEuNSxcbiAgICAgIHJvdWdobmVzczogMC4yLFxuICAgIH0pO1xuXG4gICAgY29uc3QgYm9hcmRIID0gMS4wNTtcbiAgICAvLyBGYXIgc2lkZWxpbmUgKC1aKVxuICAgIGNvbnN0IGZhckJvYXJkID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KENPVVJUX0xFTkdUSCArIDAuNiwgYm9hcmRILCAwLjI1KSwgYm9hcmRNYXQpO1xuICAgIGZhckJvYXJkLnBvc2l0aW9uLnNldCgwLCBib2FyZEggLyAyLCAtSEFMRl9XSURUSCAtIDAuMTUpO1xuICAgIHRoaXMuc2NlbmUuYWRkKGZhckJvYXJkKTtcblxuICAgIGNvbnN0IGZhclJhaWwgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoQ09VUlRfTEVOR1RIICsgMC42LCAwLjA3LCAwLjI5KSwgcmVkTGVkTWF0KTtcbiAgICBmYXJSYWlsLnBvc2l0aW9uLnNldCgwLCBib2FyZEggKyAwLjAzLCAtSEFMRl9XSURUSCAtIDAuMTUpO1xuICAgIHRoaXMuc2NlbmUuYWRkKGZhclJhaWwpO1xuXG4gICAgLy8gTmVhciBzaWRlbGluZSAoK1opIC0gc2xpZ2h0bHkgbG93ZXIgc28gYnJvYWRjYXN0IGNhbWVyYSBuZXZlciBjbGlwc1xuICAgIGNvbnN0IG5lYXJCb2FyZCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeShDT1VSVF9MRU5HVEggKyAwLjYsIDAuNTIsIDAuMjIpLCBkYXJrVHJpbU1hdCk7XG4gICAgbmVhckJvYXJkLnBvc2l0aW9uLnNldCgwLCAwLjI2LCBIQUxGX1dJRFRIICsgMC4xNSk7XG4gICAgdGhpcy5zY2VuZS5hZGQobmVhckJvYXJkKTtcblxuICAgIGNvbnN0IG5lYXJSYWlsID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KENPVVJUX0xFTkdUSCArIDAuNiwgMC4wNiwgMC4yNSksIHJlZExlZE1hdCk7XG4gICAgbmVhclJhaWwucG9zaXRpb24uc2V0KDAsIDAuNTQsIEhBTEZfV0lEVEggKyAwLjE1KTtcbiAgICB0aGlzLnNjZW5lLmFkZChuZWFyUmFpbCk7XG5cbiAgICAvLyBFbmQgYm9hcmRzIChzcGxpdCBhcm91bmQgZ29hbCBtb3V0aHMpXG4gICAgY29uc3Qgc2lkZUVuZExlbiA9IEhBTEZfV0lEVEggLSBIQUxGX0dPQUxfV0lEVEg7XG4gICAgZm9yIChjb25zdCBzeCBvZiBbLTEsIDFdKSB7XG4gICAgICBmb3IgKGNvbnN0IHN6IG9mIFstMSwgMV0pIHtcbiAgICAgICAgY29uc3Qgc2VnID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDAuMjUsIGJvYXJkSCwgc2lkZUVuZExlbiksIGJvYXJkTWF0KTtcbiAgICAgICAgc2VnLnBvc2l0aW9uLnNldChzeCAqIChIQUxGX0xFTkdUSCArIDAuMTUpLCBib2FyZEggLyAyLCBzeiAqIChIQUxGX0dPQUxfV0lEVEggKyBzaWRlRW5kTGVuIC8gMikpO1xuICAgICAgICB0aGlzLnNjZW5lLmFkZChzZWcpO1xuXG4gICAgICAgIGNvbnN0IHJhaWwgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4yOSwgMC4wNywgc2lkZUVuZExlbiksIHJlZExlZE1hdCk7XG4gICAgICAgIHJhaWwucG9zaXRpb24uc2V0KHN4ICogKEhBTEZfTEVOR1RIICsgMC4xNSksIGJvYXJkSCArIDAuMDMsIHN6ICogKEhBTEZfR09BTF9XSURUSCArIHNpZGVFbmRMZW4gLyAyKSk7XG4gICAgICAgIHRoaXMuc2NlbmUuYWRkKHJhaWwpO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDMuIEdvYWwgbmV0cyAocGFpcmVkIHdpdGggbG9hZGVkIGdvYWxfZnJhbWUuZ2xiKVxuICAgIGNvbnN0IG5ldE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBtYXA6IHRoaXMuY3JlYXRlTmV0VGV4dHVyZSgpLFxuICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICBvcGFjaXR5OiAwLjcyLFxuICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgIHJvdWdobmVzczogMC44LFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgfSk7XG5cbiAgICBmb3IgKGNvbnN0IHN4IG9mIFstMSwgMV0pIHtcbiAgICAgIGNvbnN0IGd4ID0gc3ggKiBIQUxGX0xFTkdUSDtcbiAgICAgIGNvbnN0IGJhY2tOZXQgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeShHT0FMX1dJRFRILCBHT0FMX0hFSUdIVCksIG5ldE1hdCk7XG4gICAgICBiYWNrTmV0LnBvc2l0aW9uLnNldChneCArIHN4ICogR09BTF9ERVBUSCwgR09BTF9IRUlHSFQgLyAyLCAwKTtcbiAgICAgIGJhY2tOZXQucm90YXRpb24ueSA9IHN4ID09PSAxID8gLU1hdGguUEkgLyAyIDogTWF0aC5QSSAvIDI7XG4gICAgICB0aGlzLnNjZW5lLmFkZChiYWNrTmV0KTtcbiAgICAgIHRoaXMubmV0TWVzaGVzLnB1c2goYmFja05ldCk7XG5cbiAgICAgIGNvbnN0IHRvcE5ldCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KEdPQUxfREVQVEgsIEdPQUxfV0lEVEgpLCBuZXRNYXQpO1xuICAgICAgdG9wTmV0LnBvc2l0aW9uLnNldChneCArIHN4ICogKEdPQUxfREVQVEggLyAyKSwgR09BTF9IRUlHSFQgLSAwLjA0LCAwKTtcbiAgICAgIHRvcE5ldC5yb3RhdGlvbi54ID0gTWF0aC5QSSAvIDI7XG4gICAgICB0aGlzLnNjZW5lLmFkZCh0b3BOZXQpO1xuXG4gICAgICBmb3IgKGNvbnN0IHN6IG9mIFstMSwgMV0pIHtcbiAgICAgICAgY29uc3Qgc2lkZU5ldCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KEdPQUxfREVQVEgsIEdPQUxfSEVJR0hUKSwgbmV0TWF0KTtcbiAgICAgICAgc2lkZU5ldC5wb3NpdGlvbi5zZXQoZ3ggKyBzeCAqIChHT0FMX0RFUFRIIC8gMiksIEdPQUxfSEVJR0hUIC8gMiwgc3ogKiBIQUxGX0dPQUxfV0lEVEgpO1xuICAgICAgICB0aGlzLnNjZW5lLmFkZChzaWRlTmV0KTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyA0LiBUaWVyZWQgZGFyayBpbmRvb3Igc3RhZGl1bSBzdGFuZHNcbiAgICBjb25zdCBzdGFuZE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogJyMxMTE0MWUnLFxuICAgICAgcm91Z2huZXNzOiAwLjg1LFxuICAgICAgbWV0YWxuZXNzOiAwLjE1LFxuICAgIH0pO1xuICAgIGZvciAobGV0IHRpZXIgPSAwOyB0aWVyIDwgNDsgdGllcisrKSB7XG4gICAgICBjb25zdCB5ID0gMS4yICsgdGllciAqIDEuMTU7XG4gICAgICBjb25zdCB6T2ZmID0gSEFMRl9XSURUSCArIDIuNCArIHRpZXIgKiAxLjU7XG4gICAgICBjb25zdCBmYXJUaWVyID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KENPVVJUX0xFTkdUSCArIDE0LCAwLjksIDEuNDUpLCBzdGFuZE1hdCk7XG4gICAgICBmYXJUaWVyLnBvc2l0aW9uLnNldCgwLCB5LCAtek9mZik7XG4gICAgICB0aGlzLnNjZW5lLmFkZChmYXJUaWVyKTtcblxuICAgICAgLy8gRW5kIHN0YW5kc1xuICAgICAgY29uc3QgeE9mZiA9IEhBTEZfTEVOR1RIICsgMy4yICsgdGllciAqIDEuNTtcbiAgICAgIGZvciAoY29uc3Qgc3ggb2YgWy0xLCAxXSkge1xuICAgICAgICBjb25zdCBlbmRUaWVyID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDEuNDUsIDAuOSwgQ09VUlRfV0lEVEggKyA2KSwgc3RhbmRNYXQpO1xuICAgICAgICBlbmRUaWVyLnBvc2l0aW9uLnNldChzeCAqIHhPZmYsIHksIDApO1xuICAgICAgICB0aGlzLnNjZW5lLmFkZChlbmRUaWVyKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyA1LiBPdmVyaGVhZCBhcmVuYSByb29mIHRydXNzZXMgJiBnbG93aW5nIExFRCBsaWdodCBiYXJzXG4gICAgY29uc3QgdHJ1c3NNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogJyMxODFjMjgnLCByb3VnaG5lc3M6IDAuNSwgbWV0YWxuZXNzOiAwLjcgfSk7XG4gICAgY29uc3QgbGlnaHRCYXJNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6ICcjZmZmZmZmJyxcbiAgICAgIGVtaXNzaXZlOiBuZXcgVEhSRUUuQ29sb3IoJyNlZWY2ZmYnKSxcbiAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjgsXG4gICAgfSk7XG4gICAgZm9yIChjb25zdCBseCBvZiBbLTExLCAwLCAxMV0pIHtcbiAgICAgIGNvbnN0IGJlYW0gPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC40NSwgMC40NSwgQ09VUlRfV0lEVEggKyAxMCksIHRydXNzTWF0KTtcbiAgICAgIGJlYW0ucG9zaXRpb24uc2V0KGx4LCAxOC41LCAwKTtcbiAgICAgIHRoaXMuc2NlbmUuYWRkKGJlYW0pO1xuXG4gICAgICBjb25zdCBsZWQgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4yNCwgMC4xLCBDT1VSVF9XSURUSCAtIDIpLCBsaWdodEJhck1hdCk7XG4gICAgICBsZWQucG9zaXRpb24uc2V0KGx4LCAxOC4yMiwgMCk7XG4gICAgICB0aGlzLnNjZW5lLmFkZChsZWQpO1xuICAgIH1cblxuICAgIC8vIDYuIEluc3RhbmNlZCBzdGFkaXVtIGF1ZGllbmNlIHNpbGhvdWV0dGVzXG4gICAgdGhpcy5idWlsZENyb3dkKDI4MCk7XG4gIH1cblxuICBwcml2YXRlIGJ1aWxkQ3Jvd2QoY291bnQ6IG51bWJlcik6IHZvaWQge1xuICAgIGlmICh0aGlzLmNyb3dkTWVzaCkge1xuICAgICAgdGhpcy5zY2VuZS5yZW1vdmUodGhpcy5jcm93ZE1lc2gpO1xuICAgICAgdGhpcy5jcm93ZE1lc2guZ2VvbWV0cnkuZGlzcG9zZSgpO1xuICAgICAgKHRoaXMuY3Jvd2RNZXNoLm1hdGVyaWFsIGFzIFRIUkVFLk1hdGVyaWFsKS5kaXNwb3NlKCk7XG4gICAgICB0aGlzLmNyb3dkTWVzaCA9IG51bGw7XG4gICAgfVxuXG4gICAgdGhpcy5jcm93ZENvdW50ID0gY291bnQ7XG4gICAgdGhpcy5jcm93ZEJhc2VUcmFuc2Zvcm1zID0gW107XG5cbiAgICBjb25zdCBnZW8gPSBuZXcgVEhSRUUuQ2Fwc3VsZUdlb21ldHJ5KDAuMjQsIDAuNDIsIDQsIDYpO1xuICAgIGNvbnN0IG1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogJyNmZmZmZmYnLFxuICAgICAgcm91Z2huZXNzOiAwLjg1LFxuICAgICAgbWV0YWxuZXNzOiAwLjA1LFxuICAgIH0pO1xuXG4gICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5JbnN0YW5jZWRNZXNoKGdlbywgbWF0LCBjb3VudCk7XG4gICAgY29uc3QgcGFsZXR0ZSA9IFtcbiAgICAgIG5ldyBUSFJFRS5Db2xvcignIzFmMjYzOCcpLFxuICAgICAgbmV3IFRIUkVFLkNvbG9yKCcjMmMzMzQ3JyksXG4gICAgICBuZXcgVEhSRUUuQ29sb3IoJyNlMTFkNDgnKSxcbiAgICAgIG5ldyBUSFJFRS5Db2xvcignIzlmMTIzOScpLFxuICAgICAgbmV3IFRIUkVFLkNvbG9yKCcjMzM0MTU1JyksXG4gICAgICBuZXcgVEhSRUUuQ29sb3IoJyM0NzU1NjknKSxcbiAgICBdO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjb3VudDsgaSsrKSB7XG4gICAgICBjb25zdCBzZWN0aW9uID0gaSAlIDU7XG4gICAgICBjb25zdCB0aWVyID0gTWF0aC5mbG9vcigoaSAqIDcpICUgNCk7XG4gICAgICBsZXQgeCA9IDA7XG4gICAgICBsZXQgeiA9IDA7XG4gICAgICBsZXQgcnkgPSAwO1xuXG4gICAgICBpZiAoc2VjdGlvbiA8IDMpIHtcbiAgICAgICAgLy8gRmFyIHNpZGVsaW5lIGNyb3dkXG4gICAgICAgIHggPSAoKGkgKiAxLjczKSAlIChDT1VSVF9MRU5HVEggKyA4KSkgLSAoQ09VUlRfTEVOR1RIICsgOCkgLyAyO1xuICAgICAgICB6ID0gLShIQUxGX1dJRFRIICsgMi4zICsgdGllciAqIDEuNSk7XG4gICAgICAgIHJ5ID0gMDtcbiAgICAgIH0gZWxzZSBpZiAoc2VjdGlvbiA9PT0gMykge1xuICAgICAgICAvLyBMZWZ0IGVuZCBjcm93ZFxuICAgICAgICB4ID0gLShIQUxGX0xFTkdUSCArIDMuMSArIHRpZXIgKiAxLjUpO1xuICAgICAgICB6ID0gKChpICogMi4xNykgJSAoQ09VUlRfV0lEVEggKyAyKSkgLSAoQ09VUlRfV0lEVEggKyAyKSAvIDI7XG4gICAgICAgIHJ5ID0gTWF0aC5QSSAvIDI7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICAvLyBSaWdodCBlbmQgY3Jvd2RcbiAgICAgICAgeCA9IEhBTEZfTEVOR1RIICsgMy4xICsgdGllciAqIDEuNTtcbiAgICAgICAgeiA9ICgoaSAqIDIuMzEpICUgKENPVVJUX1dJRFRIICsgMikpIC0gKENPVVJUX1dJRFRIICsgMikgLyAyO1xuICAgICAgICByeSA9IC1NYXRoLlBJIC8gMjtcbiAgICAgIH1cblxuICAgICAgY29uc3QgeSA9IDIuMCArIHRpZXIgKiAxLjE1O1xuICAgICAgdGhpcy5jcm93ZEJhc2VUcmFuc2Zvcm1zLnB1c2goeyB4LCB5LCB6LCByeSwgcGhhc2U6IGkgKiAwLjcxIH0pO1xuICAgICAgdGhpcy5kdW1teS5wb3NpdGlvbi5zZXQoeCwgeSwgeik7XG4gICAgICB0aGlzLmR1bW15LnJvdGF0aW9uLnNldCgwLCByeSwgMCk7XG4gICAgICB0aGlzLmR1bW15LnNjYWxlLnNldCgxLCAwLjkgKyAoaSAlIDMpICogMC4wOCwgMSk7XG4gICAgICB0aGlzLmR1bW15LnVwZGF0ZU1hdHJpeCgpO1xuICAgICAgbWVzaC5zZXRNYXRyaXhBdChpLCB0aGlzLmR1bW15Lm1hdHJpeCk7XG4gICAgICBtZXNoLnNldENvbG9yQXQoaSwgcGFsZXR0ZVtpICUgcGFsZXR0ZS5sZW5ndGhdKTtcbiAgICB9XG5cbiAgICBtZXNoLmluc3RhbmNlTWF0cml4Lm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICBpZiAobWVzaC5pbnN0YW5jZUNvbG9yKSBtZXNoLmluc3RhbmNlQ29sb3IubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgIHRoaXMuY3Jvd2RNZXNoID0gbWVzaDtcbiAgICB0aGlzLnNjZW5lLmFkZChtZXNoKTtcbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRTZWxlY3Rpb25JbmRpY2F0b3JzKCk6IHZvaWQge1xuICAgIGNvbnN0IHJpbmdHZW8gPSBuZXcgVEhSRUUuUmluZ0dlb21ldHJ5KDAuNTYsIDAuNzQsIDMyKTtcbiAgICByaW5nR2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICBjb25zdCByaW5nTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAnI0UxMUQ0OCcsXG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIG9wYWNpdHk6IDAuOSxcbiAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICB9KTtcbiAgICB0aGlzLnNlbGVjdGlvblJpbmcgPSBuZXcgVEhSRUUuTWVzaChyaW5nR2VvLCByaW5nTWF0KTtcbiAgICB0aGlzLnNlbGVjdGlvblJpbmcucG9zaXRpb24ueSA9IDAuMDM7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5zZWxlY3Rpb25SaW5nKTtcblxuICAgIGNvbnN0IGFycm93R2VvID0gbmV3IFRIUkVFLkNvbmVHZW9tZXRyeSgwLjE4LCAwLjM0LCA0KTtcbiAgICBhcnJvd0dlby5yb3RhdGVYKE1hdGguUEkpO1xuICAgIGNvbnN0IGFycm93TWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHsgY29sb3I6ICcjRkI3MTg1JyB9KTtcbiAgICB0aGlzLnNlbGVjdGlvbkFycm93ID0gbmV3IFRIUkVFLk1lc2goYXJyb3dHZW8sIGFycm93TWF0KTtcbiAgICB0aGlzLnNlbGVjdGlvbkFycm93LnBvc2l0aW9uLnkgPSAyLjI1O1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMuc2VsZWN0aW9uQXJyb3cpO1xuICB9XG5cbiAgcHJpdmF0ZSBidWlsZFRyYWluaW5nVGFyZ2V0KCk6IHZvaWQge1xuICAgIHRoaXMudHJhaW5pbmdUYXJnZXRNZXNoID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgY29uc3Qgb3V0ZXIgPSBuZXcgVEhSRUUuTWVzaChcbiAgICAgIG5ldyBUSFJFRS5Ub3J1c0dlb21ldHJ5KDAuNTUsIDAuMDYsIDgsIDI0KSxcbiAgICAgIG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiAnI0UxMUQ0OCcsXG4gICAgICAgIGVtaXNzaXZlOiBuZXcgVEhSRUUuQ29sb3IoJyNFMTFENDgnKSxcbiAgICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDEuNixcbiAgICAgIH0pXG4gICAgKTtcbiAgICBvdXRlci5yb3RhdGlvbi55ID0gTWF0aC5QSSAvIDI7XG4gICAgdGhpcy50cmFpbmluZ1RhcmdldE1lc2guYWRkKG91dGVyKTtcbiAgICB0aGlzLnRyYWluaW5nVGFyZ2V0TWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy50cmFpbmluZ1RhcmdldE1lc2gpO1xuICB9XG5cbiAgYXN5bmMgbG9hZEFzc2V0cygpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBjb25zdCBsb2FkZXIgPSBuZXcgR0xURkxvYWRlcigpO1xuICAgIGNvbnN0IFtwbGF5ZXJHbHRmLCBiYWxsR2x0ZiwgZ29hbEdsdGZdID0gYXdhaXQgUHJvbWlzZS5hbGwoW1xuICAgICAgbG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy9wbGF5ZXIuZ2xiJyksXG4gICAgICBsb2FkZXIubG9hZEFzeW5jKCdhc3NldHMvbW9kZWxzL2Z1dHNhbF9iYWxsLmdsYicpLFxuICAgICAgbG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy9nb2FsX2ZyYW1lLmdsYicpLFxuICAgIF0pO1xuXG4gICAgdGhpcy5wbGF5ZXJUZW1wbGF0ZSA9IHBsYXllckdsdGYuc2NlbmU7XG4gICAgdGhpcy5wbGF5ZXJUZW1wbGF0ZS50cmF2ZXJzZSgoY2hpbGQpID0+IHtcbiAgICAgIGlmICgoY2hpbGQgYXMgVEhSRUUuTWVzaCkuaXNNZXNoKSB7XG4gICAgICAgIGNoaWxkLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgICBjaGlsZC5yZWNlaXZlU2hhZG93ID0gZmFsc2U7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICAvLyBQbGFjZSBsZWZ0IGFuZCByaWdodCBnb2FscyBmcm9tIGdvYWxfZnJhbWUuZ2xiXG4gICAgLy8gSW4gZ29hbF9mcmFtZS5nbGIsIG9wZW5pbmcgaXMgYXQgWj0wLCBiYWNrIGZyYW1lIGV4dGVuZHMgdG8gK1ouXG4gICAgLy8gUmlnaHQgZ29hbCAoeCA9ICtIQUxGX0xFTkdUSCk6IHJvdGF0ZSAtUEkvMiBhcm91bmQgWSBzbyArWiBwb2ludHMgdG8gK1ggKGludG8gbmV0IGJlaGluZCByaWdodCBsaW5lKVxuICAgIGNvbnN0IHJpZ2h0R29hbCA9IGdvYWxHbHRmLnNjZW5lLmNsb25lKHRydWUpO1xuICAgIHJpZ2h0R29hbC5wb3NpdGlvbi5zZXQoSEFMRl9MRU5HVEgsIDAsIDApO1xuICAgIHJpZ2h0R29hbC5yb3RhdGlvbi55ID0gTWF0aC5QSSAvIDI7XG4gICAgcmlnaHRHb2FsLnRyYXZlcnNlKChjKSA9PiB7XG4gICAgICBpZiAoKGMgYXMgVEhSRUUuTWVzaCkuaXNNZXNoKSB7XG4gICAgICAgIGMuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgIGMucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICB9XG4gICAgfSk7XG4gICAgdGhpcy5zY2VuZS5hZGQocmlnaHRHb2FsKTtcblxuICAgIGNvbnN0IGxlZnRHb2FsID0gZ29hbEdsdGYuc2NlbmUuY2xvbmUodHJ1ZSk7XG4gICAgbGVmdEdvYWwucG9zaXRpb24uc2V0KC1IQUxGX0xFTkdUSCwgMCwgMCk7XG4gICAgbGVmdEdvYWwucm90YXRpb24ueSA9IC1NYXRoLlBJIC8gMjtcbiAgICBsZWZ0R29hbC50cmF2ZXJzZSgoYykgPT4ge1xuICAgICAgaWYgKChjIGFzIFRIUkVFLk1lc2gpLmlzTWVzaCkge1xuICAgICAgICBjLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgICBjLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgfVxuICAgIH0pO1xuICAgIHRoaXMuc2NlbmUuYWRkKGxlZnRHb2FsKTtcblxuICAgIC8vIEJhbGwgc2V0dXA6IGNlbnRlciB0aGUgbW9kZWwgaW5zaWRlIGJhbGxTcGluUGl2b3Qgc28gcm90YXRpb25zIHNwaW4gY2xlYW5seSBhcm91bmQgY2VudGVyXG4gICAgY29uc3QgYmFsbE1lc2ggPSBiYWxsR2x0Zi5zY2VuZTtcbiAgICBiYWxsTWVzaC5wb3NpdGlvbi55ID0gLUJBTExfUkFESVVTO1xuICAgIGJhbGxNZXNoLnRyYXZlcnNlKChjKSA9PiB7XG4gICAgICBpZiAoKGMgYXMgVEhSRUUuTWVzaCkuaXNNZXNoKSB7XG4gICAgICAgIGMuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICB9XG4gICAgfSk7XG4gICAgdGhpcy5iYWxsU3BpblBpdm90LmFkZChiYWxsTWVzaCk7XG4gICAgdGhpcy5iYWxsR3JvdXAuYWRkKHRoaXMuYmFsbFNwaW5QaXZvdCk7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5iYWxsR3JvdXApO1xuXG4gICAgY29uc3QgYnNHZW8gPSBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgwLjc1LCAwLjc1KTtcbiAgICBic0dlby5yb3RhdGVYKC1NYXRoLlBJIC8gMik7XG4gICAgdGhpcy5iYWxsU2hhZG93ID0gbmV3IFRIUkVFLk1lc2goYnNHZW8sIHRoaXMuY29udGFjdFNoYWRvd01hdCk7XG4gICAgdGhpcy5iYWxsU2hhZG93LnBvc2l0aW9uLnkgPSAwLjAyNTtcbiAgICB0aGlzLnNjZW5lLmFkZCh0aGlzLmJhbGxTaGFkb3cpO1xuICB9XG5cbiAgcHJpdmF0ZSBjcmVhdGVOdW1iZXJCYWRnZVRleHR1cmUobnVtOiBudW1iZXIpOiBUSFJFRS5DYW52YXNUZXh0dXJlIHtcbiAgICBjb25zdCBjID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gICAgYy53aWR0aCA9IDEyODtcbiAgICBjLmhlaWdodCA9IDEyODtcbiAgICBjb25zdCBjdHggPSBjLmdldENvbnRleHQoJzJkJykhO1xuICAgIGN0eC5jbGVhclJlY3QoMCwgMCwgMTI4LCAxMjgpO1xuICAgIGN0eC5mb250ID0gJzcwMCA4NHB4IFwiQ2hha3JhIFBldGNoXCIsIHNhbnMtc2VyaWYnO1xuICAgIGN0eC50ZXh0QWxpZ24gPSAnY2VudGVyJztcbiAgICBjdHgudGV4dEJhc2VsaW5lID0gJ21pZGRsZSc7XG4gICAgY3R4LmxpbmVXaWR0aCA9IDg7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoMTAsIDEwLCAxNSwgMC44NSknO1xuICAgIGN0eC5zdHJva2VUZXh0KFN0cmluZyhudW0pLCA2NCwgNjgpO1xuICAgIGN0eC5maWxsU3R5bGUgPSAnI0Y4RkFGQyc7XG4gICAgY3R4LmZpbGxUZXh0KFN0cmluZyhudW0pLCA2NCwgNjgpO1xuICAgIGNvbnN0IHRleCA9IG5ldyBUSFJFRS5DYW52YXNUZXh0dXJlKGMpO1xuICAgIHRleC5jb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gICAgcmV0dXJuIHRleDtcbiAgfVxuXG4gIHN5bmNQbGF5ZXJzUm9zdGVyKFxuICAgIHBsYXllcnM6IFBsYXllckVudGl0eVtdLFxuICAgIGhvbWVUZWFtOiBUZWFtQ29uZmlnLFxuICAgIGF3YXlUZWFtOiBUZWFtQ29uZmlnLFxuICAgIGN1c3RvbUhvbWVQcmltYXJ5OiBzdHJpbmcgfCBudWxsLFxuICAgIGN1c3RvbUhvbWVTZWNvbmRhcnk6IHN0cmluZyB8IG51bGxcbiAgKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLnBsYXllclRlbXBsYXRlKSByZXR1cm47XG5cbiAgICAvLyBSZW1vdmUgc3RhbGUgcmlncyBpZiBjb3VudC9pZHMgY2hhbmdlZFxuICAgIGZvciAoY29uc3QgW2lkLCByaWddIG9mIHRoaXMucGxheWVyUmlncykge1xuICAgICAgaWYgKCFwbGF5ZXJzLnNvbWUoKHApID0+IHAuaWQgPT09IGlkKSkge1xuICAgICAgICB0aGlzLnNjZW5lLnJlbW92ZShyaWcucm9vdCk7XG4gICAgICAgIHRoaXMuc2NlbmUucmVtb3ZlKHJpZy5zaGFkb3cpO1xuICAgICAgICB0aGlzLnBsYXllclJpZ3MuZGVsZXRlKGlkKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBwbGF5ZXJzLmZvckVhY2goKHAsIGlkeCkgPT4ge1xuICAgICAgY29uc3QgdGVhbSA9IHAuc2lkZSA9PT0gJ2hvbWUnID8gaG9tZVRlYW0gOiBhd2F5VGVhbTtcbiAgICAgIGNvbnN0IHByaW1hcnlIZXggPVxuICAgICAgICBwLnJvbGUgPT09ICdnaydcbiAgICAgICAgICA/IHRlYW0uZ2tDb2xvclxuICAgICAgICAgIDogcC5zaWRlID09PSAnaG9tZScgJiYgY3VzdG9tSG9tZVByaW1hcnlcbiAgICAgICAgICAgID8gY3VzdG9tSG9tZVByaW1hcnlcbiAgICAgICAgICAgIDogdGVhbS5wcmltYXJ5Q29sb3I7XG4gICAgICBjb25zdCBzZWNvbmRhcnlIZXggPVxuICAgICAgICBwLnNpZGUgPT09ICdob21lJyAmJiBjdXN0b21Ib21lU2Vjb25kYXJ5ID8gY3VzdG9tSG9tZVNlY29uZGFyeSA6IHRlYW0uc2Vjb25kYXJ5Q29sb3I7XG5cbiAgICAgIGxldCByaWcgPSB0aGlzLnBsYXllclJpZ3MuZ2V0KHAuaWQpO1xuICAgICAgaWYgKCFyaWcpIHtcbiAgICAgICAgY29uc3Qgcm9vdCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgICBjb25zdCBtb2RlbCA9IHRoaXMucGxheWVyVGVtcGxhdGUhLmNsb25lKHRydWUpO1xuICAgICAgICBsZXQgcHJpbWFyeU1hdDogVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwgfCBudWxsID0gbnVsbDtcbiAgICAgICAgbGV0IHNlY29uZGFyeU1hdDogVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwgfCBudWxsID0gbnVsbDtcblxuICAgICAgICBjb25zdCBza2luTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgICAgICBjb2xvcjogU0tJTl9UT05FU1tpZHggJSBTS0lOX1RPTkVTLmxlbmd0aF0sXG4gICAgICAgICAgcm91Z2huZXNzOiAwLjY1LFxuICAgICAgICB9KTtcbiAgICAgICAgY29uc3QgaGFpck1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICAgICAgY29sb3I6IEhBSVJfVE9ORVNbaWR4ICUgSEFJUl9UT05FUy5sZW5ndGhdLFxuICAgICAgICAgIHJvdWdobmVzczogMC43MixcbiAgICAgICAgfSk7XG5cbiAgICAgICAgbW9kZWwudHJhdmVyc2UoKG9iaikgPT4ge1xuICAgICAgICAgIGNvbnN0IG1lc2ggPSBvYmogYXMgVEhSRUUuTWVzaDtcbiAgICAgICAgICBpZiAoIW1lc2guaXNNZXNoKSByZXR1cm47XG4gICAgICAgICAgY29uc3Qgb3JpZyA9IG1lc2gubWF0ZXJpYWwgYXMgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWw7XG4gICAgICAgICAgaWYgKG9yaWc/Lm5hbWUgPT09ICdKZXJzZXlQcmltYXJ5Jykge1xuICAgICAgICAgICAgaWYgKCFwcmltYXJ5TWF0KSB7XG4gICAgICAgICAgICAgIHByaW1hcnlNYXQgPSBvcmlnLmNsb25lKCk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBtZXNoLm1hdGVyaWFsID0gcHJpbWFyeU1hdDtcbiAgICAgICAgICB9IGVsc2UgaWYgKG9yaWc/Lm5hbWUgPT09ICdKZXJzZXlTZWNvbmRhcnknKSB7XG4gICAgICAgICAgICBpZiAoIXNlY29uZGFyeU1hdCkge1xuICAgICAgICAgICAgICBzZWNvbmRhcnlNYXQgPSBvcmlnLmNsb25lKCk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBtZXNoLm1hdGVyaWFsID0gc2Vjb25kYXJ5TWF0O1xuICAgICAgICAgIH0gZWxzZSBpZiAob3JpZz8ubmFtZSA9PT0gJ1NraW4nKSB7XG4gICAgICAgICAgICBtZXNoLm1hdGVyaWFsID0gc2tpbk1hdDtcbiAgICAgICAgICB9IGVsc2UgaWYgKG9yaWc/Lm5hbWUgPT09ICdIYWlyJykge1xuICAgICAgICAgICAgbWVzaC5tYXRlcmlhbCA9IGhhaXJNYXQ7XG4gICAgICAgICAgfVxuICAgICAgICB9KTtcblxuICAgICAgICByb290LmFkZChtb2RlbCk7XG5cbiAgICAgICAgY29uc3QgdG9yc28gPSBtb2RlbC5nZXRPYmplY3RCeU5hbWUoJ1RvcnNvUGl2b3QnKSA/PyBudWxsO1xuICAgICAgICBjb25zdCBiYWRnZUdlbyA9IG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KDAuMjgsIDAuMjgpO1xuICAgICAgICBjb25zdCBiYWRnZU1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICAgICAgbWFwOiB0aGlzLmNyZWF0ZU51bWJlckJhZGdlVGV4dHVyZShwLm51bWJlciksXG4gICAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICAgIH0pO1xuICAgICAgICBjb25zdCBudW1iZXJCYWRnZSA9IG5ldyBUSFJFRS5NZXNoKGJhZGdlR2VvLCBiYWRnZU1hdCk7XG4gICAgICAgIC8vIE9uIHBsYXllci5nbGIsIFBsYXllclJvb3QgaXMgcm90YXRlZCBQSSBhcm91bmQgWSBzbyBsb2NhbCArWiBpcyBiYWNrIG9mIHRvcnNvXG4gICAgICAgIG51bWJlckJhZGdlLnBvc2l0aW9uLnNldCgwLCAwLjI4LCAwLjE2NSk7XG4gICAgICAgIGlmICh0b3JzbykgdG9yc28uYWRkKG51bWJlckJhZGdlKTtcblxuICAgICAgICBjb25zdCBzaEdlbyA9IG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KDEuMTUsIDEuMTUpO1xuICAgICAgICBzaEdlby5yb3RhdGVYKC1NYXRoLlBJIC8gMik7XG4gICAgICAgIGNvbnN0IHNoYWRvdyA9IG5ldyBUSFJFRS5NZXNoKHNoR2VvLCB0aGlzLmNvbnRhY3RTaGFkb3dNYXQpO1xuICAgICAgICBzaGFkb3cucG9zaXRpb24ueSA9IDAuMDIyO1xuICAgICAgICB0aGlzLnNjZW5lLmFkZChzaGFkb3cpO1xuICAgICAgICB0aGlzLnNjZW5lLmFkZChyb290KTtcblxuICAgICAgICByaWcgPSB7XG4gICAgICAgICAgcm9vdCxcbiAgICAgICAgICBtb2RlbCxcbiAgICAgICAgICBwZWx2aXM6IG1vZGVsLmdldE9iamVjdEJ5TmFtZSgnUGVsdmlzUGl2b3QnKSA/PyBudWxsLFxuICAgICAgICAgIHRvcnNvLFxuICAgICAgICAgIGhlYWQ6IG1vZGVsLmdldE9iamVjdEJ5TmFtZSgnSGVhZFBpdm90JykgPz8gbnVsbCxcbiAgICAgICAgICBhcm1MOiBtb2RlbC5nZXRPYmplY3RCeU5hbWUoJ0FybVBpdm90X0wnKSA/PyBudWxsLFxuICAgICAgICAgIGFybVI6IG1vZGVsLmdldE9iamVjdEJ5TmFtZSgnQXJtUGl2b3RfUicpID8/IG51bGwsXG4gICAgICAgICAgbGVnTDogbW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdMZWdQaXZvdF9MJykgPz8gbnVsbCxcbiAgICAgICAgICBsZWdSOiBtb2RlbC5nZXRPYmplY3RCeU5hbWUoJ0xlZ1Bpdm90X1InKSA/PyBudWxsLFxuICAgICAgICAgIHNoYWRvdyxcbiAgICAgICAgICBwcmltYXJ5TWF0LFxuICAgICAgICAgIHNlY29uZGFyeU1hdCxcbiAgICAgICAgICBudW1iZXJCYWRnZSxcbiAgICAgICAgfTtcbiAgICAgICAgdGhpcy5wbGF5ZXJSaWdzLnNldChwLmlkLCByaWcpO1xuICAgICAgfVxuXG4gICAgICBpZiAocmlnLnByaW1hcnlNYXQpIHJpZy5wcmltYXJ5TWF0LmNvbG9yLnNldChwcmltYXJ5SGV4KTtcbiAgICAgIGlmIChyaWcuc2Vjb25kYXJ5TWF0KSByaWcuc2Vjb25kYXJ5TWF0LmNvbG9yLnNldChzZWNvbmRhcnlIZXgpO1xuICAgIH0pO1xuICB9XG5cbiAgYXN5bmMgd2FybXVwKCk6IFByb21pc2U8dm9pZD4ge1xuICAgIGF3YWl0IHdhcm11cFNoYWRlcnModGhpcy5yZW5kZXJlciwgdGhpcy5zY2VuZSwgdGhpcy5jYW1lcmEpO1xuICB9XG5cbiAgc2V0R3JhcGhpY3NRdWFsaXR5KHE6IEdyYXBoaWNzUXVhbGl0eSk6IHZvaWQge1xuICAgIHRoaXMucXVhbGl0eSA9IHE7XG4gICAgaWYgKHEgPT09ICdsb3cnKSB7XG4gICAgICB0aGlzLnJlbmRlcmVyLnNldFBpeGVsUmF0aW8oMSk7XG4gICAgICB0aGlzLnJlbmRlcmVyLnNoYWRvd01hcC5lbmFibGVkID0gZmFsc2U7XG4gICAgICB0aGlzLmtleUxpZ2h0LmNhc3RTaGFkb3cgPSBmYWxzZTtcbiAgICAgIHRoaXMuYnVpbGRDcm93ZCgxMjApO1xuICAgIH0gZWxzZSBpZiAocSA9PT0gJ21lZGl1bScpIHtcbiAgICAgIHRoaXMucmVuZGVyZXIuc2V0UGl4ZWxSYXRpbyhNYXRoLm1pbih3aW5kb3cuZGV2aWNlUGl4ZWxSYXRpbyB8fCAxLCAxLjUpKTtcbiAgICAgIHRoaXMucmVuZGVyZXIuc2hhZG93TWFwLmVuYWJsZWQgPSB0cnVlO1xuICAgICAgdGhpcy5rZXlMaWdodC5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgIHRoaXMua2V5TGlnaHQuc2hhZG93Lm1hcFNpemUuc2V0KDEwMjQsIDEwMjQpO1xuICAgICAgdGhpcy5idWlsZENyb3dkKDI4MCk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMucmVuZGVyZXIuc2V0UGl4ZWxSYXRpbyhNYXRoLm1pbih3aW5kb3cuZGV2aWNlUGl4ZWxSYXRpbyB8fCAxLCAyKSk7XG4gICAgICB0aGlzLnJlbmRlcmVyLnNoYWRvd01hcC5lbmFibGVkID0gdHJ1ZTtcbiAgICAgIHRoaXMua2V5TGlnaHQuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICB0aGlzLmtleUxpZ2h0LnNoYWRvdy5tYXBTaXplLnNldCgyMDQ4LCAyMDQ4KTtcbiAgICAgIHRoaXMuYnVpbGRDcm93ZCg0NjApO1xuICAgIH1cbiAgICB0aGlzLnJlc2l6ZSgpO1xuICB9XG5cbiAgdHJpZ2dlckdvYWxFZmZlY3QoKTogdm9pZCB7XG4gICAgdGhpcy5uZXRSaXBwbGUgPSAxLjA7XG4gICAgdGhpcy5nb2FsQ2hlZXJUaW1lciA9IDMuNTtcbiAgfVxuXG4gIHNldFRyYWluaW5nVGFyZ2V0KHZpc2libGU6IGJvb2xlYW4sIHpQb3MgPSAwLCB5UG9zID0gMS4xKTogdm9pZCB7XG4gICAgdGhpcy50cmFpbmluZ1RhcmdldE1lc2gudmlzaWJsZSA9IHZpc2libGU7XG4gICAgaWYgKHZpc2libGUpIHtcbiAgICAgIHRoaXMudHJhaW5pbmdUYXJnZXRNZXNoLnBvc2l0aW9uLnNldChIQUxGX0xFTkdUSCAtIDAuMTUsIHlQb3MsIHpQb3MpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgYW5pbWF0ZVJpZyhcbiAgICByaWc6IFBsYXllclJpZyxcbiAgICB4OiBudW1iZXIsXG4gICAgeTogbnVtYmVyLFxuICAgIHo6IG51bWJlcixcbiAgICBmYWNpbmc6IG51bWJlcixcbiAgICBhbmltUGhhc2U6IG51bWJlcixcbiAgICBzcGVlZE5vcm06IG51bWJlcixcbiAgICBraWNrVGltZXI6IG51bWJlcixcbiAgICBkaXZlRGlyOiBudW1iZXIsXG4gICAgZGl2ZVRpbWVyOiBudW1iZXJcbiAgKTogdm9pZCB7XG4gICAgcmlnLnJvb3QucG9zaXRpb24uc2V0KHgsIHksIHopO1xuICAgIHJpZy5yb290LnJvdGF0aW9uLnkgPSBmYWNpbmc7XG4gICAgcmlnLnNoYWRvdy5wb3NpdGlvbi5zZXQoeCwgMC4wMjIsIHopO1xuXG4gICAgY29uc3Qgc3RyaWRlID0gTWF0aC5taW4oMSwgc3BlZWROb3JtKTtcbiAgICBjb25zdCBzd2luZyA9IE1hdGguc2luKGFuaW1QaGFzZSkgKiAwLjcyICogc3RyaWRlO1xuXG4gICAgaWYgKHJpZy5wZWx2aXMpIHtcbiAgICAgIGNvbnN0IGJvYiA9IE1hdGguYWJzKE1hdGguY29zKGFuaW1QaGFzZSkpICogMC4wNTUgKiBzdHJpZGU7XG4gICAgICByaWcucGVsdmlzLnBvc2l0aW9uLnkgPSAwLjg2ICsgYm9iO1xuICAgICAgLy8gR29hbGtlZXBlciBkaXZlIHJvbGxcbiAgICAgIGlmIChkaXZlVGltZXIgPiAwICYmIGRpdmVEaXIgIT09IDApIHtcbiAgICAgICAgY29uc3QgZGl2ZVQgPSBNYXRoLnNpbigoZGl2ZVRpbWVyIC8gMC41NSkgKiBNYXRoLlBJKTtcbiAgICAgICAgcmlnLnBlbHZpcy5yb3RhdGlvbi56ID0gZGl2ZURpciAqIGRpdmVUICogMS4xNTtcbiAgICAgICAgcmlnLnBlbHZpcy5wb3NpdGlvbi55ID0gMC44NiAtIGRpdmVUICogMC4zNTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHJpZy5wZWx2aXMucm90YXRpb24ueiAqPSAwLjgyO1xuICAgICAgfVxuICAgIH1cblxuICAgIGlmIChyaWcudG9yc28pIHtcbiAgICAgIHJpZy50b3Jzby5yb3RhdGlvbi54ID0gc3RyaWRlICogMC4xODtcbiAgICB9XG5cbiAgICBpZiAocmlnLmxlZ0wgJiYgcmlnLmxlZ1IpIHtcbiAgICAgIGlmIChraWNrVGltZXIgPiAwKSB7XG4gICAgICAgIGNvbnN0IGsgPSBNYXRoLnNpbigoa2lja1RpbWVyIC8gMC4yOCkgKiBNYXRoLlBJKTtcbiAgICAgICAgcmlnLmxlZ1Iucm90YXRpb24ueCA9IC1rICogMS4yNTtcbiAgICAgICAgcmlnLmxlZ0wucm90YXRpb24ueCA9IGsgKiAwLjM1O1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgcmlnLmxlZ0wucm90YXRpb24ueCA9IHN3aW5nO1xuICAgICAgICByaWcubGVnUi5yb3RhdGlvbi54ID0gLXN3aW5nO1xuICAgICAgfVxuICAgIH1cblxuICAgIGlmIChyaWcuYXJtTCAmJiByaWcuYXJtUikge1xuICAgICAgaWYgKGRpdmVUaW1lciA+IDApIHtcbiAgICAgICAgcmlnLmFybUwucm90YXRpb24ueCA9IC0yLjQ7XG4gICAgICAgIHJpZy5hcm1SLnJvdGF0aW9uLnggPSAtMi40O1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgcmlnLmFybUwucm90YXRpb24ueCA9IC1zd2luZyAqIDAuODU7XG4gICAgICAgIHJpZy5hcm1SLnJvdGF0aW9uLnggPSBzd2luZyAqIDAuODU7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcmVuZGVyRnJhbWUoXG4gICAgZHQ6IG51bWJlcixcbiAgICB0aW1lTm93OiBudW1iZXIsXG4gICAgcGhhc2U6IE1hdGNoUGhhc2UsXG4gICAgaXNNZW51OiBib29sZWFuLFxuICAgIHBsYXllcnM6IFBsYXllckVudGl0eVtdLFxuICAgIGJhbGw6IEJhbGxFbnRpdHksXG4gICAgcmVwbGF5RnJhbWU6IFJlcGxheUZyYW1lIHwgbnVsbCxcbiAgICBsYXN0U2NvcmluZ1NpZGU6ICdob21lJyB8ICdhd2F5J1xuICApOiB2b2lkIHtcbiAgICBpZiAodGhpcy5jb250ZXh0TG9zdCkgcmV0dXJuO1xuXG4gICAgLy8gMS4gVXBkYXRlIHZpc3VhbCBwb3NlcyAobGl2ZSBvciByZXBsYXkpXG4gICAgbGV0IGJhbGxYID0gYmFsbC5wb3MueDtcbiAgICBsZXQgYmFsbFkgPSBiYWxsLnBvcy55O1xuICAgIGxldCBiYWxsWiA9IGJhbGwucG9zLno7XG4gICAgbGV0IGJhbGxWeCA9IGJhbGwudmVsLng7XG4gICAgbGV0IGJhbGxWeiA9IGJhbGwudmVsLno7XG5cbiAgICBpZiAocGhhc2UgPT09ICdyZXBsYXknICYmIHJlcGxheUZyYW1lKSB7XG4gICAgICBiYWxsWCA9IHJlcGxheUZyYW1lLmJhbGwueDtcbiAgICAgIGJhbGxZID0gcmVwbGF5RnJhbWUuYmFsbC55O1xuICAgICAgYmFsbFogPSByZXBsYXlGcmFtZS5iYWxsLno7XG4gICAgICBiYWxsVnggPSByZXBsYXlGcmFtZS5iYWxsVmVsLng7XG4gICAgICBiYWxsVnogPSByZXBsYXlGcmFtZS5iYWxsVmVsLno7XG5cbiAgICAgIHBsYXllcnMuZm9yRWFjaCgocCwgaWR4KSA9PiB7XG4gICAgICAgIGNvbnN0IHJpZyA9IHRoaXMucGxheWVyUmlncy5nZXQocC5pZCk7XG4gICAgICAgIGNvbnN0IHNuYXAgPSByZXBsYXlGcmFtZS5wbGF5ZXJzW2lkeF07XG4gICAgICAgIGlmIChyaWcgJiYgc25hcCkge1xuICAgICAgICAgIHRoaXMuYW5pbWF0ZVJpZyhcbiAgICAgICAgICAgIHJpZyxcbiAgICAgICAgICAgIHNuYXAueCxcbiAgICAgICAgICAgIHNuYXAueSxcbiAgICAgICAgICAgIHNuYXAueixcbiAgICAgICAgICAgIHNuYXAuZmFjaW5nLFxuICAgICAgICAgICAgc25hcC5hbmltUGhhc2UsXG4gICAgICAgICAgICBzbmFwLnNwZWVkTm9ybSxcbiAgICAgICAgICAgIHNuYXAua2lja1RpbWVyLFxuICAgICAgICAgICAgc25hcC5kaXZlRGlyLFxuICAgICAgICAgICAgc25hcC5kaXZlVGltZXJcbiAgICAgICAgICApO1xuICAgICAgICB9XG4gICAgICB9KTtcbiAgICB9IGVsc2Uge1xuICAgICAgZm9yIChjb25zdCBwIG9mIHBsYXllcnMpIHtcbiAgICAgICAgY29uc3QgcmlnID0gdGhpcy5wbGF5ZXJSaWdzLmdldChwLmlkKTtcbiAgICAgICAgaWYgKHJpZykge1xuICAgICAgICAgIHRoaXMuYW5pbWF0ZVJpZyhcbiAgICAgICAgICAgIHJpZyxcbiAgICAgICAgICAgIHAucG9zLngsXG4gICAgICAgICAgICBwLnBvcy55LFxuICAgICAgICAgICAgcC5wb3MueixcbiAgICAgICAgICAgIHAuZmFjaW5nLFxuICAgICAgICAgICAgcC5hbmltUGhhc2UsXG4gICAgICAgICAgICBwLnNwZWVkTm9ybSxcbiAgICAgICAgICAgIHAua2lja1RpbWVyLFxuICAgICAgICAgICAgcC5kaXZlRGlyLFxuICAgICAgICAgICAgcC5kaXZlVGltZXJcbiAgICAgICAgICApO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gQmFsbCBwb3NpdGlvbiAmIHBoeXNpY2FsIHJvbGxpbmdcbiAgICB0aGlzLmJhbGxHcm91cC5wb3NpdGlvbi5zZXQoYmFsbFgsIGJhbGxZLCBiYWxsWik7XG4gICAgdGhpcy5iYWxsU3BpblBpdm90LnJvdGF0aW9uLnogLT0gKGJhbGxWeCAqIGR0KSAvIEJBTExfUkFESVVTO1xuICAgIHRoaXMuYmFsbFNwaW5QaXZvdC5yb3RhdGlvbi54ICs9IChiYWxsVnogKiBkdCkgLyBCQUxMX1JBRElVUztcblxuICAgIGNvbnN0IHNoYWRvd1NjYWxlID0gTWF0aC5tYXgoMC40NSwgMS4wIC0gKGJhbGxZIC0gQkFMTF9SQURJVVMpICogMC4xNCk7XG4gICAgdGhpcy5iYWxsU2hhZG93LnBvc2l0aW9uLnNldChiYWxsWCwgMC4wMjUsIGJhbGxaKTtcbiAgICB0aGlzLmJhbGxTaGFkb3cuc2NhbGUuc2V0U2NhbGFyKHNoYWRvd1NjYWxlKTtcblxuICAgIC8vIENvbnRyb2xsZWQgcGxheWVyIGluZGljYXRvclxuICAgIGNvbnN0IGNvbnRyb2xsZWQgPSBwbGF5ZXJzLmZpbmQoKHApID0+IHAuaXNDb250cm9sbGVkKTtcbiAgICBjb25zdCBzaG93U2VsZWN0aW9uID0gIWlzTWVudSAmJiBwaGFzZSAhPT0gJ3JlcGxheScgJiYgISFjb250cm9sbGVkO1xuICAgIHRoaXMuc2VsZWN0aW9uUmluZy52aXNpYmxlID0gc2hvd1NlbGVjdGlvbjtcbiAgICB0aGlzLnNlbGVjdGlvbkFycm93LnZpc2libGUgPSBzaG93U2VsZWN0aW9uO1xuICAgIGlmIChzaG93U2VsZWN0aW9uICYmIGNvbnRyb2xsZWQpIHtcbiAgICAgIGNvbnN0IHB1bHNlID0gMSArIE1hdGguc2luKHRpbWVOb3cgKiA3KSAqIDAuMDg7XG4gICAgICB0aGlzLnNlbGVjdGlvblJpbmcucG9zaXRpb24uc2V0KGNvbnRyb2xsZWQucG9zLngsIDAuMDMsIGNvbnRyb2xsZWQucG9zLnopO1xuICAgICAgdGhpcy5zZWxlY3Rpb25SaW5nLnNjYWxlLnNldFNjYWxhcihwdWxzZSk7XG4gICAgICB0aGlzLnNlbGVjdGlvbkFycm93LnBvc2l0aW9uLnNldChcbiAgICAgICAgY29udHJvbGxlZC5wb3MueCxcbiAgICAgICAgMi4yICsgTWF0aC5zaW4odGltZU5vdyAqIDYpICogMC4xMixcbiAgICAgICAgY29udHJvbGxlZC5wb3MuelxuICAgICAgKTtcbiAgICAgIHRoaXMuc2VsZWN0aW9uQXJyb3cucm90YXRpb24ueSA9IHRpbWVOb3cgKiAyLjQ7XG4gICAgfVxuXG4gICAgLy8gTmV0IHJpcHBsZSBvbiBnb2FsXG4gICAgaWYgKHRoaXMubmV0UmlwcGxlID4gMCkge1xuICAgICAgdGhpcy5uZXRSaXBwbGUgPSBNYXRoLm1heCgwLCB0aGlzLm5ldFJpcHBsZSAtIGR0ICogMS4yKTtcbiAgICAgIGNvbnN0IHdhdmUgPSBNYXRoLnNpbih0aW1lTm93ICogMjgpICogMC4wOCAqIHRoaXMubmV0UmlwcGxlO1xuICAgICAgZm9yIChjb25zdCBuIG9mIHRoaXMubmV0TWVzaGVzKSB7XG4gICAgICAgIG4uc2NhbGUuc2V0KDEgKyB3YXZlLCAxLCAxKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBTdWJ0bGUgY3Jvd2QgYW5pbWF0aW9uIChjaGVlciB3YXZlIGFmdGVyIGdvYWwsIGxpZ2h0IGlkbGUgc3dheSBvdGhlcndpc2UpXG4gICAgaWYgKHRoaXMuY3Jvd2RNZXNoICYmIHRoaXMucXVhbGl0eSAhPT0gJ2xvdycpIHtcbiAgICAgIGlmICh0aGlzLmdvYWxDaGVlclRpbWVyID4gMCkgdGhpcy5nb2FsQ2hlZXJUaW1lciA9IE1hdGgubWF4KDAsIHRoaXMuZ29hbENoZWVyVGltZXIgLSBkdCk7XG4gICAgICBjb25zdCBhbXAgPSB0aGlzLmdvYWxDaGVlclRpbWVyID4gMCA/IDAuMjQgOiAwLjA0O1xuICAgICAgY29uc3QgZnJlcSA9IHRoaXMuZ29hbENoZWVyVGltZXIgPiAwID8gMTEuMCA6IDIuMjtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5jcm93ZENvdW50OyBpKyspIHtcbiAgICAgICAgY29uc3QgYiA9IHRoaXMuY3Jvd2RCYXNlVHJhbnNmb3Jtc1tpXTtcbiAgICAgICAgY29uc3QgaG9wID0gTWF0aC5hYnMoTWF0aC5zaW4odGltZU5vdyAqIGZyZXEgKyBiLnBoYXNlKSkgKiBhbXA7XG4gICAgICAgIHRoaXMuZHVtbXkucG9zaXRpb24uc2V0KGIueCwgYi55ICsgaG9wLCBiLnopO1xuICAgICAgICB0aGlzLmR1bW15LnJvdGF0aW9uLnNldCgwLCBiLnJ5LCAwKTtcbiAgICAgICAgdGhpcy5kdW1teS5zY2FsZS5zZXQoMSwgMC45NCArIChpICUgMykgKiAwLjA2LCAxKTtcbiAgICAgICAgdGhpcy5kdW1teS51cGRhdGVNYXRyaXgoKTtcbiAgICAgICAgdGhpcy5jcm93ZE1lc2guc2V0TWF0cml4QXQoaSwgdGhpcy5kdW1teS5tYXRyaXgpO1xuICAgICAgfVxuICAgICAgdGhpcy5jcm93ZE1lc2guaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgIH1cblxuICAgIC8vIENhbWVyYSBjaG9yZW9ncmFwaHlcbiAgICBjb25zdCB0YXJnZXRDYW1Qb3MgPSBuZXcgVEhSRUUuVmVjdG9yMygpO1xuICAgIGNvbnN0IHRhcmdldExvb2sgPSBuZXcgVEhSRUUuVmVjdG9yMygpO1xuXG4gICAgaWYgKGlzTWVudSkge1xuICAgICAgdGhpcy5vcmJpdEFuZ2xlICs9IGR0ICogMC4xNjtcbiAgICAgIHRhcmdldENhbVBvcy5zZXQoXG4gICAgICAgIE1hdGguc2luKHRoaXMub3JiaXRBbmdsZSkgKiAyMyxcbiAgICAgICAgMTEuNSArIE1hdGguc2luKHRoaXMub3JiaXRBbmdsZSAqIDAuNSkgKiAxLjgsXG4gICAgICAgIE1hdGguY29zKHRoaXMub3JiaXRBbmdsZSkgKiAxOFxuICAgICAgKTtcbiAgICAgIHRhcmdldExvb2suc2V0KDAsIDAuOCwgMCk7XG4gICAgICB0aGlzLmNhbVBvcy5sZXJwKHRhcmdldENhbVBvcywgTWF0aC5taW4oMSwgZHQgKiAzLjUpKTtcbiAgICAgIHRoaXMuY2FtTG9vay5sZXJwKHRhcmdldExvb2ssIE1hdGgubWluKDEsIGR0ICogMy41KSk7XG4gICAgfSBlbHNlIGlmIChwaGFzZSA9PT0gJ3JlcGxheScpIHtcbiAgICAgIC8vIEJyb2FkY2FzdCByZXBsYXkgYW5nbGUgc3dlZXBpbmcgYmVoaW5kL2Jlc2lkZSB0aGUgc2NvcmVkIGdvYWxcbiAgICAgIGNvbnN0IGdvYWxYID0gbGFzdFNjb3JpbmdTaWRlID09PSAnaG9tZScgPyBIQUxGX0xFTkdUSCA6IC1IQUxGX0xFTkdUSDtcbiAgICAgIGNvbnN0IHNpZGVTaWduID0gbGFzdFNjb3JpbmdTaWRlID09PSAnaG9tZScgPyAxIDogLTE7XG4gICAgICB0YXJnZXRDYW1Qb3Muc2V0KFxuICAgICAgICBnb2FsWCAtIHNpZGVTaWduICogNy41ICsgTWF0aC5zaW4odGltZU5vdyAqIDAuOCkgKiAyLjUsXG4gICAgICAgIDQuNixcbiAgICAgICAgOS41XG4gICAgICApO1xuICAgICAgdGFyZ2V0TG9vay5zZXQoYmFsbFgsIE1hdGgubWF4KDAuOCwgYmFsbFkpLCBiYWxsWik7XG4gICAgICB0aGlzLmNhbVBvcy5sZXJwKHRhcmdldENhbVBvcywgTWF0aC5taW4oMSwgZHQgKiA0LjUpKTtcbiAgICAgIHRoaXMuY2FtTG9vay5sZXJwKHRhcmdldExvb2ssIE1hdGgubWluKDEsIGR0ICogNy4wKSk7XG4gICAgfSBlbHNlIGlmIChwaGFzZSA9PT0gJ2dvYWxfY2VsZWJyYXRpb24nKSB7XG4gICAgICBjb25zdCBnb2FsWCA9IGxhc3RTY29yaW5nU2lkZSA9PT0gJ2hvbWUnID8gSEFMRl9MRU5HVEggOiAtSEFMRl9MRU5HVEg7XG4gICAgICB0YXJnZXRDYW1Qb3Muc2V0KGdvYWxYICogMC42NSwgNi4yLCAxMS41KTtcbiAgICAgIHRhcmdldExvb2suc2V0KGJhbGxYLCAxLjEsIGJhbGxaKTtcbiAgICAgIHRoaXMuY2FtUG9zLmxlcnAodGFyZ2V0Q2FtUG9zLCBNYXRoLm1pbigxLCBkdCAqIDMuNSkpO1xuICAgICAgdGhpcy5jYW1Mb29rLmxlcnAodGFyZ2V0TG9vaywgTWF0aC5taW4oMSwgZHQgKiA1LjApKTtcbiAgICB9IGVsc2Uge1xuICAgICAgLy8gU21vb3RoIGJyb2FkY2FzdCBnYW1lcGxheSBmb2xsb3cgY2FtZXJhXG4gICAgICBjb25zdCBmb2N1c1ggPSBjb250cm9sbGVkID8gYmFsbFggKiAwLjYyICsgY29udHJvbGxlZC5wb3MueCAqIDAuMzggOiBiYWxsWDtcbiAgICAgIGNvbnN0IGZvY3VzWiA9IGNvbnRyb2xsZWQgPyBiYWxsWiAqIDAuNTUgKyBjb250cm9sbGVkLnBvcy56ICogMC40NSA6IGJhbGxaO1xuICAgICAgY29uc3QgY2xhbXBlZFggPSBNYXRoLm1heCgtMTMuNSwgTWF0aC5taW4oMTMuNSwgZm9jdXNYKSk7XG4gICAgICB0YXJnZXRDYW1Qb3Muc2V0KGNsYW1wZWRYICogMC44MiwgMTMuOCwgMTYuOCArIGZvY3VzWiAqIDAuMjgpO1xuICAgICAgdGFyZ2V0TG9vay5zZXQoY2xhbXBlZFggKiAwLjkyLCAwLjU1LCBmb2N1c1ogKiAwLjQ1KTtcbiAgICAgIHRoaXMuY2FtUG9zLmxlcnAodGFyZ2V0Q2FtUG9zLCBNYXRoLm1pbigxLCBkdCAqIDUuNSkpO1xuICAgICAgdGhpcy5jYW1Mb29rLmxlcnAodGFyZ2V0TG9vaywgTWF0aC5taW4oMSwgZHQgKiA3LjUpKTtcbiAgICB9XG5cbiAgICB0aGlzLmNhbWVyYS5wb3NpdGlvbi5jb3B5KHRoaXMuY2FtUG9zKTtcbiAgICB0aGlzLmNhbWVyYS5sb29rQXQodGhpcy5jYW1Mb29rKTtcblxuICAgIHRoaXMucmVuZGVyZXIucmVuZGVyKHRoaXMuc2NlbmUsIHRoaXMuY2FtZXJhKTtcbiAgfVxuXG4gIHJlc2l6ZSgpOiB2b2lkIHtcbiAgICBjb25zdCBwYXJlbnQgPSB0aGlzLmNhbnZhcy5wYXJlbnRFbGVtZW50O1xuICAgIGNvbnN0IHcgPSBwYXJlbnQgPyBwYXJlbnQuY2xpZW50V2lkdGggOiB3aW5kb3cuaW5uZXJXaWR0aDtcbiAgICBjb25zdCBoID0gcGFyZW50ID8gcGFyZW50LmNsaWVudEhlaWdodCA6IHdpbmRvdy5pbm5lckhlaWdodDtcbiAgICBpZiAodyA8PSAwIHx8IGggPD0gMCkgcmV0dXJuO1xuICAgIHRoaXMuY2FtZXJhLmFzcGVjdCA9IHcgLyBoO1xuICAgIC8vIFNsaWdodGx5IHdpZGVuIEZPViBvbiBuYXJyb3cgdmlld3BvcnRzIHNvIGZ1bGwgY291cnQgd2lkdGggc3RheXMgdmlzaWJsZVxuICAgIHRoaXMuY2FtZXJhLmZvdiA9IHcgLyBoIDwgMS4zNSA/IDU0IDogNDY7XG4gICAgdGhpcy5jYW1lcmEudXBkYXRlUHJvamVjdGlvbk1hdHJpeCgpO1xuICAgIHRoaXMucmVuZGVyZXIuc2V0U2l6ZSh3LCBoLCBmYWxzZSk7XG4gIH1cblxuICBkaXNwb3NlKCk6IHZvaWQge1xuICAgIHdpbmRvdy5yZW1vdmVFdmVudExpc3RlbmVyKCdyZXNpemUnLCB0aGlzLmJvdW5kUmVzaXplKTtcbiAgICB0aGlzLnJlbmRlcmVyLmRpc3Bvc2UoKTtcbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcblxuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIHdhcm11cFNoYWRlcnMoXG4gIHJlbmRlcmVyOiBUSFJFRS5XZWJHTFJlbmRlcmVyLFxuICBzY2VuZTogVEhSRUUuU2NlbmUsXG4gIGNhbWVyYTogVEhSRUUuQ2FtZXJhXG4pOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc2F2ZWQ6IEFycmF5PHsgb2JqOiBUSFJFRS5PYmplY3QzRDsgdmlzaWJsZTogYm9vbGVhbjsgZnJ1c3R1bUN1bGxlZDogYm9vbGVhbiB9PiA9IFtdO1xuICBzY2VuZS50cmF2ZXJzZSgob2JqKSA9PiB7XG4gICAgaWYgKG9iaiBpbnN0YW5jZW9mIFRIUkVFLkxpZ2h0IHx8IG9iaiBpbnN0YW5jZW9mIFRIUkVFLkNhbWVyYSkgcmV0dXJuO1xuICAgIGlmICghb2JqLnZpc2libGUgfHwgb2JqLmZydXN0dW1DdWxsZWQpIHtcbiAgICAgIHNhdmVkLnB1c2goeyBvYmosIHZpc2libGU6IG9iai52aXNpYmxlLCBmcnVzdHVtQ3VsbGVkOiBvYmouZnJ1c3R1bUN1bGxlZCB9KTtcbiAgICAgIG9iai52aXNpYmxlID0gdHJ1ZTtcbiAgICAgIG9iai5mcnVzdHVtQ3VsbGVkID0gZmFsc2U7XG4gICAgfVxuICB9KTtcblxuICB0cnkge1xuICAgIGlmICh0eXBlb2YgcmVuZGVyZXIuY29tcGlsZUFzeW5jID09PSAnZnVuY3Rpb24nKSB7XG4gICAgICBhd2FpdCByZW5kZXJlci5jb21waWxlQXN5bmMoc2NlbmUsIGNhbWVyYSk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHJlbmRlcmVyLmNvbXBpbGUoc2NlbmUsIGNhbWVyYSk7XG4gICAgfVxuICAgIHJlbmRlcmVyLnJlbmRlcihzY2VuZSwgY2FtZXJhKTtcbiAgICBhd2FpdCBuZXcgUHJvbWlzZTx2b2lkPigocmVzb2x2ZSkgPT4gcmVxdWVzdEFuaW1hdGlvbkZyYW1lKCgpID0+IHJlc29sdmUoKSkpO1xuICB9IGZpbmFsbHkge1xuICAgIGZvciAoY29uc3QgcyBvZiBzYXZlZCkge1xuICAgICAgcy5vYmoudmlzaWJsZSA9IHMudmlzaWJsZTtcbiAgICAgIHMub2JqLmZydXN0dW1DdWxsZWQgPSBzLmZydXN0dW1DdWxsZWQ7XG4gICAgfVxuICB9XG59XG4iLCAiaW1wb3J0IHR5cGUgeyBMYW5ndWFnZSB9IGZyb20gJy4uL3R5cGVzJztcblxuZXhwb3J0IGludGVyZmFjZSBUcmFuc2xhdGlvbkRpY3Qge1xuICB0aXRsZTogc3RyaW5nO1xuICBzdWJ0aXRsZTogc3RyaW5nO1xuICBwbGF0Zm9ybUJhZGdlOiBzdHJpbmc7XG4gIHF1aWNrTWF0Y2g6IHN0cmluZztcbiAgdG91cm5hbWVudDogc3RyaW5nO1xuICB0cmFpbmluZzogc3RyaW5nO1xuICBzZXR0aW5nczogc3RyaW5nO1xuICBwbGF5Tm93OiBzdHJpbmc7XG4gIGJhY2s6IHN0cmluZztcbiAgc3RhcnRNYXRjaDogc3RyaW5nO1xuICByZXN1bWU6IHN0cmluZztcbiAgcmVzdGFydDogc3RyaW5nO1xuICBtYWluTWVudTogc3RyaW5nO1xuICB0ZWFtU2VsZWN0VGl0bGU6IHN0cmluZztcbiAgaG9tZVRlYW06IHN0cmluZztcbiAgYXdheVRlYW06IHN0cmluZztcbiAgY3VzdG9tQ29sb3JzOiBzdHJpbmc7XG4gIHByaW1hcnlDb2xvcjogc3RyaW5nO1xuICBzZWNvbmRhcnlDb2xvcjogc3RyaW5nO1xuICByZXNldENvbG9yczogc3RyaW5nO1xuICBtYXRjaER1cmF0aW9uOiBzdHJpbmc7XG4gIGRpZmZpY3VsdHk6IHN0cmluZztcbiAgZWFzeTogc3RyaW5nO1xuICBub3JtYWw6IHN0cmluZztcbiAgaGFyZDogc3RyaW5nO1xuICBtaW51dGVzOiBzdHJpbmc7XG4gIHBhdXNlZDogc3RyaW5nO1xuICBtYXRjaFJlc3VsdHM6IHN0cmluZztcbiAgdmljdG9yeTogc3RyaW5nO1xuICBkZWZlYXQ6IHN0cmluZztcbiAgZHJhdzogc3RyaW5nO1xuICByZW1hdGNoOiBzdHJpbmc7XG4gIG5leHRNYXRjaDogc3RyaW5nO1xuICBzaG90czogc3RyaW5nO1xuICBwYXNzZXM6IHN0cmluZztcbiAgdGFja2xlczogc3RyaW5nO1xuICBwb3NzZXNzaW9uOiBzdHJpbmc7XG4gIHNldHRpbmdzVGl0bGU6IHN0cmluZztcbiAgZ3JhcGhpY3NRdWFsaXR5OiBzdHJpbmc7XG4gIGxvdzogc3RyaW5nO1xuICBtZWRpdW06IHN0cmluZztcbiAgaGlnaDogc3RyaW5nO1xuICBtdXNpY1ZvbHVtZTogc3RyaW5nO1xuICBzZnhWb2x1bWU6IHN0cmluZztcbiAgbGFuZ3VhZ2VMYWJlbDogc3RyaW5nO1xuICBjb250cm9sc1RpdGxlOiBzdHJpbmc7XG4gIGN0cmxNb3ZlOiBzdHJpbmc7XG4gIGN0cmxTaG9vdDogc3RyaW5nO1xuICBjdHJsUGFzczogc3RyaW5nO1xuICBjdHJsU3ByaW50OiBzdHJpbmc7XG4gIGN0cmxTd2l0Y2g6IHN0cmluZztcbiAgY3RybFBhdXNlOiBzdHJpbmc7XG4gIGdvYWxCYW5uZXI6IHN0cmluZztcbiAgcmVwbGF5QmFkZ2U6IHN0cmluZztcbiAgc2tpcFJlcGxheTogc3RyaW5nO1xuICBraWNrb2ZmOiBzdHJpbmc7XG4gIGZ1bGxUaW1lOiBzdHJpbmc7XG4gIHRvdXJuYW1lbnRUaXRsZTogc3RyaW5nO1xuICBzZW1pZmluYWxzOiBzdHJpbmc7XG4gIGZpbmFsUm91bmQ6IHN0cmluZztcbiAgY2hhbXBpb246IHN0cmluZztcbiAgZWxpbWluYXRlZDogc3RyaW5nO1xuICBuZXdUb3VybmFtZW50OiBzdHJpbmc7XG4gIHRyYWluaW5nTW9kZTogc3RyaW5nO1xuICB0cmFpbmluZ0hpbnQ6IHN0cmluZztcbiAgdGFyZ2V0c0hpdDogc3RyaW5nO1xuICBidG5TaG9vdDogc3RyaW5nO1xuICBidG5QYXNzOiBzdHJpbmc7XG4gIGJ0blNwcmludDogc3RyaW5nO1xuICBidG5Td2l0Y2g6IHN0cmluZztcbiAgc3RhbWluYTogc3RyaW5nO1xuICBsb2FkaW5nQXJlbmE6IHN0cmluZztcbiAgaGludERlc2t0b3A6IHN0cmluZztcbiAgaGludE1vYmlsZTogc3RyaW5nO1xufVxuXG5leHBvcnQgY29uc3QgVFJBTlNMQVRJT05TOiBSZWNvcmQ8TGFuZ3VhZ2UsIFRyYW5zbGF0aW9uRGljdD4gPSB7XG4gIGVuOiB7XG4gICAgdGl0bGU6ICdORVhVUyBGVVRTQUwnLFxuICAgIHN1YnRpdGxlOiAnNXY1IElORE9PUiBBUkVOQSBFRElUSU9OJyxcbiAgICBwbGF0Zm9ybUJhZGdlOiAnTkVYVVMgRURJVElPTicsXG4gICAgcXVpY2tNYXRjaDogJ1BMQVkgUVVJQ0sgTUFUQ0gnLFxuICAgIHRvdXJuYW1lbnQ6ICdUT1VSTkFNRU5UJyxcbiAgICB0cmFpbmluZzogJ1RSQUlOSU5HJyxcbiAgICBzZXR0aW5nczogJ1NFVFRJTkdTJyxcbiAgICBwbGF5Tm93OiAnUExBWSBOT1cnLFxuICAgIGJhY2s6ICdCQUNLJyxcbiAgICBzdGFydE1hdGNoOiAnS0lDSyBPRkYnLFxuICAgIHJlc3VtZTogJ1JFU1VNRScsXG4gICAgcmVzdGFydDogJ1JFU1RBUlQgTUFUQ0gnLFxuICAgIG1haW5NZW51OiAnTUFJTiBNRU5VJyxcbiAgICB0ZWFtU2VsZWN0VGl0bGU6ICdNQVRDSCBTRVRVUCcsXG4gICAgaG9tZVRlYW06ICdZT1VSIENMVUInLFxuICAgIGF3YXlUZWFtOiAnT1BQT05FTlQnLFxuICAgIGN1c3RvbUNvbG9yczogJ0tJVCBDT0xPUlMnLFxuICAgIHByaW1hcnlDb2xvcjogJ1BSSU1BUlknLFxuICAgIHNlY29uZGFyeUNvbG9yOiAnQUNDRU5UJyxcbiAgICByZXNldENvbG9yczogJ1JFU0VUJyxcbiAgICBtYXRjaER1cmF0aW9uOiAnTUFUQ0ggTEVOR1RIJyxcbiAgICBkaWZmaWN1bHR5OiAnQUkgTEVWRUwnLFxuICAgIGVhc3k6ICdST09LSUUnLFxuICAgIG5vcm1hbDogJ1BSTycsXG4gICAgaGFyZDogJ0VMSVRFJyxcbiAgICBtaW51dGVzOiAnTUlOJyxcbiAgICBwYXVzZWQ6ICdNQVRDSCBQQVVTRUQnLFxuICAgIG1hdGNoUmVzdWx0czogJ0ZVTEwgVElNRScsXG4gICAgdmljdG9yeTogJ1ZJQ1RPUlknLFxuICAgIGRlZmVhdDogJ0RFRkVBVCcsXG4gICAgZHJhdzogJ0RSQVcnLFxuICAgIHJlbWF0Y2g6ICdSRU1BVENIJyxcbiAgICBuZXh0TWF0Y2g6ICdORVhUIFJPVU5EJyxcbiAgICBzaG90czogJ1NIT1RTJyxcbiAgICBwYXNzZXM6ICdQQVNTRVMnLFxuICAgIHRhY2tsZXM6ICdUQUNLTEVTJyxcbiAgICBwb3NzZXNzaW9uOiAnUE9TU0VTU0lPTicsXG4gICAgc2V0dGluZ3NUaXRsZTogJ1NFVFRJTkdTJyxcbiAgICBncmFwaGljc1F1YWxpdHk6ICdHUkFQSElDUycsXG4gICAgbG93OiAnTE9XJyxcbiAgICBtZWRpdW06ICdNRURJVU0nLFxuICAgIGhpZ2g6ICdISUdIJyxcbiAgICBtdXNpY1ZvbHVtZTogJ01VU0lDJyxcbiAgICBzZnhWb2x1bWU6ICdTT1VORCBGWCcsXG4gICAgbGFuZ3VhZ2VMYWJlbDogJ0xBTkdVQUdFJyxcbiAgICBjb250cm9sc1RpdGxlOiAnQ09OVFJPTFMnLFxuICAgIGN0cmxNb3ZlOiAnV0FTRCAvIEFycm93cyBcdTIwMTQgTW92ZScsXG4gICAgY3RybFNob290OiAnU1BBQ0UgXHUyMDE0IFNob290IChob2xkIHRvIHBvd2VyKScsXG4gICAgY3RybFBhc3M6ICdYIFx1MjAxNCBQYXNzIC8gVGFja2xlJyxcbiAgICBjdHJsU3ByaW50OiAnU0hJRlQgXHUyMDE0IFNwcmludCcsXG4gICAgY3RybFN3aXRjaDogJ0MgXHUyMDE0IFN3aXRjaCBQbGF5ZXInLFxuICAgIGN0cmxQYXVzZTogJ0VTQyAvIFAgXHUyMDE0IFBhdXNlJyxcbiAgICBnb2FsQmFubmVyOiAnR09BTCEnLFxuICAgIHJlcGxheUJhZGdlOiAnTkVYVVMgUkVQTEFZJyxcbiAgICBza2lwUmVwbGF5OiAnUFJFU1MgU1BBQ0UgT1IgVEFQIFRPIFNLSVAnLFxuICAgIGtpY2tvZmY6ICdLSUNLIE9GRicsXG4gICAgZnVsbFRpbWU6ICdGVUxMIFRJTUUnLFxuICAgIHRvdXJuYW1lbnRUaXRsZTogJ05FWFVTIENVUCcsXG4gICAgc2VtaWZpbmFsczogJ1NFTUlGSU5BTFMnLFxuICAgIGZpbmFsUm91bmQ6ICdHUkFORCBGSU5BTCcsXG4gICAgY2hhbXBpb246ICdORVhVUyBDVVAgQ0hBTVBJT04hJyxcbiAgICBlbGltaW5hdGVkOiAnS05PQ0tFRCBPVVQnLFxuICAgIG5ld1RvdXJuYW1lbnQ6ICdORVcgVE9VUk5BTUVOVCcsXG4gICAgdHJhaW5pbmdNb2RlOiAnVFJBSU5JTkcgQVJFTkEnLFxuICAgIHRyYWluaW5nSGludDogJ1BSQUNUSUNFIERSSUJCTElORywgUEFTU0lORyAmIFNIT09USU5HIE9OIFRBUkdFVCcsXG4gICAgdGFyZ2V0c0hpdDogJ0dPQUxTIFNDT1JFRCcsXG4gICAgYnRuU2hvb3Q6ICdTSE9PVCcsXG4gICAgYnRuUGFzczogJ1BBU1MnLFxuICAgIGJ0blNwcmludDogJ1NQUklOVCcsXG4gICAgYnRuU3dpdGNoOiAnU1dJVENIJyxcbiAgICBzdGFtaW5hOiAnU1RBTUlOQScsXG4gICAgbG9hZGluZ0FyZW5hOiAnUFJFUEFSSU5HIEFSRU5BLi4uJyxcbiAgICBoaW50RGVza3RvcDogJ1dBU0QgTW92ZSBcdTAwQjcgU1BBQ0UgU2hvb3QgXHUwMEI3IFggUGFzcy9UYWNrbGUgXHUwMEI3IFNISUZUIFNwcmludCBcdTAwQjcgQyBTd2l0Y2gnLFxuICAgIGhpbnRNb2JpbGU6ICdMZWZ0IFN0aWNrIE1vdmUgXHUwMEI3IFJpZ2h0IEJ1dHRvbnMgU2hvb3QgLyBQYXNzIC8gU3ByaW50IC8gU3dpdGNoJyxcbiAgfSxcbiAgZmE6IHtcbiAgICB0aXRsZTogJ1x1MDY0Nlx1MDZBOVx1MDYzM1x1MDY0OFx1MDYzMyBcdTA2NDFcdTA2NDhcdTA2MkFcdTA2MzNcdTA2MjdcdTA2NDQnLFxuICAgIHN1YnRpdGxlOiAnXHUwNjQ2XHUwNjMzXHUwNjJFXHUwNjQ3IFx1MDYzM1x1MDYyN1x1MDY0NFx1MDY0Nlx1MDZDQyBcdTA2RjUgXHUwNjI4XHUwNjQ3IFx1MDZGNScsXG4gICAgcGxhdGZvcm1CYWRnZTogJ1x1MDYyN1x1MDYyRVx1MDYyQVx1MDYzNVx1MDYyN1x1MDYzNVx1MDZDQyBcdTA2NDZcdTA2QTlcdTA2MzNcdTA2NDhcdTA2MzMgXHUwNjdFXHUwNjQ0XHUwNkNDJyxcbiAgICBxdWlja01hdGNoOiAnXHUwNjQ1XHUwNjMzXHUwNjI3XHUwNjI4XHUwNjQyXHUwNjQ3IFx1MDYzM1x1MDYzMVx1MDZDQ1x1MDYzOScsXG4gICAgdG91cm5hbWVudDogJ1x1MDYyQVx1MDY0OFx1MDYzMVx1MDY0Nlx1MDY0NVx1MDY0Nlx1MDYyQScsXG4gICAgdHJhaW5pbmc6ICdcdTA2MkFcdTA2NDVcdTA2MzFcdTA2Q0NcdTA2NDYgXHUwNjIyXHUwNjMyXHUwNjI3XHUwNjJGJyxcbiAgICBzZXR0aW5nczogJ1x1MDYyQVx1MDY0Nlx1MDYzOFx1MDZDQ1x1MDY0NVx1MDYyN1x1MDYyQScsXG4gICAgcGxheU5vdzogJ1x1MDYzNFx1MDYzMVx1MDY0OFx1MDYzOSBcdTA2MjhcdTA2MjdcdTA2MzJcdTA2Q0MnLFxuICAgIGJhY2s6ICdcdTA2MjhcdTA2MjdcdTA2MzJcdTA2QUZcdTA2MzRcdTA2MkEnLFxuICAgIHN0YXJ0TWF0Y2g6ICdcdTA2MzRcdTA2MzFcdTA2NDhcdTA2MzkgXHUwNjQ1XHUwNjMzXHUwNjI3XHUwNjI4XHUwNjQyXHUwNjQ3JyxcbiAgICByZXN1bWU6ICdcdTA2MjdcdTA2MkZcdTA2MjdcdTA2NDVcdTA2NDcgXHUwNjI4XHUwNjI3XHUwNjMyXHUwNkNDJyxcbiAgICByZXN0YXJ0OiAnXHUwNjM0XHUwNjMxXHUwNjQ4XHUwNjM5IFx1MDY0NVx1MDYyQ1x1MDYyRlx1MDYyRicsXG4gICAgbWFpbk1lbnU6ICdcdTA2NDVcdTA2NDZcdTA2NDhcdTA2Q0MgXHUwNjI3XHUwNjM1XHUwNjQ0XHUwNkNDJyxcbiAgICB0ZWFtU2VsZWN0VGl0bGU6ICdcdTA2MkFcdTA2NDZcdTA2MzhcdTA2Q0NcdTA2NDVcdTA2MjdcdTA2MkEgXHUwNjQ1XHUwNjMzXHUwNjI3XHUwNjI4XHUwNjQyXHUwNjQ3JyxcbiAgICBob21lVGVhbTogJ1x1MDYyQVx1MDZDQ1x1MDY0NSBcdTA2MzRcdTA2NDVcdTA2MjcnLFxuICAgIGF3YXlUZWFtOiAnXHUwNjJBXHUwNkNDXHUwNjQ1IFx1MDYyRFx1MDYzMVx1MDZDQ1x1MDY0MScsXG4gICAgY3VzdG9tQ29sb3JzOiAnXHUwNjMxXHUwNjQ2XHUwNkFGIFx1MDY0NFx1MDYyOFx1MDYyN1x1MDYzMycsXG4gICAgcHJpbWFyeUNvbG9yOiAnXHUwNjMxXHUwNjQ2XHUwNkFGIFx1MDYyN1x1MDYzNVx1MDY0NFx1MDZDQycsXG4gICAgc2Vjb25kYXJ5Q29sb3I6ICdcdTA2MzFcdTA2NDZcdTA2QUYgXHUwNjJGXHUwNjQ4XHUwNjQ1JyxcbiAgICByZXNldENvbG9yczogJ1x1MDYyOFx1MDYyN1x1MDYzMlx1MDY0Nlx1MDYzNFx1MDYyN1x1MDY0Nlx1MDZDQycsXG4gICAgbWF0Y2hEdXJhdGlvbjogJ1x1MDYzMlx1MDY0NVx1MDYyN1x1MDY0NiBcdTA2NDVcdTA2MzNcdTA2MjdcdTA2MjhcdTA2NDJcdTA2NDcnLFxuICAgIGRpZmZpY3VsdHk6ICdcdTA2MzNcdTA2MzdcdTA2MkQgXHUwNjQ3XHUwNjQ4XHUwNjM0IFx1MDY0NVx1MDYzNVx1MDY0Nlx1MDY0OFx1MDYzOVx1MDZDQycsXG4gICAgZWFzeTogJ1x1MDY0NVx1MDYyOFx1MDYyQVx1MDYyRlx1MDZDQycsXG4gICAgbm9ybWFsOiAnXHUwNjJEXHUwNjMxXHUwNjQxXHUwNjQ3XHUyMDBDXHUwNjI3XHUwNkNDJyxcbiAgICBoYXJkOiAnXHUwNjQ2XHUwNjJFXHUwNjI4XHUwNjQ3JyxcbiAgICBtaW51dGVzOiAnXHUwNjJGXHUwNjQyXHUwNkNDXHUwNjQyXHUwNjQ3JyxcbiAgICBwYXVzZWQ6ICdcdTA2MkFcdTA2NDhcdTA2NDJcdTA2NDEgXHUwNjI4XHUwNjI3XHUwNjMyXHUwNkNDJyxcbiAgICBtYXRjaFJlc3VsdHM6ICdcdTA2N0VcdTA2MjdcdTA2Q0NcdTA2MjdcdTA2NDYgXHUwNjQ1XHUwNjMzXHUwNjI3XHUwNjI4XHUwNjQyXHUwNjQ3JyxcbiAgICB2aWN0b3J5OiAnXHUwNjdFXHUwNkNDXHUwNjMxXHUwNjQ4XHUwNjMyXHUwNkNDJyxcbiAgICBkZWZlYXQ6ICdcdTA2MzRcdTA2QTlcdTA2MzNcdTA2MkEnLFxuICAgIGRyYXc6ICdcdTA2MkFcdTA2MzNcdTA2MjdcdTA2NDhcdTA2Q0MnLFxuICAgIHJlbWF0Y2g6ICdcdTA2NDVcdTA2MzNcdTA2MjdcdTA2MjhcdTA2NDJcdTA2NDcgXHUwNjQ1XHUwNjJDXHUwNjJGXHUwNjJGJyxcbiAgICBuZXh0TWF0Y2g6ICdcdTA2NDVcdTA2MzFcdTA2MkRcdTA2NDRcdTA2NDcgXHUwNjI4XHUwNjM5XHUwNjJGJyxcbiAgICBzaG90czogJ1x1MDYzNFx1MDY0OFx1MDYyQVx1MjAwQ1x1MDY0N1x1MDYyNycsXG4gICAgcGFzc2VzOiAnXHUwNjdFXHUwNjI3XHUwNjMzXHUyMDBDXHUwNjQ3XHUwNjI3JyxcbiAgICB0YWNrbGVzOiAnXHUwNjJBXHUwNkE5XHUwNjQ0XHUyMDBDXHUwNjQ3XHUwNjI3JyxcbiAgICBwb3NzZXNzaW9uOiAnXHUwNjQ1XHUwNjI3XHUwNjQ0XHUwNkE5XHUwNkNDXHUwNjJBIFx1MDYyQVx1MDY0OFx1MDY3RScsXG4gICAgc2V0dGluZ3NUaXRsZTogJ1x1MDYyQVx1MDY0Nlx1MDYzOFx1MDZDQ1x1MDY0NVx1MDYyN1x1MDYyQScsXG4gICAgZ3JhcGhpY3NRdWFsaXR5OiAnXHUwNkE5XHUwNkNDXHUwNjQxXHUwNkNDXHUwNjJBIFx1MDZBRlx1MDYzMVx1MDYyN1x1MDY0MVx1MDZDQ1x1MDZBOScsXG4gICAgbG93OiAnXHUwNjdFXHUwNjI3XHUwNkNDXHUwNkNDXHUwNjQ2JyxcbiAgICBtZWRpdW06ICdcdTA2NDVcdTA2MkFcdTA2NDhcdTA2MzNcdTA2MzcnLFxuICAgIGhpZ2g6ICdcdTA2MjhcdTA2MjdcdTA2NDRcdTA2MjcnLFxuICAgIG11c2ljVm9sdW1lOiAnXHUwNjQ1XHUwNjQ4XHUwNjMzXHUwNkNDXHUwNjQyXHUwNkNDJyxcbiAgICBzZnhWb2x1bWU6ICdcdTA2MkNcdTA2NDRcdTA2NDhcdTA2NDdcdTIwMENcdTA2NDdcdTA2MjdcdTA2Q0MgXHUwNjM1XHUwNjQ4XHUwNjJBXHUwNkNDJyxcbiAgICBsYW5ndWFnZUxhYmVsOiAnXHUwNjMyXHUwNjI4XHUwNjI3XHUwNjQ2IFx1MDYyOFx1MDYyN1x1MDYzMlx1MDZDQycsXG4gICAgY29udHJvbHNUaXRsZTogJ1x1MDZBOVx1MDY0Nlx1MDYyQVx1MDYzMVx1MDY0NFx1MjAwQ1x1MDY0N1x1MDYyNycsXG4gICAgY3RybE1vdmU6ICdXQVNEIC8gXHUwNjJDXHUwNjQ3XHUwNjJBXHUyMDBDXHUwNjQ3XHUwNjI3IFx1MjAxNCBcdTA2MkRcdTA2MzFcdTA2QTlcdTA2MkEgXHUwNjI4XHUwNjI3XHUwNjMyXHUwNkNDXHUwNkE5XHUwNjQ2JyxcbiAgICBjdHJsU2hvb3Q6ICdTUEFDRSBcdTIwMTQgXHUwNjM0XHUwNjQ4XHUwNjJBIChcdTA2NDZcdTA2QUZcdTA2NDcgXHUwNjJGXHUwNjI3XHUwNjMxXHUwNkNDXHUwNjJGIFx1MDYyOFx1MDYzMVx1MDYyN1x1MDZDQyBcdTA2NDJcdTA2MkZcdTA2MzFcdTA2MkEpJyxcbiAgICBjdHJsUGFzczogJ1ggXHUyMDE0IFx1MDY3RVx1MDYyN1x1MDYzMyAvIFx1MDYyQVx1MDY0OFx1MDY3RVx1MjAwQ1x1MDZBRlx1MDZDQ1x1MDYzMVx1MDZDQycsXG4gICAgY3RybFNwcmludDogJ1NISUZUIFx1MjAxNCBcdTA2MkZcdTA2NDhcdTA2Q0NcdTA2MkZcdTA2NDYgXHUwNjMzXHUwNjMxXHUwNkNDXHUwNjM5JyxcbiAgICBjdHJsU3dpdGNoOiAnQyBcdTIwMTQgXHUwNjJBXHUwNjM5XHUwNjQ4XHUwNkNDXHUwNjM2IFx1MDYyOFx1MDYyN1x1MDYzMlx1MDZDQ1x1MDZBOVx1MDY0NicsXG4gICAgY3RybFBhdXNlOiAnRVNDIC8gUCBcdTIwMTQgXHUwNjJBXHUwNjQ4XHUwNjQyXHUwNjQxJyxcbiAgICBnb2FsQmFubmVyOiAnXHUwNkFGXHUwNjQ0IScsXG4gICAgcmVwbGF5QmFkZ2U6ICdcdTA2MjhcdTA2MjdcdTA2MzJcdTA2N0VcdTA2MkVcdTA2MzQgXHUwNjQ2XHUwNkE5XHUwNjMzXHUwNjQ4XHUwNjMzJyxcbiAgICBza2lwUmVwbGF5OiAnXHUwNjI4XHUwNjMxXHUwNjI3XHUwNkNDIFx1MDYzMVx1MDYyRiBcdTA2QTlcdTA2MzFcdTA2MkZcdTA2NDYgU1BBQ0UgXHUwNjI4XHUwNjMyXHUwNjQ2XHUwNkNDXHUwNjJGIFx1MDZDQ1x1MDYyNyBcdTA2NDRcdTA2NDVcdTA2MzMgXHUwNkE5XHUwNjQ2XHUwNkNDXHUwNjJGJyxcbiAgICBraWNrb2ZmOiAnXHUwNjM0XHUwNjMxXHUwNjQ4XHUwNjM5IFx1MDY0Nlx1MDZDQ1x1MDY0NVx1MDY0NycsXG4gICAgZnVsbFRpbWU6ICdcdTA2N0VcdTA2MjdcdTA2Q0NcdTA2MjdcdTA2NDYgXHUwNjQ4XHUwNjQyXHUwNjJBJyxcbiAgICB0b3VybmFtZW50VGl0bGU6ICdcdTA2MkNcdTA2MjdcdTA2NDUgXHUwNjQ2XHUwNkE5XHUwNjMzXHUwNjQ4XHUwNjMzJyxcbiAgICBzZW1pZmluYWxzOiAnXHUwNjQ2XHUwNkNDXHUwNjQ1XHUwNjQ3XHUyMDBDXHUwNjQ2XHUwNjQ3XHUwNjI3XHUwNkNDXHUwNkNDJyxcbiAgICBmaW5hbFJvdW5kOiAnXHUwNjQxXHUwNkNDXHUwNjQ2XHUwNjI3XHUwNjQ0IFx1MDYyOFx1MDYzMlx1MDYzMVx1MDZBRicsXG4gICAgY2hhbXBpb246ICdcdTA2NDJcdTA2NDdcdTA2MzFcdTA2NDVcdTA2MjdcdTA2NDYgXHUwNjJDXHUwNjI3XHUwNjQ1IFx1MDY0Nlx1MDZBOVx1MDYzM1x1MDY0OFx1MDYzMyEnLFxuICAgIGVsaW1pbmF0ZWQ6ICdcdTA2MkRcdTA2MzBcdTA2NDEgXHUwNjI3XHUwNjMyIFx1MDYyQVx1MDY0OFx1MDYzMVx1MDY0Nlx1MDY0NVx1MDY0Nlx1MDYyQScsXG4gICAgbmV3VG91cm5hbWVudDogJ1x1MDYyQVx1MDY0OFx1MDYzMVx1MDY0Nlx1MDY0NVx1MDY0Nlx1MDYyQSBcdTA2MkNcdTA2MkZcdTA2Q0NcdTA2MkYnLFxuICAgIHRyYWluaW5nTW9kZTogJ1x1MDYzM1x1MDYyN1x1MDY0NFx1MDY0NiBcdTA2MkFcdTA2NDVcdTA2MzFcdTA2Q0NcdTA2NDYnLFxuICAgIHRyYWluaW5nSGludDogJ1x1MDYyRlx1MDYzMVx1MDZDQ1x1MDYyOFx1MDY0NFx1MDYwQyBcdTA2N0VcdTA2MjdcdTA2MzMgXHUwNjQ4IFx1MDYzNFx1MDY0OFx1MDYyQSBcdTA2MjhcdTA2NDcgXHUwNjMzXHUwNjQ1XHUwNjJBIFx1MDYyRlx1MDYzMVx1MDY0OFx1MDYyN1x1MDYzMlx1MDY0NyBcdTA2MzFcdTA2MjcgXHUwNjJBXHUwNjQ1XHUwNjMxXHUwNkNDXHUwNjQ2IFx1MDZBOVx1MDY0Nlx1MDZDQ1x1MDYyRicsXG4gICAgdGFyZ2V0c0hpdDogJ1x1MDZBRlx1MDY0NFx1MjAwQ1x1MDY0N1x1MDYyN1x1MDZDQyBcdTA2MkFcdTA2NDVcdTA2MzFcdTA2Q0NcdTA2NDYnLFxuICAgIGJ0blNob290OiAnXHUwNjM0XHUwNjQ4XHUwNjJBJyxcbiAgICBidG5QYXNzOiAnXHUwNjdFXHUwNjI3XHUwNjMzJyxcbiAgICBidG5TcHJpbnQ6ICdcdTA2MzNcdTA2MzFcdTA2MzlcdTA2MkEnLFxuICAgIGJ0blN3aXRjaDogJ1x1MDYyQVx1MDYzOVx1MDY0OFx1MDZDQ1x1MDYzNicsXG4gICAgc3RhbWluYTogJ1x1MDYyN1x1MDY0Nlx1MDYzMVx1MDY5OFx1MDZDQycsXG4gICAgbG9hZGluZ0FyZW5hOiAnXHUwNjJGXHUwNjMxIFx1MDYyRFx1MDYyN1x1MDY0NCBcdTA2MjJcdTA2NDVcdTA2MjdcdTA2MkZcdTA2NDdcdTIwMENcdTA2MzNcdTA2MjdcdTA2MzJcdTA2Q0MgXHUwNjMzXHUwNjI3XHUwNjQ0XHUwNjQ2Li4uJyxcbiAgICBoaW50RGVza3RvcDogJ1dBU0QgXHUwNjJEXHUwNjMxXHUwNkE5XHUwNjJBIFx1MDBCNyBTUEFDRSBcdTA2MzRcdTA2NDhcdTA2MkEgXHUwMEI3IFggXHUwNjdFXHUwNjI3XHUwNjMzL1x1MDYyQVx1MDZBOVx1MDY0NCBcdTAwQjcgU0hJRlQgXHUwNjMzXHUwNjMxXHUwNjM5XHUwNjJBIFx1MDBCNyBDIFx1MDYyQVx1MDYzOVx1MDY0OFx1MDZDQ1x1MDYzNicsXG4gICAgaGludE1vYmlsZTogJ1x1MDYyQ1x1MDY0OFx1MDZDQ1x1MjAwQ1x1MDYyN1x1MDYzM1x1MDYyQVx1MDZDQ1x1MDZBOSBcdTA2ODZcdTA2N0UgXHUwNjJEXHUwNjMxXHUwNkE5XHUwNjJBIFx1MDBCNyBcdTA2MkZcdTA2QTlcdTA2NDVcdTA2NDdcdTIwMENcdTA2NDdcdTA2MjdcdTA2Q0MgXHUwNjMxXHUwNjI3XHUwNjMzXHUwNjJBIFx1MDYzNFx1MDY0OFx1MDYyQSAvIFx1MDY3RVx1MDYyN1x1MDYzMyAvIFx1MDYzM1x1MDYzMVx1MDYzOVx1MDYyQSAvIFx1MDYyQVx1MDYzOVx1MDY0OFx1MDZDQ1x1MDYzNicsXG4gIH0sXG59O1xuXG5leHBvcnQgZnVuY3Rpb24gdChsYW5nOiBMYW5ndWFnZSwga2V5OiBrZXlvZiBUcmFuc2xhdGlvbkRpY3QpOiBzdHJpbmcge1xuICByZXR1cm4gVFJBTlNMQVRJT05TW2xhbmddW2tleV0gPz8gVFJBTlNMQVRJT05TLmVuW2tleV07XG59XG4iLCAiaW1wb3J0IHsgTWF0Y2hFbmdpbmUgfSBmcm9tICcuLi9jb3JlL01hdGNoRW5naW5lJztcbmltcG9ydCB7IENPTE9SX1NXQVRDSEVTLCBnZXRUZWFtQnlJZCwgVEVBTVMgfSBmcm9tICcuLi9jb3JlL3RlYW1zJztcbmltcG9ydCB7IHQgfSBmcm9tICcuLi9pMThuL3RyYW5zbGF0aW9ucyc7XG5pbXBvcnQgdHlwZSB7IERpZmZpY3VsdHksIEdyYXBoaWNzUXVhbGl0eSwgTWF0Y2hQaGFzZSwgU2NyZWVuU3RhdGUsIFRlYW1TaWRlIH0gZnJvbSAnLi4vdHlwZXMnO1xuXG5leHBvcnQgY2xhc3MgVUlNYW5hZ2VyIHtcbiAgcHJpdmF0ZSByb290OiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBpc1RvdWNoRGV2aWNlOiBib29sZWFuO1xuICBwcml2YXRlIGJhbm5lclRpbWVvdXQgPSAwO1xuXG4gIC8vIENhY2hlZCBIVUQgZWxlbWVudHNcbiAgcHJpdmF0ZSBodWRMYXllciE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIHRvdWNoTGF5ZXIhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBtb2RhbENvbnRhaW5lciE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIHRpdGxlU2NyZWVuITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgc2JIb21lQ29sb3IhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBzYkhvbWVOYW1lITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgc2JIb21lU2NvcmUhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBzYkF3YXlDb2xvciE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIHNiQXdheU5hbWUhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBzYkF3YXlTY29yZSE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIHNiQ2xvY2shOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBwbGF5ZXJOYW1lRWwhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBwbGF5ZXJOdW1FbCE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIHN0YW1pbmFGaWxsRWwhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBwb3dlclRyYWNrRWwhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBwb3dlckZpbGxFbCE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIGNlbnRlckJhbm5lckVsITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgcmVwbGF5QnVnRWwhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBoaW50RWwhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBtdXRlQnRuRWwhOiBIVE1MRWxlbWVudDtcblxuICBjb25zdHJ1Y3Rvcihwcml2YXRlIGVuZ2luZTogTWF0Y2hFbmdpbmUpIHtcbiAgICB0aGlzLnJvb3QgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndWktbGF5ZXInKSE7XG4gICAgdGhpcy5pc1RvdWNoRGV2aWNlID1cbiAgICAgIHdpbmRvdy5tYXRjaE1lZGlhKCcocG9pbnRlcjogY29hcnNlKScpLm1hdGNoZXMgfHwgJ29udG91Y2hzdGFydCcgaW4gd2luZG93O1xuICAgIHRoaXMuYnVpbGRTaGVsbCgpO1xuICAgIHRoaXMucmVuZGVyQWxsKCk7XG4gIH1cblxuICBwcml2YXRlIGNsaWNrU2Z4KCk6IHZvaWQge1xuICAgIHRoaXMuZW5naW5lLmF1ZGlvLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgdGhpcy5lbmdpbmUuYXVkaW8ucGxheVNmeCgndWlfY2xpY2snLCAwLjcsIDAuMDQpO1xuICB9XG5cbiAgcHJpdmF0ZSBidWlsZFNoZWxsKCk6IHZvaWQge1xuICAgIHRoaXMucm9vdC5pbm5lckhUTUwgPSBgXG4gICAgICA8ZGl2IGlkPVwic2NyZWVuLXRpdGxlXCIgY2xhc3M9XCJpbnRlcmFjdGl2ZVwiPjwvZGl2PlxuICAgICAgPGRpdiBpZD1cImh1ZC1sYXllclwiIGNsYXNzPVwiaGlkZGVuXCI+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJodWQtdG9wXCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInNjb3JlYm9hcmRcIj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzYi10ZWFtXCI+XG4gICAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwic2ItY29sb3JcIiBpZD1cInNiLWhvbWUtY29sb3JcIj48L3NwYW4+XG4gICAgICAgICAgICAgIDxzcGFuIGlkPVwic2ItaG9tZS1uYW1lXCI+TlhTPC9zcGFuPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cInNiLXNjb3JlXCIgaWQ9XCJzYi1ob21lLXNjb3JlXCI+MDwvc3Bhbj5cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInNiLWNsb2NrXCIgaWQ9XCJzYi1jbG9ja1wiPjAzOjAwPC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwic2ItdGVhbVwiPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cInNiLXNjb3JlXCIgaWQ9XCJzYi1hd2F5LXNjb3JlXCI+MDwvc3Bhbj5cbiAgICAgICAgICAgICAgPHNwYW4gaWQ9XCJzYi1hd2F5LW5hbWVcIj5PQlM8L3NwYW4+XG4gICAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwic2ItY29sb3JcIiBpZD1cInNiLWF3YXktY29sb3JcIj48L3NwYW4+XG4gICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiaHVkLXRvcC1hY3Rpb25zXCI+XG4gICAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwibngtYnRuIG54LWJ0bi1zbVwiIGlkPVwiaHVkLWJ0bi1tdXRlXCIgYXJpYS1sYWJlbD1cIk11dGVcIj5cdUQ4M0RcdUREMEE8L2J1dHRvbj5cbiAgICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJueC1idG4gbngtYnRuLXNtXCIgaWQ9XCJodWQtYnRuLXBhdXNlXCIgYXJpYS1sYWJlbD1cIlBhdXNlXCI+XHUyNzVBXHUyNzVBPC9idXR0b24+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgIDwvZGl2PlxuXG4gICAgICAgIDxkaXYgY2xhc3M9XCJyZXBsYXktYnVnIGhpZGRlblwiIGlkPVwicmVwbGF5LWJ1Z1wiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJyZXBsYXktcGlsbFwiPjxzcGFuIGNsYXNzPVwibngtYmFkZ2UtZG90XCI+PC9zcGFuPjxzcGFuIGlkPVwicmVwbGF5LWJhZGdlLXRleHRcIj48L3NwYW4+PC9kaXY+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInJlcGxheS1za2lwXCIgaWQ9XCJyZXBsYXktc2tpcC10ZXh0XCI+PC9kaXY+XG4gICAgICAgIDwvZGl2PlxuXG4gICAgICAgIDxkaXYgY2xhc3M9XCJjZW50ZXItYmFubmVyIGhpZGRlblwiIGlkPVwiY2VudGVyLWJhbm5lclwiPjwvZGl2PlxuXG4gICAgICAgIDxkaXYgY2xhc3M9XCJodWQtYm90dG9tXCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInBsYXllci1odWQtY2FyZFwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInBsYXllci1odWQtbmFtZVwiPlxuICAgICAgICAgICAgICA8c3BhbiBpZD1cImh1ZC1wbGF5ZXItbmFtZVwiPksuIFZBTkNFPC9zcGFuPlxuICAgICAgICAgICAgICA8c3BhbiBpZD1cImh1ZC1wbGF5ZXItbnVtXCI+Izk8L3NwYW4+XG4gICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJiYXItdHJhY2tcIj48ZGl2IGNsYXNzPVwiYmFyLWZpbGwtc3RhbWluYVwiIGlkPVwiaHVkLXN0YW1pbmEtZmlsbFwiIHN0eWxlPVwid2lkdGg6MTAwJVwiPjwvZGl2PjwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImJhci10cmFjayBoaWRkZW5cIiBpZD1cImh1ZC1wb3dlci10cmFja1wiPjxkaXYgY2xhc3M9XCJiYXItZmlsbC1wb3dlclwiIGlkPVwiaHVkLXBvd2VyLWZpbGxcIiBzdHlsZT1cIndpZHRoOjAlXCI+PC9kaXY+PC9kaXY+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cImh1ZC1jb250cm9scy1oaW50XCIgaWQ9XCJodWQtY29udHJvbHMtaGludFwiPjwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgIDwvZGl2PlxuXG4gICAgICA8ZGl2IGlkPVwidG91Y2gtY29udHJvbHNcIiBjbGFzcz1cImhpZGRlblwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwiam95LXpvbmVcIiBpZD1cImpveS16b25lXCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cImpveS1rbm9iXCIgaWQ9XCJqb3kta25vYlwiPjwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cInRvdWNoLWFjdGlvbnNcIj5cbiAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwidG91Y2gtYnRuXCIgaWQ9XCJ0YnRuLXN3aXRjaFwiPlNXSVRDSDwvYnV0dG9uPlxuICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJ0b3VjaC1idG5cIiBpZD1cInRidG4tc3ByaW50XCI+U1BSSU5UPC9idXR0b24+XG4gICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cInRvdWNoLWJ0blwiIGlkPVwidGJ0bi1wYXNzXCI+UEFTUzwvYnV0dG9uPlxuICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJ0b3VjaC1idG4gcHJpbWFyeVwiIGlkPVwidGJ0bi1zaG9vdFwiPlNIT09UPC9idXR0b24+XG4gICAgICAgIDwvZGl2PlxuICAgICAgPC9kaXY+XG5cbiAgICAgIDxkaXYgaWQ9XCJtb2RhbC1jb250YWluZXJcIiBjbGFzcz1cImhpZGRlblwiPjwvZGl2PlxuICAgIGA7XG5cbiAgICB0aGlzLnRpdGxlU2NyZWVuID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3NjcmVlbi10aXRsZScpITtcbiAgICB0aGlzLmh1ZExheWVyID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC1sYXllcicpITtcbiAgICB0aGlzLnRvdWNoTGF5ZXIgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndG91Y2gtY29udHJvbHMnKSE7XG4gICAgdGhpcy5tb2RhbENvbnRhaW5lciA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdtb2RhbC1jb250YWluZXInKSE7XG4gICAgdGhpcy5zYkhvbWVDb2xvciA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdzYi1ob21lLWNvbG9yJykhO1xuICAgIHRoaXMuc2JIb21lTmFtZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdzYi1ob21lLW5hbWUnKSE7XG4gICAgdGhpcy5zYkhvbWVTY29yZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdzYi1ob21lLXNjb3JlJykhO1xuICAgIHRoaXMuc2JBd2F5Q29sb3IgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnc2ItYXdheS1jb2xvcicpITtcbiAgICB0aGlzLnNiQXdheU5hbWUgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnc2ItYXdheS1uYW1lJykhO1xuICAgIHRoaXMuc2JBd2F5U2NvcmUgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnc2ItYXdheS1zY29yZScpITtcbiAgICB0aGlzLnNiQ2xvY2sgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnc2ItY2xvY2snKSE7XG4gICAgdGhpcy5wbGF5ZXJOYW1lRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLXBsYXllci1uYW1lJykhO1xuICAgIHRoaXMucGxheWVyTnVtRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLXBsYXllci1udW0nKSE7XG4gICAgdGhpcy5zdGFtaW5hRmlsbEVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC1zdGFtaW5hLWZpbGwnKSE7XG4gICAgdGhpcy5wb3dlclRyYWNrRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLXBvd2VyLXRyYWNrJykhO1xuICAgIHRoaXMucG93ZXJGaWxsRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLXBvd2VyLWZpbGwnKSE7XG4gICAgdGhpcy5jZW50ZXJCYW5uZXJFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjZW50ZXItYmFubmVyJykhO1xuICAgIHRoaXMucmVwbGF5QnVnRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgncmVwbGF5LWJ1ZycpITtcbiAgICB0aGlzLmhpbnRFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtY29udHJvbHMtaGludCcpITtcbiAgICB0aGlzLm11dGVCdG5FbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtYnRuLW11dGUnKSE7XG5cbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWJ0bi1wYXVzZScpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2xpY2tTZngoKTtcbiAgICAgIHRoaXMuZW5naW5lLnBhdXNlKCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm11dGVCdG5FbC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIGNvbnN0IG11dGVkID0gdGhpcy5lbmdpbmUuYXVkaW8udG9nZ2xlTXV0ZSgpO1xuICAgICAgdGhpcy5lbmdpbmUudXNlclNldHRpbmdzLm11dGVkID0gbXV0ZWQ7XG4gICAgICB0aGlzLm11dGVCdG5FbC50ZXh0Q29udGVudCA9IG11dGVkID8gJ1x1RDgzRFx1REQwNycgOiAnXHVEODNEXHVERDBBJztcbiAgICB9KTtcblxuICAgIHRoaXMucmVwbGF5QnVnRWwuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmVuZ2luZS5za2lwUmVwbGF5KCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLndpcmVUb3VjaENvbnRyb2xzKCk7XG4gIH1cblxuICBwcml2YXRlIHdpcmVUb3VjaENvbnRyb2xzKCk6IHZvaWQge1xuICAgIGNvbnN0IHpvbmUgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnam95LXpvbmUnKSE7XG4gICAgY29uc3Qga25vYiA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdqb3kta25vYicpITtcbiAgICBsZXQgam95UG9pbnRlcklkOiBudW1iZXIgfCBudWxsID0gbnVsbDtcbiAgICBjb25zdCBtYXhSID0gNDQ7XG5cbiAgICBjb25zdCB1cGRhdGVKb3kgPSAoY2xpZW50WDogbnVtYmVyLCBjbGllbnRZOiBudW1iZXIpID0+IHtcbiAgICAgIGNvbnN0IHJlY3QgPSB6b25lLmdldEJvdW5kaW5nQ2xpZW50UmVjdCgpO1xuICAgICAgY29uc3QgY3ggPSByZWN0LmxlZnQgKyByZWN0LndpZHRoIC8gMjtcbiAgICAgIGNvbnN0IGN5ID0gcmVjdC50b3AgKyByZWN0LmhlaWdodCAvIDI7XG4gICAgICBsZXQgZHggPSBjbGllbnRYIC0gY3g7XG4gICAgICBsZXQgZHkgPSBjbGllbnRZIC0gY3k7XG4gICAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdChkeCwgZHkpO1xuICAgICAgaWYgKGRpc3QgPiBtYXhSKSB7XG4gICAgICAgIGR4ID0gKGR4IC8gZGlzdCkgKiBtYXhSO1xuICAgICAgICBkeSA9IChkeSAvIGRpc3QpICogbWF4UjtcbiAgICAgIH1cbiAgICAgIGtub2Iuc3R5bGUudHJhbnNmb3JtID0gYHRyYW5zbGF0ZSgke2R4fXB4LCAke2R5fXB4KWA7XG4gICAgICB0aGlzLmVuZ2luZS5pbnB1dC5zZXRUb3VjaEF4aXMoZHggLyBtYXhSLCBkeSAvIG1heFIpO1xuICAgIH07XG5cbiAgICB6b25lLmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJkb3duJywgKGUpID0+IHtcbiAgICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgICAgIGpveVBvaW50ZXJJZCA9IGUucG9pbnRlcklkO1xuICAgICAgem9uZS5zZXRQb2ludGVyQ2FwdHVyZShlLnBvaW50ZXJJZCk7XG4gICAgICB1cGRhdGVKb3koZS5jbGllbnRYLCBlLmNsaWVudFkpO1xuICAgIH0pO1xuICAgIHpvbmUuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcm1vdmUnLCAoZSkgPT4ge1xuICAgICAgaWYgKGUucG9pbnRlcklkICE9PSBqb3lQb2ludGVySWQpIHJldHVybjtcbiAgICAgIHVwZGF0ZUpveShlLmNsaWVudFgsIGUuY2xpZW50WSk7XG4gICAgfSk7XG4gICAgY29uc3QgZW5kSm95ID0gKGU6IFBvaW50ZXJFdmVudCkgPT4ge1xuICAgICAgaWYgKGUucG9pbnRlcklkICE9PSBqb3lQb2ludGVySWQpIHJldHVybjtcbiAgICAgIGpveVBvaW50ZXJJZCA9IG51bGw7XG4gICAgICBrbm9iLnN0eWxlLnRyYW5zZm9ybSA9ICd0cmFuc2xhdGUoMHB4LCAwcHgpJztcbiAgICAgIHRoaXMuZW5naW5lLmlucHV0LnNldFRvdWNoQXhpcygwLCAwKTtcbiAgICB9O1xuICAgIHpvbmUuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcnVwJywgZW5kSm95KTtcbiAgICB6b25lLmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJjYW5jZWwnLCBlbmRKb3kpO1xuXG4gICAgY29uc3QgYmluZEJ0biA9IChpZDogc3RyaW5nLCBrZXk6ICdzaG9vdCcgfCAncGFzcycgfCAnc3ByaW50JyB8ICdzd2l0Y2gnKSA9PiB7XG4gICAgICBjb25zdCBidG4gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChpZCkhO1xuICAgICAgYnRuLmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJkb3duJywgKGUpID0+IHtcbiAgICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgICAgICBidG4uY2xhc3NMaXN0LmFkZCgncHJlc3NlZCcpO1xuICAgICAgICB0aGlzLmVuZ2luZS5pbnB1dC5zZXRUb3VjaEJ1dHRvbihrZXksIHRydWUpO1xuICAgICAgfSk7XG4gICAgICBjb25zdCByZWxlYXNlID0gKCkgPT4ge1xuICAgICAgICBidG4uY2xhc3NMaXN0LnJlbW92ZSgncHJlc3NlZCcpO1xuICAgICAgICB0aGlzLmVuZ2luZS5pbnB1dC5zZXRUb3VjaEJ1dHRvbihrZXksIGZhbHNlKTtcbiAgICAgIH07XG4gICAgICBidG4uYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcnVwJywgcmVsZWFzZSk7XG4gICAgICBidG4uYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmNhbmNlbCcsIHJlbGVhc2UpO1xuICAgICAgYnRuLmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJsZWF2ZScsIHJlbGVhc2UpO1xuICAgIH07XG5cbiAgICBiaW5kQnRuKCd0YnRuLXNob290JywgJ3Nob290Jyk7XG4gICAgYmluZEJ0bigndGJ0bi1wYXNzJywgJ3Bhc3MnKTtcbiAgICBiaW5kQnRuKCd0YnRuLXNwcmludCcsICdzcHJpbnQnKTtcbiAgICBiaW5kQnRuKCd0YnRuLXN3aXRjaCcsICdzd2l0Y2gnKTtcbiAgfVxuXG4gIHB1YmxpYyBvblNjcmVlbkNoYW5nZShzY3JlZW46IFNjcmVlblN0YXRlKTogdm9pZCB7XG4gICAgdGhpcy5yZW5kZXJBbGwoKTtcbiAgICBpZiAoc2NyZWVuID09PSAncGxheWluZycpIHtcbiAgICAgIHRoaXMudXBkYXRlSHVkKCk7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIG9uUGhhc2VDaGFuZ2UocGhhc2U6IE1hdGNoUGhhc2UpOiB2b2lkIHtcbiAgICBjb25zdCBsYW5nID0gdGhpcy5lbmdpbmUudXNlclNldHRpbmdzLmxhbmd1YWdlO1xuICAgIGlmIChwaGFzZSA9PT0gJ3JlcGxheScpIHtcbiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdyZXBsYXktYmFkZ2UtdGV4dCcpIS50ZXh0Q29udGVudCA9IHQobGFuZywgJ3JlcGxheUJhZGdlJyk7XG4gICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgncmVwbGF5LXNraXAtdGV4dCcpIS50ZXh0Q29udGVudCA9IHQobGFuZywgJ3NraXBSZXBsYXknKTtcbiAgICAgIHRoaXMucmVwbGF5QnVnRWwuY2xhc3NMaXN0LnJlbW92ZSgnaGlkZGVuJyk7XG4gICAgICB0aGlzLmNlbnRlckJhbm5lckVsLmNsYXNzTGlzdC5hZGQoJ2hpZGRlbicpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLnJlcGxheUJ1Z0VsLmNsYXNzTGlzdC5hZGQoJ2hpZGRlbicpO1xuICAgIH1cblxuICAgIGlmIChwaGFzZSA9PT0gJ2tpY2tvZmYnKSB7XG4gICAgICB0aGlzLnNob3dCYW5uZXIodChsYW5nLCAna2lja29mZicpLCAnJywgMTEwMCk7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIG9uR29hbFNjb3JlZChfc2lkZTogVGVhbVNpZGUsIHNjb3Jlck5hbWU6IHN0cmluZyk6IHZvaWQge1xuICAgIGNvbnN0IGxhbmcgPSB0aGlzLmVuZ2luZS51c2VyU2V0dGluZ3MubGFuZ3VhZ2U7XG4gICAgdGhpcy5zaG93QmFubmVyKHQobGFuZywgJ2dvYWxCYW5uZXInKSwgc2NvcmVyTmFtZSwgMTYwMCk7XG4gICAgdGhpcy51cGRhdGVIdWQoKTtcbiAgfVxuXG4gIHByaXZhdGUgc2hvd0Jhbm5lcih0aXRsZTogc3RyaW5nLCBzdWI6IHN0cmluZywgZHVyYXRpb25NczogbnVtYmVyKTogdm9pZCB7XG4gICAgd2luZG93LmNsZWFyVGltZW91dCh0aGlzLmJhbm5lclRpbWVvdXQpO1xuICAgIHRoaXMuY2VudGVyQmFubmVyRWwuaW5uZXJIVE1MID0gYFxuICAgICAgPGRpdiBjbGFzcz1cImdvYWwtdGV4dFwiPiR7dGl0bGV9PC9kaXY+XG4gICAgICAke3N1YiA/IGA8ZGl2IGNsYXNzPVwiZ29hbC1zdWJcIj4ke3N1Yn08L2Rpdj5gIDogJyd9XG4gICAgYDtcbiAgICB0aGlzLmNlbnRlckJhbm5lckVsLmNsYXNzTGlzdC5yZW1vdmUoJ2hpZGRlbicpO1xuICAgIHRoaXMuYmFubmVyVGltZW91dCA9IHdpbmRvdy5zZXRUaW1lb3V0KCgpID0+IHtcbiAgICAgIHRoaXMuY2VudGVyQmFubmVyRWwuY2xhc3NMaXN0LmFkZCgnaGlkZGVuJyk7XG4gICAgfSwgZHVyYXRpb25Ncyk7XG4gIH1cblxuICBwdWJsaWMgcmVuZGVyQWxsKCk6IHZvaWQge1xuICAgIGNvbnN0IHNjcmVlbiA9IHRoaXMuZW5naW5lLnNjcmVlbjtcbiAgICBjb25zdCBsYW5nID0gdGhpcy5lbmdpbmUudXNlclNldHRpbmdzLmxhbmd1YWdlO1xuXG4gICAgdGhpcy50aXRsZVNjcmVlbi5jbGFzc0xpc3QudG9nZ2xlKCdoaWRkZW4nLCBzY3JlZW4gIT09ICd0aXRsZScpO1xuICAgIHRoaXMuaHVkTGF5ZXIuY2xhc3NMaXN0LnRvZ2dsZSgnaGlkZGVuJywgc2NyZWVuICE9PSAncGxheWluZycgJiYgc2NyZWVuICE9PSAncGF1c2VkJyk7XG4gICAgY29uc3Qgc2hvd1RvdWNoID0gc2NyZWVuID09PSAncGxheWluZycgJiYgKHRoaXMuaXNUb3VjaERldmljZSB8fCB3aW5kb3cuaW5uZXJXaWR0aCA8PSA5MDApO1xuICAgIHRoaXMudG91Y2hMYXllci5jbGFzc0xpc3QudG9nZ2xlKCdoaWRkZW4nLCAhc2hvd1RvdWNoKTtcbiAgICB0aGlzLm1vZGFsQ29udGFpbmVyLmNsYXNzTGlzdC50b2dnbGUoXG4gICAgICAnaGlkZGVuJyxcbiAgICAgIHNjcmVlbiA9PT0gJ3RpdGxlJyB8fCBzY3JlZW4gPT09ICdwbGF5aW5nJ1xuICAgICk7XG5cbiAgICAvLyBVcGRhdGUgdG91Y2ggYnV0dG9uIGxhYmVscyBmb3IgYWN0aXZlIGxhbmd1YWdlXG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RidG4tc2hvb3QnKSEudGV4dENvbnRlbnQgPSB0KGxhbmcsICdidG5TaG9vdCcpO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd0YnRuLXBhc3MnKSEudGV4dENvbnRlbnQgPSB0KGxhbmcsICdidG5QYXNzJyk7XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RidG4tc3ByaW50JykhLnRleHRDb250ZW50ID0gdChsYW5nLCAnYnRuU3ByaW50Jyk7XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RidG4tc3dpdGNoJykhLnRleHRDb250ZW50ID0gdChsYW5nLCAnYnRuU3dpdGNoJyk7XG4gICAgdGhpcy5oaW50RWwudGV4dENvbnRlbnQgPSB0aGlzLmlzVG91Y2hEZXZpY2UgPyB0KGxhbmcsICdoaW50TW9iaWxlJykgOiB0KGxhbmcsICdoaW50RGVza3RvcCcpO1xuICAgIHRoaXMubXV0ZUJ0bkVsLnRleHRDb250ZW50ID0gdGhpcy5lbmdpbmUuYXVkaW8uaXNNdXRlZCgpID8gJ01VVEUnIDogJ1NGWCc7XG5cbiAgICBpZiAoc2NyZWVuID09PSAndGl0bGUnKSB0aGlzLnJlbmRlclRpdGxlU2NyZWVuKCk7XG4gICAgZWxzZSBpZiAoc2NyZWVuID09PSAndGVhbV9zZWxlY3QnKSB0aGlzLnJlbmRlclRlYW1TZWxlY3QoKTtcbiAgICBlbHNlIGlmIChzY3JlZW4gPT09ICd0b3VybmFtZW50JykgdGhpcy5yZW5kZXJUb3VybmFtZW50KCk7XG4gICAgZWxzZSBpZiAoc2NyZWVuID09PSAncGF1c2VkJykgdGhpcy5yZW5kZXJQYXVzZU1vZGFsKCk7XG4gICAgZWxzZSBpZiAoc2NyZWVuID09PSAncmVzdWx0cycpIHRoaXMucmVuZGVyUmVzdWx0c01vZGFsKCk7XG4gICAgZWxzZSBpZiAoc2NyZWVuID09PSAnc2V0dGluZ3MnKSB0aGlzLnJlbmRlclNldHRpbmdzTW9kYWwoKTtcbiAgfVxuXG4gIHByaXZhdGUgcmVuZGVyVGl0bGVTY3JlZW4oKTogdm9pZCB7XG4gICAgY29uc3QgbGFuZyA9IHRoaXMuZW5naW5lLnVzZXJTZXR0aW5ncy5sYW5ndWFnZTtcbiAgICBjb25zdCBuZXh0TGFuZyA9IGxhbmcgPT09ICdlbicgPyAnZmEnIDogJ2VuJztcbiAgICBjb25zdCBsYW5nQnRuTGFiZWwgPSBsYW5nID09PSAnZW4nID8gJ1x1MDY0MVx1MDYyN1x1MDYzMVx1MDYzM1x1MDZDQyAoRkEpJyA6ICdFTkdMSVNIIChFTiknO1xuXG4gICAgdGhpcy50aXRsZVNjcmVlbi5pbm5lckhUTUwgPSBgXG4gICAgICA8ZGl2IGNsYXNzPVwidGl0bGUtdG9wLWJhclwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwibngtYmFkZ2VcIj48c3BhbiBjbGFzcz1cIm54LWJhZGdlLWRvdFwiPjwvc3Bhbj4ke3QobGFuZywgJ3BsYXRmb3JtQmFkZ2UnKX08L2Rpdj5cbiAgICAgICAgPGJ1dHRvbiBjbGFzcz1cIm54LWJ0biBueC1idG4tc21cIiBpZD1cImJ0bi1sYW5nLXRvZ2dsZVwiPiR7bGFuZ0J0bkxhYmVsfTwvYnV0dG9uPlxuICAgICAgPC9kaXY+XG5cbiAgICAgIDxkaXYgY2xhc3M9XCJ0aXRsZS1oZXJvXCI+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJ0aXRsZS1sb2dvXCI+TkVYVVMgPHNwYW4+RlVUU0FMPC9zcGFuPjwvZGl2PlxuICAgICAgICA8ZGl2IGNsYXNzPVwidGl0bGUtc3ViXCI+JHt0KGxhbmcsICdzdWJ0aXRsZScpfTwvZGl2PlxuICAgICAgICA8ZGl2IGNsYXNzPVwidGl0bGUtbWVudS1zdGFja1wiPlxuICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJueC1idG4gbngtYnRuLXByaW1hcnlcIiBpZD1cImJ0bi1wbGF5LW5vd1wiPiR7dChsYW5nLCAncXVpY2tNYXRjaCcpfTwvYnV0dG9uPlxuICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJueC1idG5cIiBpZD1cImJ0bi1tYXRjaC1zZXR1cFwiPiR7dChsYW5nLCAndGVhbVNlbGVjdFRpdGxlJyl9PC9idXR0b24+XG4gICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cIm54LWJ0blwiIGlkPVwiYnRuLXRvdXJuYW1lbnRcIj4ke3QobGFuZywgJ3RvdXJuYW1lbnQnKX08L2J1dHRvbj5cbiAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwibngtYnRuXCIgaWQ9XCJidG4tdHJhaW5pbmdcIj4ke3QobGFuZywgJ3RyYWluaW5nJyl9PC9idXR0b24+XG4gICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cIm54LWJ0blwiIGlkPVwiYnRuLXNldHRpbmdzXCI+JHt0KGxhbmcsICdzZXR0aW5ncycpfTwvYnV0dG9uPlxuICAgICAgICA8L2Rpdj5cbiAgICAgIDwvZGl2PlxuXG4gICAgICA8ZGl2IGNsYXNzPVwidGl0bGUtZm9vdGVyXCI+JHt0aGlzLmlzVG91Y2hEZXZpY2UgPyB0KGxhbmcsICdoaW50TW9iaWxlJykgOiB0KGxhbmcsICdoaW50RGVza3RvcCcpfTwvZGl2PlxuICAgIGA7XG5cbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLWxhbmctdG9nZ2xlJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgdGhpcy5lbmdpbmUuc2V0TGFuZ3VhZ2UobmV4dExhbmcpO1xuICAgIH0pO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcGxheS1ub3cnKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmNsaWNrU2Z4KCk7XG4gICAgICB0aGlzLmVuZ2luZS5zdGFydE1hdGNoKCdxdWljaycpO1xuICAgIH0pO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tbWF0Y2gtc2V0dXAnKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmNsaWNrU2Z4KCk7XG4gICAgICB0aGlzLmVuZ2luZS5zZXRTY3JlZW4oJ3RlYW1fc2VsZWN0Jyk7XG4gICAgfSk7XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi10b3VybmFtZW50JykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgaWYgKCF0aGlzLmVuZ2luZS50b3VybmFtZW50IHx8IHRoaXMuZW5naW5lLnRvdXJuYW1lbnQucm91bmQgPT09IDIpIHtcbiAgICAgICAgdGhpcy5lbmdpbmUuc3RhcnROZXdUb3VybmFtZW50KHRoaXMuZW5naW5lLm1hdGNoU2V0dGluZ3MuaG9tZVRlYW1JZCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0aGlzLmVuZ2luZS5zZXRTY3JlZW4oJ3RvdXJuYW1lbnQnKTtcbiAgICAgIH1cbiAgICB9KTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXRyYWluaW5nJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgdGhpcy5lbmdpbmUuc3RhcnRNYXRjaCgndHJhaW5pbmcnKTtcbiAgICB9KTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXNldHRpbmdzJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgdGhpcy5lbmdpbmUuc2V0U2NyZWVuKCdzZXR0aW5ncycpO1xuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJUZWFtU2VsZWN0KCk6IHZvaWQge1xuICAgIGNvbnN0IGxhbmcgPSB0aGlzLmVuZ2luZS51c2VyU2V0dGluZ3MubGFuZ3VhZ2U7XG4gICAgY29uc3QgbXMgPSB0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzO1xuICAgIGNvbnN0IGhvbWVUZWFtID0gZ2V0VGVhbUJ5SWQobXMuaG9tZVRlYW1JZCk7XG4gICAgY29uc3QgYWN0aXZlUHJpbWFyeSA9IG1zLmN1c3RvbUhvbWVQcmltYXJ5ID8/IGhvbWVUZWFtLnByaW1hcnlDb2xvcjtcbiAgICBjb25zdCBhY3RpdmVTZWNvbmRhcnkgPSBtcy5jdXN0b21Ib21lU2Vjb25kYXJ5ID8/IGhvbWVUZWFtLnNlY29uZGFyeUNvbG9yO1xuXG4gICAgY29uc3QgcmVuZGVyVGVhbUJ1dHRvbnMgPSAoc2VsZWN0ZWRJZDogc3RyaW5nLCBzaWRlOiAnaG9tZScgfCAnYXdheScpID0+XG4gICAgICBURUFNUy5tYXAoXG4gICAgICAgICh0bSkgPT4gYFxuICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJ0ZWFtLWNhcmQgJHt0bS5pZCA9PT0gc2VsZWN0ZWRJZCA/ICdzZWxlY3RlZCcgOiAnJ31cIiBkYXRhLXNpZGU9XCIke3NpZGV9XCIgZGF0YS10ZWFtPVwiJHt0bS5pZH1cIj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwidGVhbS1zd2F0Y2hcIiBzdHlsZT1cImJhY2tncm91bmQ6bGluZWFyLWdyYWRpZW50KDEzNWRlZywgJHt0bS5wcmltYXJ5Q29sb3J9IDU1JSwgJHt0bS5zZWNvbmRhcnlDb2xvcn0gNTUlKVwiPjwvc3Bhbj5cbiAgICAgICAgICAgIDxkaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJ0ZWFtLW5hbWVcIj4ke2xhbmcgPT09ICdmYScgPyB0bS5uYW1lRmEgOiB0bS5uYW1lfTwvZGl2PlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwidGVhbS1tZXRhXCI+JHt0bS5zaG9ydE5hbWV9IFx1MDBCNyBPVlIgJHt0bS5yYXRpbmd9PC9kaXY+XG4gICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgYFxuICAgICAgKS5qb2luKCcnKTtcblxuICAgIHRoaXMubW9kYWxDb250YWluZXIuaW5uZXJIVE1MID0gYFxuICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLWJhY2tkcm9wXCI+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJueC1wYW5lbCBtb2RhbC1jYXJkXCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLWhlYWRlclwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLXRpdGxlXCI+JHt0KGxhbmcsICd0ZWFtU2VsZWN0VGl0bGUnKX08L2Rpdj5cbiAgICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJueC1idG4gbngtYnRuLXNtXCIgaWQ9XCJidG4tc2V0dXAtYmFja1wiPiR7dChsYW5nLCAnYmFjaycpfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cInNldHVwLWdyaWRcIj5cbiAgICAgICAgICAgIDxkaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZWN0aW9uLWxhYmVsXCI+JHt0KGxhbmcsICdob21lVGVhbScpfTwvZGl2PlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwidGVhbS1saXN0XCI+JHtyZW5kZXJUZWFtQnV0dG9ucyhtcy5ob21lVGVhbUlkLCAnaG9tZScpfTwvZGl2PlxuICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICA8ZGl2PlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwic2VjdGlvbi1sYWJlbFwiPiR7dChsYW5nLCAnYXdheVRlYW0nKX08L2Rpdj5cbiAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cInRlYW0tbGlzdFwiPiR7cmVuZGVyVGVhbUJ1dHRvbnMobXMuYXdheVRlYW1JZCwgJ2F3YXknKX08L2Rpdj5cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cInNldHVwLWdyaWRcIj5cbiAgICAgICAgICAgIDxkaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZWN0aW9uLWxhYmVsXCI+JHt0KGxhbmcsICdjdXN0b21Db2xvcnMnKX0gXHUyMDE0ICR7dChsYW5nLCAncHJpbWFyeUNvbG9yJyl9PC9kaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJjb2xvci1yb3dcIj5cbiAgICAgICAgICAgICAgICAke0NPTE9SX1NXQVRDSEVTLm1hcChcbiAgICAgICAgICAgICAgICAgIChjKSA9PiBgPGJ1dHRvbiBjbGFzcz1cImNvbG9yLWRvdCAke2MudG9Mb3dlckNhc2UoKSA9PT0gYWN0aXZlUHJpbWFyeS50b0xvd2VyQ2FzZSgpID8gJ2FjdGl2ZScgOiAnJ31cIiBkYXRhLWNwYXJ0PVwicHJpbWFyeVwiIGRhdGEtY29sb3I9XCIke2N9XCIgc3R5bGU9XCJiYWNrZ3JvdW5kOiR7Y31cIj48L2J1dHRvbj5gXG4gICAgICAgICAgICAgICAgKS5qb2luKCcnKX1cbiAgICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZWN0aW9uLWxhYmVsXCIgc3R5bGU9XCJtYXJnaW4tdG9wOjEwcHhcIj4ke3QobGFuZywgJ3NlY29uZGFyeUNvbG9yJyl9PC9kaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJjb2xvci1yb3dcIj5cbiAgICAgICAgICAgICAgICAke0NPTE9SX1NXQVRDSEVTLm1hcChcbiAgICAgICAgICAgICAgICAgIChjKSA9PiBgPGJ1dHRvbiBjbGFzcz1cImNvbG9yLWRvdCAke2MudG9Mb3dlckNhc2UoKSA9PT0gYWN0aXZlU2Vjb25kYXJ5LnRvTG93ZXJDYXNlKCkgPyAnYWN0aXZlJyA6ICcnfVwiIGRhdGEtY3BhcnQ9XCJzZWNvbmRhcnlcIiBkYXRhLWNvbG9yPVwiJHtjfVwiIHN0eWxlPVwiYmFja2dyb3VuZDoke2N9XCI+PC9idXR0b24+YFxuICAgICAgICAgICAgICAgICkuam9pbignJyl9XG4gICAgICAgICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cIm54LWJ0biBueC1idG4tc21cIiBpZD1cImJ0bi1yZXNldC1jb2xvcnNcIj4ke3QobGFuZywgJ3Jlc2V0Q29sb3JzJyl9PC9idXR0b24+XG4gICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgPC9kaXY+XG5cbiAgICAgICAgICAgIDxkaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZWN0aW9uLWxhYmVsXCI+JHt0KGxhbmcsICdtYXRjaER1cmF0aW9uJyl9PC9kaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJwaWxsLWdyb3VwXCI+XG4gICAgICAgICAgICAgICAgJHtbMTIwLCAxODAsIDMwMF1cbiAgICAgICAgICAgICAgICAgIC5tYXAoXG4gICAgICAgICAgICAgICAgICAgIChzZWMpID0+XG4gICAgICAgICAgICAgICAgICAgICAgYDxidXR0b24gY2xhc3M9XCJwaWxsLWJ0biAke21zLmR1cmF0aW9uU2Vjb25kcyA9PT0gc2VjID8gJ2FjdGl2ZScgOiAnJ31cIiBkYXRhLWR1cj1cIiR7c2VjfVwiPiR7c2VjIC8gNjB9ICR7dChsYW5nLCAnbWludXRlcycpfTwvYnV0dG9uPmBcbiAgICAgICAgICAgICAgICAgIClcbiAgICAgICAgICAgICAgICAgIC5qb2luKCcnKX1cbiAgICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZWN0aW9uLWxhYmVsXCIgc3R5bGU9XCJtYXJnaW4tdG9wOjEycHhcIj4ke3QobGFuZywgJ2RpZmZpY3VsdHknKX08L2Rpdj5cbiAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cInBpbGwtZ3JvdXBcIj5cbiAgICAgICAgICAgICAgICAkeyhbJ2Vhc3knLCAnbm9ybWFsJywgJ2hhcmQnXSBhcyBEaWZmaWN1bHR5W10pXG4gICAgICAgICAgICAgICAgICAubWFwKFxuICAgICAgICAgICAgICAgICAgICAoZCkgPT5cbiAgICAgICAgICAgICAgICAgICAgICBgPGJ1dHRvbiBjbGFzcz1cInBpbGwtYnRuICR7bXMuZGlmZmljdWx0eSA9PT0gZCA/ICdhY3RpdmUnIDogJyd9XCIgZGF0YS1kaWZmPVwiJHtkfVwiPiR7dChsYW5nLCBkKX08L2J1dHRvbj5gXG4gICAgICAgICAgICAgICAgICApXG4gICAgICAgICAgICAgICAgICAuam9pbignJyl9XG4gICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPC9kaXY+XG5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtYWN0aW9uc1wiPlxuICAgICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cIm54LWJ0biBueC1idG4tcHJpbWFyeVwiIGlkPVwiYnRuLWtpY2tvZmZcIj4ke3QobGFuZywgJ3N0YXJ0TWF0Y2gnKX08L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9kaXY+XG4gICAgICA8L2Rpdj5cbiAgICBgO1xuXG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1zZXR1cC1iYWNrJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgdGhpcy5lbmdpbmUuc2V0U2NyZWVuKCd0aXRsZScpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5tb2RhbENvbnRhaW5lci5xdWVyeVNlbGVjdG9yQWxsPEhUTUxFbGVtZW50PignLnRlYW0tY2FyZCcpLmZvckVhY2goKGVsKSA9PiB7XG4gICAgICBlbC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgICBjb25zdCBzaWRlID0gZWwuZGF0YXNldC5zaWRlO1xuICAgICAgICBjb25zdCBpZCA9IGVsLmRhdGFzZXQudGVhbSE7XG4gICAgICAgIGlmIChzaWRlID09PSAnaG9tZScpIHtcbiAgICAgICAgICB0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzLmhvbWVUZWFtSWQgPSBpZDtcbiAgICAgICAgICB0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzLmN1c3RvbUhvbWVQcmltYXJ5ID0gbnVsbDtcbiAgICAgICAgICB0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzLmN1c3RvbUhvbWVTZWNvbmRhcnkgPSBudWxsO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIHRoaXMuZW5naW5lLm1hdGNoU2V0dGluZ3MuYXdheVRlYW1JZCA9IGlkO1xuICAgICAgICB9XG4gICAgICAgIHRoaXMucmVuZGVyVGVhbVNlbGVjdCgpO1xuICAgICAgfSk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1vZGFsQ29udGFpbmVyLnF1ZXJ5U2VsZWN0b3JBbGw8SFRNTEVsZW1lbnQ+KCcuY29sb3ItZG90JykuZm9yRWFjaCgoZWwpID0+IHtcbiAgICAgIGVsLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgICB0aGlzLmNsaWNrU2Z4KCk7XG4gICAgICAgIGNvbnN0IHBhcnQgPSBlbC5kYXRhc2V0LmNwYXJ0O1xuICAgICAgICBjb25zdCBjb2wgPSBlbC5kYXRhc2V0LmNvbG9yITtcbiAgICAgICAgaWYgKHBhcnQgPT09ICdwcmltYXJ5JykgdGhpcy5lbmdpbmUubWF0Y2hTZXR0aW5ncy5jdXN0b21Ib21lUHJpbWFyeSA9IGNvbDtcbiAgICAgICAgZWxzZSB0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzLmN1c3RvbUhvbWVTZWNvbmRhcnkgPSBjb2w7XG4gICAgICAgIHRoaXMucmVuZGVyVGVhbVNlbGVjdCgpO1xuICAgICAgfSk7XG4gICAgfSk7XG5cbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXJlc2V0LWNvbG9ycycpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2xpY2tTZngoKTtcbiAgICAgIHRoaXMuZW5naW5lLm1hdGNoU2V0dGluZ3MuY3VzdG9tSG9tZVByaW1hcnkgPSBudWxsO1xuICAgICAgdGhpcy5lbmdpbmUubWF0Y2hTZXR0aW5ncy5jdXN0b21Ib21lU2Vjb25kYXJ5ID0gbnVsbDtcbiAgICAgIHRoaXMucmVuZGVyVGVhbVNlbGVjdCgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5tb2RhbENvbnRhaW5lci5xdWVyeVNlbGVjdG9yQWxsPEhUTUxFbGVtZW50PignW2RhdGEtZHVyXScpLmZvckVhY2goKGVsKSA9PiB7XG4gICAgICBlbC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgICB0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzLmR1cmF0aW9uU2Vjb25kcyA9IE51bWJlcihlbC5kYXRhc2V0LmR1cik7XG4gICAgICAgIHRoaXMucmVuZGVyVGVhbVNlbGVjdCgpO1xuICAgICAgfSk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1vZGFsQ29udGFpbmVyLnF1ZXJ5U2VsZWN0b3JBbGw8SFRNTEVsZW1lbnQ+KCdbZGF0YS1kaWZmXScpLmZvckVhY2goKGVsKSA9PiB7XG4gICAgICBlbC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgICB0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzLmRpZmZpY3VsdHkgPSBlbC5kYXRhc2V0LmRpZmYgYXMgRGlmZmljdWx0eTtcbiAgICAgICAgdGhpcy5yZW5kZXJUZWFtU2VsZWN0KCk7XG4gICAgICB9KTtcbiAgICB9KTtcblxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4ta2lja29mZicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2xpY2tTZngoKTtcbiAgICAgIHRoaXMuZW5naW5lLnN0YXJ0TWF0Y2goJ3F1aWNrJyk7XG4gICAgfSk7XG4gIH1cblxuICBwcml2YXRlIHJlbmRlclRvdXJuYW1lbnQoKTogdm9pZCB7XG4gICAgY29uc3QgbGFuZyA9IHRoaXMuZW5naW5lLnVzZXJTZXR0aW5ncy5sYW5ndWFnZTtcbiAgICBjb25zdCB0ciA9IHRoaXMuZW5naW5lLnRvdXJuYW1lbnQ7XG4gICAgaWYgKCF0cikgcmV0dXJuO1xuXG4gICAgY29uc3QgdGVhbUxhYmVsID0gKGlkOiBzdHJpbmcpID0+IHtcbiAgICAgIGNvbnN0IHRtID0gZ2V0VGVhbUJ5SWQoaWQpO1xuICAgICAgcmV0dXJuIGxhbmcgPT09ICdmYScgPyB0bS5uYW1lRmEgOiB0bS5uYW1lO1xuICAgIH07XG5cbiAgICBjb25zdCByZW5kZXJNYXRjaEJveCA9IChtOiB7XG4gICAgICBob21lVGVhbUlkOiBzdHJpbmc7XG4gICAgICBhd2F5VGVhbUlkOiBzdHJpbmc7XG4gICAgICBob21lU2NvcmU6IG51bWJlciB8IG51bGw7XG4gICAgICBhd2F5U2NvcmU6IG51bWJlciB8IG51bGw7XG4gICAgfSkgPT4gYFxuICAgICAgPGRpdiBjbGFzcz1cImJyYWNrZXQtbWF0Y2hcIj5cbiAgICAgICAgPGRpdiBjbGFzcz1cImJyYWNrZXQtcm93XCI+XG4gICAgICAgICAgPHNwYW4+JHt0ZWFtTGFiZWwobS5ob21lVGVhbUlkKX08L3NwYW4+XG4gICAgICAgICAgPHNwYW4+JHttLmhvbWVTY29yZSA/PyAnLSd9PC9zcGFuPlxuICAgICAgICA8L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cImJyYWNrZXQtcm93XCI+XG4gICAgICAgICAgPHNwYW4+JHt0ZWFtTGFiZWwobS5hd2F5VGVhbUlkKX08L3NwYW4+XG4gICAgICAgICAgPHNwYW4+JHttLmF3YXlTY29yZSA/PyAnLSd9PC9zcGFuPlxuICAgICAgICA8L2Rpdj5cbiAgICAgIDwvZGl2PlxuICAgIGA7XG5cbiAgICBjb25zdCBpc0RvbmUgPSB0ci5yb3VuZCA9PT0gMjtcbiAgICBjb25zdCBpc0NoYW1wID0gaXNEb25lICYmIHRyLmNoYW1waW9uSWQgPT09IHRyLnBsYXllclRlYW1JZDtcblxuICAgIHRoaXMubW9kYWxDb250YWluZXIuaW5uZXJIVE1MID0gYFxuICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLWJhY2tkcm9wXCI+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJueC1wYW5lbCBtb2RhbC1jYXJkXCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLWhlYWRlclwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLXRpdGxlXCI+JHt0KGxhbmcsICd0b3VybmFtZW50VGl0bGUnKX08L2Rpdj5cbiAgICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJueC1idG4gbngtYnRuLXNtXCIgaWQ9XCJidG4tdHItYmFja1wiPiR7dChsYW5nLCAnbWFpbk1lbnUnKX08L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cblxuICAgICAgICAgICR7XG4gICAgICAgICAgICBpc0RvbmVcbiAgICAgICAgICAgICAgPyBgPGRpdiBzdHlsZT1cInRleHQtYWxpZ246Y2VudGVyO2ZvbnQtc2l6ZToyMnB4O2ZvbnQtd2VpZ2h0OjcwMDtjb2xvcjoke2lzQ2hhbXAgPyAnIzEwYjk4MScgOiAnI2Y0M2Y1ZSd9XCI+XG4gICAgICAgICAgICAgICAgICAke2lzQ2hhbXAgPyBgXHVEODNDXHVERkM2ICR7dChsYW5nLCAnY2hhbXBpb24nKX1gIDogdChsYW5nLCAnZWxpbWluYXRlZCcpfVxuICAgICAgICAgICAgICAgIDwvZGl2PmBcbiAgICAgICAgICAgICAgOiAnJ1xuICAgICAgICAgIH1cblxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJicmFja2V0LWdyaWRcIj5cbiAgICAgICAgICAgIDxkaXYgc3R5bGU9XCJkaXNwbGF5OmZsZXg7ZmxleC1kaXJlY3Rpb246Y29sdW1uO2dhcDoxMnB4XCI+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZWN0aW9uLWxhYmVsXCI+JHt0KGxhbmcsICdzZW1pZmluYWxzJyl9PC9kaXY+XG4gICAgICAgICAgICAgICR7cmVuZGVyTWF0Y2hCb3godHIuc2VtaXNbMF0pfVxuICAgICAgICAgICAgICAke3JlbmRlck1hdGNoQm94KHRyLnNlbWlzWzFdKX1cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgPGRpdj5cbiAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cInNlY3Rpb24tbGFiZWxcIj4ke3QobGFuZywgJ2ZpbmFsUm91bmQnKX08L2Rpdj5cbiAgICAgICAgICAgICAgJHtcbiAgICAgICAgICAgICAgICB0ci5maW5hbFxuICAgICAgICAgICAgICAgICAgPyByZW5kZXJNYXRjaEJveCh0ci5maW5hbClcbiAgICAgICAgICAgICAgICAgIDogYDxkaXYgY2xhc3M9XCJicmFja2V0LW1hdGNoXCI+PGRpdiBjbGFzcz1cImJyYWNrZXQtcm93XCI+PHNwYW4+VEJEPC9zcGFuPjxzcGFuPi08L3NwYW4+PC9kaXY+PGRpdiBjbGFzcz1cImJyYWNrZXQtcm93XCI+PHNwYW4+VEJEPC9zcGFuPjxzcGFuPi08L3NwYW4+PC9kaXY+PC9kaXY+YFxuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8L2Rpdj5cblxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC1hY3Rpb25zXCI+XG4gICAgICAgICAgICAke1xuICAgICAgICAgICAgICBpc0RvbmVcbiAgICAgICAgICAgICAgICA/IGA8YnV0dG9uIGNsYXNzPVwibngtYnRuIG54LWJ0bi1wcmltYXJ5XCIgaWQ9XCJidG4tdHItbmV3XCI+JHt0KGxhbmcsICduZXdUb3VybmFtZW50Jyl9PC9idXR0b24+YFxuICAgICAgICAgICAgICAgIDogYDxidXR0b24gY2xhc3M9XCJueC1idG4gbngtYnRuLXByaW1hcnlcIiBpZD1cImJ0bi10ci1wbGF5XCI+JHt0KGxhbmcsICdzdGFydE1hdGNoJyl9PC9idXR0b24+YFxuICAgICAgICAgICAgfVxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgIDwvZGl2PlxuICAgIGA7XG5cbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXRyLWJhY2snKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmNsaWNrU2Z4KCk7XG4gICAgICB0aGlzLmVuZ2luZS5zZXRTY3JlZW4oJ3RpdGxlJyk7XG4gICAgfSk7XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi10ci1wbGF5Jyk/LmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgdGhpcy5lbmdpbmUucGxheU5leHRUb3VybmFtZW50TWF0Y2goKTtcbiAgICB9KTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXRyLW5ldycpPy5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2xpY2tTZngoKTtcbiAgICAgIHRoaXMuZW5naW5lLnN0YXJ0TmV3VG91cm5hbWVudCh0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzLmhvbWVUZWFtSWQpO1xuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJQYXVzZU1vZGFsKCk6IHZvaWQge1xuICAgIGNvbnN0IGxhbmcgPSB0aGlzLmVuZ2luZS51c2VyU2V0dGluZ3MubGFuZ3VhZ2U7XG4gICAgdGhpcy5tb2RhbENvbnRhaW5lci5pbm5lckhUTUwgPSBgXG4gICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtYmFja2Ryb3BcIj5cbiAgICAgICAgPGRpdiBjbGFzcz1cIm54LXBhbmVsIG1vZGFsLWNhcmQgbW9kYWwtY2FyZC1zbVwiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC1oZWFkZXJcIj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC10aXRsZVwiPiR7dChsYW5nLCAncGF1c2VkJyl9PC9kaXY+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPGRpdiBzdHlsZT1cImRpc3BsYXk6ZmxleDtmbGV4LWRpcmVjdGlvbjpjb2x1bW47Z2FwOjEwcHhcIj5cbiAgICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJueC1idG4gbngtYnRuLXByaW1hcnlcIiBpZD1cImJ0bi1wYXVzZS1yZXN1bWVcIj4ke3QobGFuZywgJ3Jlc3VtZScpfTwvYnV0dG9uPlxuICAgICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cIm54LWJ0blwiIGlkPVwiYnRuLXBhdXNlLXJlc3RhcnRcIj4ke3QobGFuZywgJ3Jlc3RhcnQnKX08L2J1dHRvbj5cbiAgICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJueC1idG5cIiBpZD1cImJ0bi1wYXVzZS1zZXR0aW5nc1wiPiR7dChsYW5nLCAnc2V0dGluZ3MnKX08L2J1dHRvbj5cbiAgICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJueC1idG5cIiBpZD1cImJ0bi1wYXVzZS1tZW51XCI+JHt0KGxhbmcsICdtYWluTWVudScpfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgIDwvZGl2PlxuICAgIGA7XG5cbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXBhdXNlLXJlc3VtZScpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2xpY2tTZngoKTtcbiAgICAgIHRoaXMuZW5naW5lLnJlc3VtZSgpO1xuICAgIH0pO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcGF1c2UtcmVzdGFydCcpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2xpY2tTZngoKTtcbiAgICAgIHRoaXMuZW5naW5lLnJlc3RhcnRNYXRjaCgpO1xuICAgIH0pO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcGF1c2Utc2V0dGluZ3MnKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmNsaWNrU2Z4KCk7XG4gICAgICB0aGlzLmVuZ2luZS5zZXRTY3JlZW4oJ3NldHRpbmdzJyk7XG4gICAgfSk7XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1wYXVzZS1tZW51JykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgdGhpcy5lbmdpbmUuc2V0U2NyZWVuKCd0aXRsZScpO1xuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJSZXN1bHRzTW9kYWwoKTogdm9pZCB7XG4gICAgY29uc3QgbGFuZyA9IHRoaXMuZW5naW5lLnVzZXJTZXR0aW5ncy5sYW5ndWFnZTtcbiAgICBjb25zdCBzID0gdGhpcy5lbmdpbmUuc3RhdHM7XG4gICAgY29uc3QgaG9tZSA9IGdldFRlYW1CeUlkKHRoaXMuZW5naW5lLm1hdGNoU2V0dGluZ3MuaG9tZVRlYW1JZCk7XG4gICAgY29uc3QgYXdheSA9IGdldFRlYW1CeUlkKHRoaXMuZW5naW5lLm1hdGNoU2V0dGluZ3MuYXdheVRlYW1JZCk7XG4gICAgY29uc3QgdG90YWxQb3NzID0gTWF0aC5tYXgoMC4wMSwgcy5ob21lUG9zc2Vzc2lvblRpbWUgKyBzLmF3YXlQb3NzZXNzaW9uVGltZSk7XG4gICAgY29uc3QgaG9tZVBvc3MgPSBNYXRoLnJvdW5kKChzLmhvbWVQb3NzZXNzaW9uVGltZSAvIHRvdGFsUG9zcykgKiAxMDApO1xuICAgIGNvbnN0IGF3YXlQb3NzID0gMTAwIC0gaG9tZVBvc3M7XG5cbiAgICBjb25zdCBoZWFkbGluZSA9XG4gICAgICBzLmhvbWVHb2FscyA+IHMuYXdheUdvYWxzXG4gICAgICAgID8gdChsYW5nLCAndmljdG9yeScpXG4gICAgICAgIDogcy5ob21lR29hbHMgPCBzLmF3YXlHb2Fsc1xuICAgICAgICAgID8gdChsYW5nLCAnZGVmZWF0JylcbiAgICAgICAgICA6IHQobGFuZywgJ2RyYXcnKTtcbiAgICBjb25zdCBoZWFkQ29sb3IgPVxuICAgICAgcy5ob21lR29hbHMgPiBzLmF3YXlHb2FscyA/ICcjMTBiOTgxJyA6IHMuaG9tZUdvYWxzIDwgcy5hd2F5R29hbHMgPyAnI2Y0M2Y1ZScgOiAnI2Y1OWUwYic7XG5cbiAgICBjb25zdCBpc1RvdXJuYW1lbnQgPSB0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzLm1vZGUgPT09ICd0b3VybmFtZW50JztcblxuICAgIHRoaXMubW9kYWxDb250YWluZXIuaW5uZXJIVE1MID0gYFxuICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLWJhY2tkcm9wXCI+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJueC1wYW5lbCBtb2RhbC1jYXJkIG1vZGFsLWNhcmQtc21cIj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtaGVhZGVyXCI+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtdGl0bGVcIj4ke3QobGFuZywgJ21hdGNoUmVzdWx0cycpfTwvZGl2PlxuICAgICAgICAgICAgPGRpdiBzdHlsZT1cImZvbnQtd2VpZ2h0OjcwMDtjb2xvcjoke2hlYWRDb2xvcn07bGV0dGVyLXNwYWNpbmc6MC4wOGVtXCI+JHtoZWFkbGluZX08L2Rpdj5cbiAgICAgICAgICA8L2Rpdj5cblxuICAgICAgICAgIDxkaXYgc3R5bGU9XCJkaXNwbGF5OmZsZXg7anVzdGlmeS1jb250ZW50OnNwYWNlLWFyb3VuZDthbGlnbi1pdGVtczpjZW50ZXI7cGFkZGluZzo4cHggMDtmb250LXNpemU6MjZweDtmb250LXdlaWdodDo3MDBcIj5cbiAgICAgICAgICAgIDxzcGFuPiR7aG9tZS5zaG9ydE5hbWV9PC9zcGFuPlxuICAgICAgICAgICAgPHNwYW4gc3R5bGU9XCJjb2xvcjp2YXIoLS1hY2NlbnQtcmVkKVwiPiR7cy5ob21lR29hbHN9IFx1MjAxNCAke3MuYXdheUdvYWxzfTwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuPiR7YXdheS5zaG9ydE5hbWV9PC9zcGFuPlxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cInN0YXRzLXRhYmxlXCI+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwic3RhdC1yb3dcIj48c3Bhbj4ke3MuaG9tZVNob3RzfTwvc3Bhbj48c3BhbiBjbGFzcz1cInN0YXQtbGFiZWxcIj4ke3QobGFuZywgJ3Nob3RzJyl9PC9zcGFuPjxzcGFuPiR7cy5hd2F5U2hvdHN9PC9zcGFuPjwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInN0YXQtcm93XCI+PHNwYW4+JHtzLmhvbWVQYXNzZXN9PC9zcGFuPjxzcGFuIGNsYXNzPVwic3RhdC1sYWJlbFwiPiR7dChsYW5nLCAncGFzc2VzJyl9PC9zcGFuPjxzcGFuPiR7cy5hd2F5UGFzc2VzfTwvc3Bhbj48L2Rpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzdGF0LXJvd1wiPjxzcGFuPiR7cy5ob21lVGFja2xlc308L3NwYW4+PHNwYW4gY2xhc3M9XCJzdGF0LWxhYmVsXCI+JHt0KGxhbmcsICd0YWNrbGVzJyl9PC9zcGFuPjxzcGFuPiR7cy5hd2F5VGFja2xlc308L3NwYW4+PC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwic3RhdC1yb3dcIj48c3Bhbj4ke2hvbWVQb3NzfSU8L3NwYW4+PHNwYW4gY2xhc3M9XCJzdGF0LWxhYmVsXCI+JHt0KGxhbmcsICdwb3NzZXNzaW9uJyl9PC9zcGFuPjxzcGFuPiR7YXdheVBvc3N9JTwvc3Bhbj48L2Rpdj5cbiAgICAgICAgICA8L2Rpdj5cblxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC1hY3Rpb25zXCI+XG4gICAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwibngtYnRuXCIgaWQ9XCJidG4tcmVzLW1lbnVcIj4ke3QobGFuZywgJ21haW5NZW51Jyl9PC9idXR0b24+XG4gICAgICAgICAgICAke1xuICAgICAgICAgICAgICBpc1RvdXJuYW1lbnRcbiAgICAgICAgICAgICAgICA/IGA8YnV0dG9uIGNsYXNzPVwibngtYnRuIG54LWJ0bi1wcmltYXJ5XCIgaWQ9XCJidG4tcmVzLXRyXCI+JHt0KGxhbmcsICduZXh0TWF0Y2gnKX08L2J1dHRvbj5gXG4gICAgICAgICAgICAgICAgOiBgPGJ1dHRvbiBjbGFzcz1cIm54LWJ0biBueC1idG4tcHJpbWFyeVwiIGlkPVwiYnRuLXJlcy1yZW1hdGNoXCI+JHt0KGxhbmcsICdyZW1hdGNoJyl9PC9idXR0b24+YFxuICAgICAgICAgICAgfVxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgIDwvZGl2PlxuICAgIGA7XG5cbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXJlcy1tZW51JykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgdGhpcy5lbmdpbmUuc2V0U2NyZWVuKCd0aXRsZScpO1xuICAgIH0pO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcmVzLXJlbWF0Y2gnKT8uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmNsaWNrU2Z4KCk7XG4gICAgICB0aGlzLmVuZ2luZS5yZXN0YXJ0TWF0Y2goKTtcbiAgICB9KTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXJlcy10cicpPy5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2xpY2tTZngoKTtcbiAgICAgIHRoaXMuZW5naW5lLnNldFNjcmVlbigndG91cm5hbWVudCcpO1xuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJTZXR0aW5nc01vZGFsKCk6IHZvaWQge1xuICAgIGNvbnN0IGxhbmcgPSB0aGlzLmVuZ2luZS51c2VyU2V0dGluZ3MubGFuZ3VhZ2U7XG4gICAgY29uc3QgdXMgPSB0aGlzLmVuZ2luZS51c2VyU2V0dGluZ3M7XG5cbiAgICB0aGlzLm1vZGFsQ29udGFpbmVyLmlubmVySFRNTCA9IGBcbiAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC1iYWNrZHJvcFwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwibngtcGFuZWwgbW9kYWwtY2FyZFwiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC1oZWFkZXJcIj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC10aXRsZVwiPiR7dChsYW5nLCAnc2V0dGluZ3NUaXRsZScpfTwvZGl2PlxuICAgICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cIm54LWJ0biBueC1idG4tc21cIiBpZD1cImJ0bi1zZXQtYmFja1wiPiR7dChsYW5nLCAnYmFjaycpfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cInNldHVwLWdyaWRcIj5cbiAgICAgICAgICAgIDxkaXYgc3R5bGU9XCJkaXNwbGF5OmZsZXg7ZmxleC1kaXJlY3Rpb246Y29sdW1uO2dhcDoxNHB4XCI+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5ncy1yb3dcIj5cbiAgICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwic2VjdGlvbi1sYWJlbFwiPiR7dChsYW5nLCAnZ3JhcGhpY3NRdWFsaXR5Jyl9PC9kaXY+XG4gICAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cInBpbGwtZ3JvdXBcIj5cbiAgICAgICAgICAgICAgICAgICR7KFsnbG93JywgJ21lZGl1bScsICdoaWdoJ10gYXMgR3JhcGhpY3NRdWFsaXR5W10pXG4gICAgICAgICAgICAgICAgICAgIC5tYXAoXG4gICAgICAgICAgICAgICAgICAgICAgKHEpID0+XG4gICAgICAgICAgICAgICAgICAgICAgICBgPGJ1dHRvbiBjbGFzcz1cInBpbGwtYnRuICR7dXMuZ3JhcGhpY3MgPT09IHEgPyAnYWN0aXZlJyA6ICcnfVwiIGRhdGEtZ2Z4PVwiJHtxfVwiPiR7dChsYW5nLCBxKX08L2J1dHRvbj5gXG4gICAgICAgICAgICAgICAgICAgIClcbiAgICAgICAgICAgICAgICAgICAgLmpvaW4oJycpfVxuICAgICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgICA8L2Rpdj5cblxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwic2V0dGluZ3Mtcm93XCI+XG4gICAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cInNlY3Rpb24tbGFiZWxcIj4ke3QobGFuZywgJ2xhbmd1YWdlTGFiZWwnKX08L2Rpdj5cbiAgICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwicGlsbC1ncm91cFwiPlxuICAgICAgICAgICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cInBpbGwtYnRuICR7dXMubGFuZ3VhZ2UgPT09ICdlbicgPyAnYWN0aXZlJyA6ICcnfVwiIGRhdGEtbGFuZz1cImVuXCI+RU5HTElTSDwvYnV0dG9uPlxuICAgICAgICAgICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cInBpbGwtYnRuICR7dXMubGFuZ3VhZ2UgPT09ICdmYScgPyAnYWN0aXZlJyA6ICcnfVwiIGRhdGEtbGFuZz1cImZhXCI+XHUwNjQxXHUwNjI3XHUwNjMxXHUwNjMzXHUwNkNDPC9idXR0b24+XG4gICAgICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgPC9kaXY+XG5cbiAgICAgICAgICAgIDxkaXYgc3R5bGU9XCJkaXNwbGF5OmZsZXg7ZmxleC1kaXJlY3Rpb246Y29sdW1uO2dhcDoxNHB4XCI+XG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5ncy1yb3dcIj5cbiAgICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwic2VjdGlvbi1sYWJlbFwiPiR7dChsYW5nLCAnbXVzaWNWb2x1bWUnKX0gKCR7TWF0aC5yb3VuZCh1cy5tdXNpY1ZvbHVtZSAqIDEwMCl9JSk8L2Rpdj5cbiAgICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9XCJyYW5nZS1pbnB1dFwiIGlkPVwicm5nLW11c2ljXCIgdHlwZT1cInJhbmdlXCIgbWluPVwiMFwiIG1heD1cIjEwMFwiIHZhbHVlPVwiJHtNYXRoLnJvdW5kKHVzLm11c2ljVm9sdW1lICogMTAwKX1cIiAvPlxuICAgICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cInNldHRpbmdzLXJvd1wiPlxuICAgICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZWN0aW9uLWxhYmVsXCI+JHt0KGxhbmcsICdzZnhWb2x1bWUnKX0gKCR7TWF0aC5yb3VuZCh1cy5zZnhWb2x1bWUgKiAxMDApfSUpPC9kaXY+XG4gICAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPVwicmFuZ2UtaW5wdXRcIiBpZD1cInJuZy1zZnhcIiB0eXBlPVwicmFuZ2VcIiBtaW49XCIwXCIgbWF4PVwiMTAwXCIgdmFsdWU9XCIke01hdGgucm91bmQodXMuc2Z4Vm9sdW1lICogMTAwKX1cIiAvPlxuICAgICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgPGRpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZWN0aW9uLWxhYmVsXCI+JHt0KGxhbmcsICdjb250cm9sc1RpdGxlJyl9PC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwiY29udHJvbHMtbGlzdFwiPlxuICAgICAgICAgICAgICA8ZGl2PiR7dChsYW5nLCAnY3RybE1vdmUnKX08L2Rpdj5cbiAgICAgICAgICAgICAgPGRpdj4ke3QobGFuZywgJ2N0cmxTaG9vdCcpfTwvZGl2PlxuICAgICAgICAgICAgICA8ZGl2PiR7dChsYW5nLCAnY3RybFBhc3MnKX08L2Rpdj5cbiAgICAgICAgICAgICAgPGRpdj4ke3QobGFuZywgJ2N0cmxTcHJpbnQnKX08L2Rpdj5cbiAgICAgICAgICAgICAgPGRpdj4ke3QobGFuZywgJ2N0cmxTd2l0Y2gnKX08L2Rpdj5cbiAgICAgICAgICAgICAgPGRpdj4ke3QobGFuZywgJ2N0cmxQYXVzZScpfTwvZGl2PlxuICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgIDwvZGl2PlxuICAgICAgPC9kaXY+XG4gICAgYDtcblxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tc2V0LWJhY2snKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLmNsaWNrU2Z4KCk7XG4gICAgICB0aGlzLmVuZ2luZS5zZXRTY3JlZW4odGhpcy5lbmdpbmUucHJldmlvdXNTY3JlZW4pO1xuICAgIH0pO1xuXG4gICAgdGhpcy5tb2RhbENvbnRhaW5lci5xdWVyeVNlbGVjdG9yQWxsPEhUTUxFbGVtZW50PignW2RhdGEtZ2Z4XScpLmZvckVhY2goKGVsKSA9PiB7XG4gICAgICBlbC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgdGhpcy5jbGlja1NmeCgpO1xuICAgICAgICB0aGlzLmVuZ2luZS5zZXRHcmFwaGljc1F1YWxpdHkoZWwuZGF0YXNldC5nZnggYXMgR3JhcGhpY3NRdWFsaXR5KTtcbiAgICAgICAgdGhpcy5yZW5kZXJTZXR0aW5nc01vZGFsKCk7XG4gICAgICB9KTtcbiAgICB9KTtcblxuICAgIHRoaXMubW9kYWxDb250YWluZXIucXVlcnlTZWxlY3RvckFsbDxIVE1MRWxlbWVudD4oJ1tkYXRhLWxhbmddJykuZm9yRWFjaCgoZWwpID0+IHtcbiAgICAgIGVsLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgICB0aGlzLmNsaWNrU2Z4KCk7XG4gICAgICAgIHRoaXMuZW5naW5lLnNldExhbmd1YWdlKGVsLmRhdGFzZXQubGFuZyBhcyAnZW4nIHwgJ2ZhJyk7XG4gICAgICAgIHRoaXMucmVuZGVyU2V0dGluZ3NNb2RhbCgpO1xuICAgICAgfSk7XG4gICAgfSk7XG5cbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgncm5nLW11c2ljJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2lucHV0JywgKGUpID0+IHtcbiAgICAgIGNvbnN0IHZhbCA9IE51bWJlcigoZS50YXJnZXQgYXMgSFRNTElucHV0RWxlbWVudCkudmFsdWUpIC8gMTAwO1xuICAgICAgdGhpcy5lbmdpbmUudXNlclNldHRpbmdzLm11c2ljVm9sdW1lID0gdmFsO1xuICAgICAgdGhpcy5lbmdpbmUuYXBwbHlVc2VyU2V0dGluZ3ModHJ1ZSk7XG4gICAgfSk7XG5cbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgncm5nLXNmeCcpIS5hZGRFdmVudExpc3RlbmVyKCdpbnB1dCcsIChlKSA9PiB7XG4gICAgICBjb25zdCB2YWwgPSBOdW1iZXIoKGUudGFyZ2V0IGFzIEhUTUxJbnB1dEVsZW1lbnQpLnZhbHVlKSAvIDEwMDtcbiAgICAgIHRoaXMuZW5naW5lLnVzZXJTZXR0aW5ncy5zZnhWb2x1bWUgPSB2YWw7XG4gICAgICB0aGlzLmVuZ2luZS5hcHBseVVzZXJTZXR0aW5ncyh0cnVlKTtcbiAgICB9KTtcbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGVIdWQoKTogdm9pZCB7XG4gICAgY29uc3QgbXMgPSB0aGlzLmVuZ2luZS5tYXRjaFNldHRpbmdzO1xuICAgIGNvbnN0IGhvbWUgPSBnZXRUZWFtQnlJZChtcy5ob21lVGVhbUlkKTtcbiAgICBjb25zdCBhd2F5ID0gZ2V0VGVhbUJ5SWQobXMuYXdheVRlYW1JZCk7XG4gICAgY29uc3QgbGFuZyA9IHRoaXMuZW5naW5lLnVzZXJTZXR0aW5ncy5sYW5ndWFnZTtcblxuICAgIHRoaXMuc2JIb21lQ29sb3Iuc3R5bGUuYmFja2dyb3VuZCA9IG1zLmN1c3RvbUhvbWVQcmltYXJ5ID8/IGhvbWUucHJpbWFyeUNvbG9yO1xuICAgIHRoaXMuc2JBd2F5Q29sb3Iuc3R5bGUuYmFja2dyb3VuZCA9IGF3YXkucHJpbWFyeUNvbG9yO1xuICAgIHRoaXMuc2JIb21lTmFtZS50ZXh0Q29udGVudCA9IGhvbWUuc2hvcnROYW1lO1xuICAgIHRoaXMuc2JBd2F5TmFtZS50ZXh0Q29udGVudCA9IG1zLm1vZGUgPT09ICd0cmFpbmluZycgPyB0KGxhbmcsICd0cmFpbmluZycpIDogYXdheS5zaG9ydE5hbWU7XG4gICAgdGhpcy5zYkhvbWVTY29yZS50ZXh0Q29udGVudCA9IFN0cmluZyh0aGlzLmVuZ2luZS5zdGF0cy5ob21lR29hbHMpO1xuICAgIHRoaXMuc2JBd2F5U2NvcmUudGV4dENvbnRlbnQgPSBTdHJpbmcodGhpcy5lbmdpbmUuc3RhdHMuYXdheUdvYWxzKTtcblxuICAgIGlmIChtcy5tb2RlID09PSAndHJhaW5pbmcnKSB7XG4gICAgICB0aGlzLnNiQ2xvY2sudGV4dENvbnRlbnQgPSAnXHUyMjFFJztcbiAgICB9IGVsc2Uge1xuICAgICAgY29uc3Qgc2VjID0gTWF0aC5jZWlsKHRoaXMuZW5naW5lLnRpbWVSZW1haW5pbmcpO1xuICAgICAgY29uc3QgbSA9IE1hdGguZmxvb3Ioc2VjIC8gNjApO1xuICAgICAgY29uc3QgciA9IHNlYyAlIDYwO1xuICAgICAgdGhpcy5zYkNsb2NrLnRleHRDb250ZW50ID0gYCR7U3RyaW5nKG0pLnBhZFN0YXJ0KDIsICcwJyl9OiR7U3RyaW5nKHIpLnBhZFN0YXJ0KDIsICcwJyl9YDtcbiAgICB9XG5cbiAgICBjb25zdCBjb250cm9sbGVkID0gdGhpcy5lbmdpbmUucGxheWVycy5maW5kKChwKSA9PiBwLmlzQ29udHJvbGxlZCk7XG4gICAgaWYgKGNvbnRyb2xsZWQpIHtcbiAgICAgIHRoaXMucGxheWVyTmFtZUVsLnRleHRDb250ZW50ID0gY29udHJvbGxlZC5uYW1lO1xuICAgICAgdGhpcy5wbGF5ZXJOdW1FbC50ZXh0Q29udGVudCA9IGAjJHtjb250cm9sbGVkLm51bWJlcn1gO1xuICAgICAgdGhpcy5zdGFtaW5hRmlsbEVsLnN0eWxlLndpZHRoID0gYCR7TWF0aC5yb3VuZChjb250cm9sbGVkLnN0YW1pbmEpfSVgO1xuICAgICAgY29uc3Qgc2hvd1Bvd2VyID0gY29udHJvbGxlZC5zaG9vdENoYXJnZSA+IDAuMDI7XG4gICAgICB0aGlzLnBvd2VyVHJhY2tFbC5jbGFzc0xpc3QudG9nZ2xlKCdoaWRkZW4nLCAhc2hvd1Bvd2VyKTtcbiAgICAgIGlmIChzaG93UG93ZXIpIHtcbiAgICAgICAgdGhpcy5wb3dlckZpbGxFbC5zdHlsZS53aWR0aCA9IGAke01hdGgucm91bmQoY29udHJvbGxlZC5zaG9vdENoYXJnZSAqIDEwMCl9JWA7XG4gICAgICB9XG4gICAgfVxuICB9XG59XG4iLCAiaW1wb3J0IHsgQXVkaW9Db250cm9sbGVyIH0gZnJvbSAnLi9hdWRpby9BdWRpb0NvbnRyb2xsZXInO1xuaW1wb3J0IHsgTWF0Y2hFbmdpbmUgfSBmcm9tICcuL2NvcmUvTWF0Y2hFbmdpbmUnO1xuaW1wb3J0IHsgSW5wdXRNYW5hZ2VyIH0gZnJvbSAnLi9pbnB1dC9JbnB1dE1hbmFnZXInO1xuaW1wb3J0IHsgQXJlbmFSZW5kZXJlciB9IGZyb20gJy4vcmVuZGVyaW5nL0FyZW5hUmVuZGVyZXInO1xuaW1wb3J0IHsgVUlNYW5hZ2VyIH0gZnJvbSAnLi91aS9VSU1hbmFnZXInO1xuXG5hc3luYyBmdW5jdGlvbiBib290c3RyYXAoKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IGNhbnZhcyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnYW1lLWNhbnZhcycpIGFzIEhUTUxDYW52YXNFbGVtZW50O1xuICBjb25zdCBnYXRlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2xvYWRpbmctZ2F0ZScpIGFzIEhUTUxFbGVtZW50O1xuXG4gIGNvbnN0IHJlbmRlcmVyID0gbmV3IEFyZW5hUmVuZGVyZXIoY2FudmFzKTtcbiAgY29uc3QgaW5wdXQgPSBuZXcgSW5wdXRNYW5hZ2VyKCk7XG4gIGNvbnN0IGF1ZGlvID0gbmV3IEF1ZGlvQ29udHJvbGxlcigpO1xuXG4gIGxldCB1aTogVUlNYW5hZ2VyIHwgbnVsbCA9IG51bGw7XG5cbiAgY29uc3QgZW5naW5lID0gbmV3IE1hdGNoRW5naW5lKHJlbmRlcmVyLCBpbnB1dCwgYXVkaW8sIHtcbiAgICBvblNjcmVlbkNoYW5nZTogKHNjcmVlbikgPT4gdWk/Lm9uU2NyZWVuQ2hhbmdlKHNjcmVlbiksXG4gICAgb25IdWRUaWNrOiAoKSA9PiB1aT8udXBkYXRlSHVkKCksXG4gICAgb25Hb2FsU2NvcmVkOiAoc2lkZSwgc2NvcmVyKSA9PiB1aT8ub25Hb2FsU2NvcmVkKHNpZGUsIHNjb3JlciksXG4gICAgb25TZXR0aW5nc0NoYW5nZWQ6ICgpID0+IHVpPy5yZW5kZXJBbGwoKSxcbiAgICBvblBoYXNlQ2hhbmdlOiAocGhhc2UpID0+IHVpPy5vblBoYXNlQ2hhbmdlKHBoYXNlKSxcbiAgfSk7XG5cbiAgLy8gQXdhaXQgbG9jYWwgZm9udHMgYmVmb3JlIHBhaW50aW5nIGNhbnZhcyB0ZXh0dXJlcy9VSVxuICBpZiAoZG9jdW1lbnQuZm9udHM/LnJlYWR5KSB7XG4gICAgYXdhaXQgZG9jdW1lbnQuZm9udHMucmVhZHkuY2F0Y2goKCkgPT4ge30pO1xuICB9XG5cbiAgdWkgPSBuZXcgVUlNYW5hZ2VyKGVuZ2luZSk7XG5cbiAgYXdhaXQgZW5naW5lLmluaXQoKTtcblxuICBnYXRlLmRhdGFzZXQuZ2F0ZSA9ICdyZWFkeSc7XG4gIGdhdGUuY2xhc3NMaXN0LmFkZCgnaGlkZGVuJyk7XG59XG5cbmJvb3RzdHJhcCgpLmNhdGNoKChlcnIpID0+IHtcbiAgY29uc29sZS5lcnJvcignTkVYVVMgRlVUU0FMIGJvb3QgZXJyb3I6JywgZXJyKTtcbn0pO1xuIl0sCiAgIm1hcHBpbmdzIjogIjtBQTREQSxJQUFNLDBCQUEwQjtBQUdoQyxJQUFNLG1CQUFtQixvQkFBSSxRQUEyQjtBQUV4RCxTQUFTLGdCQUE4QztBQUNyRCxTQUFRLFdBQStDO0FBQ3pEO0FBRUEsU0FBUyxnQkFDUCxTQUNBLElBQ1k7QUFDWixNQUFJLGlCQUFpQixJQUFJLE9BQU8sR0FBRztBQUNqQyxXQUFPLFFBQVEsT0FBTyxJQUFJLE1BQU0sd0JBQXdCLENBQUM7QUFBQSxFQUMzRDtBQUNBLFNBQU8sSUFBSSxRQUFXLENBQUMsU0FBUyxXQUFXO0FBQ3pDLFFBQUksVUFBVTtBQUNkLFVBQU0sUUFBUSxXQUFXLE1BQU07QUFDN0IsVUFBSSxRQUFTO0FBQ2IsZ0JBQVU7QUFDVix1QkFBaUIsSUFBSSxPQUFPO0FBQzVCLGNBQVE7QUFBQSxRQUNOO0FBQUEsTUFDRjtBQUNBLGFBQU8sSUFBSSxNQUFNLHdCQUF3QixDQUFDO0FBQUEsSUFDNUMsR0FBRyx1QkFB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
