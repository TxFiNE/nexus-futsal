import type { ExternalControllerPayload, InputState } from '../types';

export class InputManager {
  private keys = new Set<string>();
  private prevShoot = false;
  private prevPass = false;
  private prevSwitch = false;
  private prevPause = false;

  // Virtual touch state (mobile landscape controls)
  private touchMoveX = 0;
  private touchMoveZ = 0;
  private touchShoot = false;
  private touchPass = false;
  private touchSprint = false;
  private touchSwitch = false;

  // External NEXUS PLAY API / postMessage controller state
  private extMoveX = 0;
  private extMoveZ = 0;
  private extShoot = false;
  private extPass = false;
  private extSprint = false;
  private extSwitch = false;
  private extPause = false;
  private displayOnly = new URLSearchParams(window.location.search).get("nexusDisplayOnly") === "1";

  private boundKeyDown: (e: KeyboardEvent) => void;
  private boundKeyUp: (e: KeyboardEvent) => void;
  private boundBlur: () => void;
  private boundMessage: (e: MessageEvent) => void;

  public onFirstGesture?: () => void;
  private gestureFired = false;

  constructor() {
    this.boundKeyDown = (e: KeyboardEvent) => {
      if (this.displayOnly) return;
      this.fireGesture();
      if (
        e.code === 'Space' ||
        e.code === 'ArrowUp' ||
        e.code === 'ArrowDown' ||
        e.code === 'ArrowLeft' ||
        e.code === 'ArrowRight'
      ) {
        e.preventDefault();
      }
      this.keys.add(e.code);
    };

    this.boundKeyUp = (e: KeyboardEvent) => {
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

    this.boundMessage = (e: MessageEvent) => {
      const data = e.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'NEXUS_SET_DISPLAY_ONLY') {
        this.displayOnly = data.value !== false;
        this.keys.clear();
        document.getElementById("touch-controls")?.classList.add("hidden");
        this.touchMoveX = this.touchMoveZ = 0;
        this.touchShoot = this.touchPass = this.touchSprint = this.touchSwitch = false;
      } else if (data.type === 'NEXUS_INPUT') {
        this.setExternalInput(data as ExternalControllerPayload);
      } else if (data.type === 'NEXUS_CLEAR_INPUT') {
        this.clearExternalInput();
      }
    };

    window.addEventListener('keydown', this.boundKeyDown, { passive: false });
    window.addEventListener('keyup', this.boundKeyUp);
    window.addEventListener('blur', this.boundBlur);
    window.addEventListener('message', this.boundMessage);
    window.addEventListener('pointerdown', () => this.fireGesture(), { passive: true });
  }

  private fireGesture(): void {
    if (!this.gestureFired) {
      this.gestureFired = true;
      this.onFirstGesture?.();
    }
  }

  setExternalInput(payload: ExternalControllerPayload): void {
    if (typeof payload.moveX === 'number' && Number.isFinite(payload.moveX)) {
      this.extMoveX = Math.max(-1, Math.min(1, payload.moveX));
    }
    if (typeof payload.moveZ === 'number' && Number.isFinite(payload.moveZ)) {
      this.extMoveZ = Math.max(-1, Math.min(1, payload.moveZ));
    }
    if (typeof payload.shoot === 'boolean') this.extShoot = payload.shoot;
    if (typeof payload.pass === 'boolean') this.extPass = payload.pass;
    if (typeof payload.sprint === 'boolean') this.extSprint = payload.sprint;
    if (typeof payload.switchPlayer === 'boolean') this.extSwitch = payload.switchPlayer;
    if (typeof payload.pause === 'boolean') this.extPause = payload.pause;
  }

  clearExternalInput(): void {
    this.extMoveX = 0;
    this.extMoveZ = 0;
    this.extShoot = false;
    this.extPass = false;
    this.extSprint = false;
    this.extSwitch = false;
    this.extPause = false;
  }

  setTouchAxis(x: number, z: number): void {
    if (this.displayOnly) return;
    this.fireGesture();
    this.touchMoveX = Math.max(-1, Math.min(1, x));
    this.touchMoveZ = Math.max(-1, Math.min(1, z));
  }

  setTouchButton(btn: 'shoot' | 'pass' | 'sprint' | 'switch', active: boolean): void {
    if (this.displayOnly) return;
    this.fireGesture();
    if (btn === 'shoot') this.touchShoot = active;
    else if (btn === 'pass') this.touchPass = active;
    else if (btn === 'sprint') this.touchSprint = active;
    else if (btn === 'switch') this.touchSwitch = active;
  }

  poll(): InputState {
    let moveX = 0;
    let moveZ = 0;

    if (!this.displayOnly && (this.keys.has('KeyD') || this.keys.has('ArrowRight'))) moveX += 1;
    if (!this.displayOnly && (this.keys.has('KeyA') || this.keys.has('ArrowLeft'))) moveX -= 1;
    if (!this.displayOnly && (this.keys.has('KeyS') || this.keys.has('ArrowDown'))) moveZ += 1;
    if (!this.displayOnly && (this.keys.has('KeyW') || this.keys.has('ArrowUp'))) moveZ -= 1;

    let shoot = (!this.displayOnly && (this.keys.has('Space') || this.touchShoot)) || this.extShoot;
    let pass = (!this.displayOnly && (this.keys.has('KeyX') || this.touchPass)) || this.extPass;
    let sprint =
      (!this.displayOnly && (this.keys.has('ShiftLeft') ||
      this.keys.has('ShiftRight') ||
      this.touchSprint)) ||
      this.extSprint;
    let sw = (!this.displayOnly && (this.keys.has('KeyC') || this.touchSwitch)) || this.extSwitch;
    let pause = (!this.displayOnly && (this.keys.has('Escape') || this.keys.has('KeyP'))) || this.extPause;

    // Hardware gamepad polling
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

    // Merge virtual touch & external NEXUS PLAY controller
    if (Math.abs(this.touchMoveX) > 0.05 || Math.abs(this.touchMoveZ) > 0.05) {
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

    const state: InputState = {
      moveX,
      moveZ,
      shoot,
      shootJustPressed: shoot && !this.prevShoot,
      shootJustReleased: !shoot && this.prevShoot,
      pass,
      passJustPressed: pass && !this.prevPass,
      sprint,
      switchPlayerJustPressed: sw && !this.prevSwitch,
      pauseJustPressed: pause && !this.prevPause,
    };

    this.prevShoot = shoot;
    this.prevPass = pass;
    this.prevSwitch = sw;
    this.prevPause = pause;

    if (window.parent !== window) {
      window.parent.postMessage({ type: 'NEXUS_FUTSAL_LOCAL_INPUT', state }, '*');
    }
    return state;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.boundKeyDown);
    window.removeEventListener('keyup', this.boundKeyUp);
    window.removeEventListener('blur', this.boundBlur);
    window.removeEventListener('message', this.boundMessage);
  }
}
