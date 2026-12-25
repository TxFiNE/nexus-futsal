import { AudioController } from './audio/AudioController';
import { MatchEngine } from './core/MatchEngine';
import { InputManager } from './input/InputManager';
import { ArenaRenderer } from './rendering/ArenaRenderer';
import { UIManager } from './ui/UIManager';

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  const gate = document.getElementById('loading-gate') as HTMLElement;

  const renderer = new ArenaRenderer(canvas);
  const input = new InputManager();
  const audio = new AudioController();

  let ui: UIManager | null = null;

  const engine = new MatchEngine(renderer, input, audio, {
    onScreenChange: (screen) => ui?.onScreenChange(screen),
    onHudTick: () => ui?.updateHud(),
    onGoalScored: (side, scorer) => ui?.onGoalScored(side, scorer),
    onSettingsChanged: () => ui?.renderAll(),
    onPhaseChange: (phase) => ui?.onPhaseChange(phase),
  });

  // Await local fonts before painting canvas textures/UI
  if (document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }

  ui = new UIManager(engine);

  await engine.init();

  gate.dataset.gate = 'ready';
  gate.classList.add('hidden');
}

bootstrap().catch((err) => {
  console.error('NEXUS FUTSAL boot error:', err);
});
