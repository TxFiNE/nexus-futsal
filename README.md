# NEXUS FUTSAL — 3D Indoor Arena Football

**NEXUS FUTSAL** is a 3D 5v5 indoor futsal game built with **Three.js (WebGL2)** and modular **TypeScript**, designed to run standalone in any modern browser or embedded inside an `<iframe>` on the **NEXUS PLAY** gaming platform.

## Features
- **5v5 Indoor Futsal**: 4 outfield players + 1 goalkeeper per side with responsive dribbling, power shooting, directional passing, sprinting, tackling, and player switching.
- **Game Modes**:
  - **Quick Match**: 5v5 match against AI with team selection, custom kit colors, match duration, and AI difficulty.
  - **Tournament (NEXUS CUP)**: Knockout bracket (Semifinals + Grand Final) with original fictional clubs.
  - **Training Arena**: Free practice with moving target ring and goalkeeper.
- **3D Arena & Broadcast Presentation**: Original Blender `.glb` player, ball, and goal models, procedural court markings, NEXUS advertising boards, instanced stadium crowd, smooth follow camera, and slow-motion **Instant Goal Replay**.
- **Bilingual UI**: Full **English (`en`)** and **Persian (`fa` / RTL)** language toggle.
- **Performance Presets**: **Low**, **Medium**, and **High** graphics settings optimized for integrated GPUs.
- **Audio**: Looping arena synth soundtrack + layered sound effects (kicks, post clang, referee whistle, tackles, goal horn & crowd cheer).

## Project Structure
```text
index.html                  # Main entry point (import map + bundle)
dist/bundle.js              # Compiled ES module bundle
src/
  main.ts                   # Bootstrapper
  types.ts                  # Shared TypeScript interfaces & global API types
  core/
    constants.ts            # Court dimensions, physics & formation constants
    teams.ts                # 6 original fictional clubs & color swatches
    MatchEngine.ts          # 60Hz fixed-step match loop, modes, replay & APIs
  physics/
    FutsalPhysics.ts        # Ball bounce, walls, posts, crossbar, dribbling & tackles
  ai/
    FutsalAI.ts             # Goalkeeper, pressing defender & support attacker AI
  rendering/
    ArenaRenderer.ts        # Three.js indoor arena, GLB rigs, crowd & cameras
    shaderWarmup.ts         # Async WebGL2 shader compilation warm-up
  input/
    InputManager.ts         # Keyboard, Gamepad, Mobile Touch & NEXUS PLAY API input
  audio/
    AudioController.ts      # Web Audio BGM & SFX controller
  ui/
    UIManager.ts            # Menus, HUD, Team/Color Customizer, Bracket, Settings
    styles.css              # Dark obsidian & crimson NEXUS styling
  i18n/
    translations.ts         # English & Persian localization dictionary
assets/
  models/                   # player.glb, futsal_ball.glb, goal_frame.glb
  textures/                 # court_surface.png
  audio/                    # bgm_arena.mp3 + 9 layered WAV sound effects
  fonts/                    # ChakraPetch-Regular.ttf, ChakraPetch-Bold.ttf, OFL.txt
```

## Controls
### Desktop
- **W A S D** or **Arrow Keys**: Move player
- **Space**: Shoot (hold to charge shot power) / Tackle when defending
- **X**: Pass to teammate / Tackle when defending
- **Shift**: Sprint
- **C**: Switch controlled player
- **Esc** or **P**: Pause

### Mobile (Landscape)
- **Left Virtual Joystick**: Move player
- **Right Action Buttons**: Shoot, Pass, Sprint, Switch

### Gamepad
- **Left Stick / D-Pad**: Move
- **A / Cross**: Pass / Tackle
- **B / Circle or X / Square**: Shoot
- **RB / RT**: Sprint
- **LB / Y**: Switch Player
- **Start**: Pause

## Running Locally
Because the game loads ES modules and `.glb` / `.wav` assets, serve the project folder over a local HTTP server (do not open `index.html` via `file://`):

```bash
# Option 1: Python 3
python3 -m http.server 8080

# Option 2: Node.js (npx)
npx serve -l 8080 .
```

Then open **http://localhost:8080** in Chrome, Edge, Firefox, or Safari.

See [INTEGRATION.md](INTEGRATION.md) for embedding NEXUS FUTSAL in an `<iframe>` and connecting external controllers via `window.NexusFutsalAPI` or `window.postMessage`.
