# NEXUS PLAY — Integration Guide

**NEXUS FUTSAL** is built to run both standalone and embedded inside an `<iframe>` on the **NEXUS PLAY** platform, with zero hardcoded backend or Supabase credentials. Local gameplay simulation is fully decoupled from any multiplayer or platform networking layer.

## 1. Embedding in an `<iframe>`

```html
<iframe
  id="nexus-futsal-frame"
  src="https://your-host.example/nexus-futsal/index.html"
  width="1280"
  height="720"
  style="border:0; width:100%; height:100%;"
  allow="autoplay; fullscreen; gamepad"
  allowfullscreen
></iframe>
```

When the arena finishes loading and shader warm-up completes, the game posts a readiness event to its parent window:

```js
window.addEventListener('message', (event) => {
  if (event.data?.type === 'NEXUS_FUTSAL_READY') {
    console.log('NEXUS FUTSAL ready, version:', event.data.version);
  }
});
```

## 2. Sending Controller Input via `postMessage` (Cross-Origin Safe)

Host pages or external virtual/companion controllers can drive the active player in real time using `postMessage`:

```js
const frame = document.getElementById('nexus-futsal-frame');

// Send movement and action buttons
frame.contentWindow.postMessage(
  {
    type: 'NEXUS_INPUT',
    moveX: 1.0,          // -1.0 (left) to +1.0 (right)
    moveZ: -0.35,        // -1.0 (up/far sideline) to +1.0 (down/near sideline)
    shoot: false,        // boolean
    pass: false,         // boolean
    sprint: true,        // boolean
    switchPlayer: false, // boolean
    pause: false,        // boolean
  },
  '*'
);

// Release all external inputs
frame.contentWindow.postMessage({ type: 'NEXUS_CLEAR_INPUT' }, '*');
```

## 3. Direct JavaScript API (`window.NexusFutsalAPI`)

When running standalone or in a same-origin container, you can call `window.NexusFutsalAPI` directly:

```ts
interface NexusFutsalAPI {
  version: string;
  setInput(payload: {
    moveX?: number;
    moveZ?: number;
    shoot?: boolean;
    pass?: boolean;
    sprint?: boolean;
    switchPlayer?: boolean;
    pause?: boolean;
  }): void;
  clearInput(): void;
  startQuickMatch(options?: {
    durationSeconds?: number;
    difficulty?: 'easy' | 'normal' | 'hard';
    homeTeamId?: string;
    awayTeamId?: string;
    customHomePrimary?: string | null;
    customHomeSecondary?: string | null;
  }): void;
  startTraining(): void;
  pause(): void;
  resume(): void;
  setLanguage(lang: 'en' | 'fa'): void;
  setGraphicsQuality(quality: 'low' | 'medium' | 'high'): void;
  getState(): {
    screen: string;
    phase: string;
    mode: string;
    homeScore: number;
    awayScore: number;
    timeRemaining: number;
    language: 'en' | 'fa';
    graphics: 'low' | 'medium' | 'high';
  };
}
```

### Example Usage
```js
// Switch to Persian and Medium graphics
window.NexusFutsalAPI.setLanguage('fa');
window.NexusFutsalAPI.setGraphicsQuality('medium');

// Start a 3-minute Pro match
window.NexusFutsalAPI.startQuickMatch({
  durationSeconds: 180,
  difficulty: 'normal',
  homeTeamId: 'nexus_strikers',
  awayTeamId: 'cyber_united',
});

// Poll match state for platform HUD / telemetry
const snapshot = window.NexusFutsalAPI.getState();
console.log(snapshot.homeScore, snapshot.awayScore, snapshot.timeRemaining);
```

## 4. Networking & Credentials Policy
- No Supabase URLs, anon keys, or external API tokens are stored in this repository.
- Multiplayer synchronization (e.g., WebRTC / WebSocket / Supabase Realtime) should be implemented in a separate host adapter layer that maps remote inputs onto `NexusFutsalAPI.setInput(...)` or `NEXUS_INPUT` messages.
