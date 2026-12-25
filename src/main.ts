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
  const gate = document.getElementById('loading-gate');
  if (gate) {
    gate.dataset.gate = 'error';
    gate.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'title-logo';
    title.textContent = 'NEXUS FOOTBALL';
    const message = document.createElement('p');
    message.style.cssText = 'max-width: min(90vw, 520px); margin: 18px auto; color: #fca5a5; text-align: center; line-height: 1.6;';
    message.textContent = err instanceof Error ? err.message : 'Game startup failed. Check your connection and reload.';
    const retry = document.createElement('button');
    retry.textContent = 'RELOAD GAME';
    retry.style.cssText = 'padding: 12px 24px; border: 0; border-radius: 10px; background: #2563eb; color: white; font-weight: 700;';
    retry.onclick = () => window.location.reload();
    gate.append(title, message, retry);
  }
});
