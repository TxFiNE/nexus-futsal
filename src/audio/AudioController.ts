import { createAudio, type AudioManager } from '@pillowfort/web-kit/audio';

export type SfxKey =
  | 'pass'
  | 'shoot'
  | 'bounce'
  | 'post_hit'
  | 'tackle'
  | 'whistle_start'
  | 'whistle_end'
  | 'goal_cheer'
  | 'ui_click';

export class AudioController {
  private audio: AudioManager;
  private loaded = false;
  private bgmStarted = false;
  private musicVolume = 0.35;
  private sfxVolume = 0.8;

  constructor() {
    this.audio = createAudio({
      bgmVolume: this.musicVolume,
      sfxVolume: this.sfxVolume,
      muteStorageKey: 'nexus_futsal_muted',
      defaultSfxMinGapMs: 45,
    });
  }

  async preload(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      await this.audio.load({
        bgm: 'assets/audio/bgm_arena.mp3',
        pass: 'assets/audio/pass.wav',
        shoot: 'assets/audio/shoot.wav',
        bounce: 'assets/audio/bounce.wav',
        post_hit: 'assets/audio/post_hit.wav',
        tackle: 'assets/audio/tackle.wav',
        whistle_start: 'assets/audio/whistle_start.wav',
        whistle_end: 'assets/audio/whistle_end.wav',
        goal_cheer: 'assets/audio/goal_cheer.wav',
        ui_click: 'assets/audio/ui_click.wav',
      });
    } catch {
      // Non-fatal in headless/offline environments
    }
  }

  unlockAndStartBgm(): void {
    this.audio.unlock();
    if (!this.bgmStarted) {
      this.bgmStarted = true;
      this.audio.playBgm('bgm', { loop: true, volume: this.musicVolume, fadeMs: 600 });
    }
  }

  playSfx(key: SfxKey, volumeScale = 1.0, jitter = 0.06): void {
    this.audio.playSfx(key, {
      volume: Math.min(1, this.sfxVolume * volumeScale),
      jitter,
    });
  }

  setMusicVolume(v: number): void {
    this.musicVolume = Math.max(0, Math.min(1, v));
    this.audio.setBgmVolume(this.musicVolume);
  }

  setSfxVolume(v: number): void {
    this.sfxVolume = Math.max(0, Math.min(1, v));
    this.audio.setSfxVolume(this.sfxVolume);
  }

  setMuted(muted: boolean): void {
    this.audio.setMuted(muted);
  }

  isMuted(): boolean {
    return this.audio.isMuted();
  }

  toggleMute(): boolean {
    return this.audio.toggleMute();
  }

  dispose(): void {
    this.audio.dispose();
  }
}
