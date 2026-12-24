import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  BALL_RADIUS,
  COURT_LENGTH,
  COURT_WIDTH,
  GOAL_DEPTH,
  GOAL_HEIGHT,
  GOAL_WIDTH,
  HALF_GOAL_WIDTH,
  HALF_LENGTH,
  HALF_WIDTH,
} from '../core/constants';
import type {
  BallEntity,
  GraphicsQuality,
  MatchPhase,
  PlayerEntity,
  ReplayFrame,
  TeamConfig,
} from '../types';
import { warmupShaders } from './shaderWarmup';

interface PlayerRig {
  root: THREE.Group;
  model: THREE.Object3D;
  pelvis: THREE.Object3D | null;
  torso: THREE.Object3D | null;
  head: THREE.Object3D | null;
  armL: THREE.Object3D | null;
  armR: THREE.Object3D | null;
  legL: THREE.Object3D | null;
  legR: THREE.Object3D | null;
  shadow: THREE.Mesh;
  primaryMat: THREE.MeshStandardMaterial | null;
  secondaryMat: THREE.MeshStandardMaterial | null;
  numberBadge: THREE.Mesh;
  remoteRing: THREE.Mesh;
  nameplate: THREE.Sprite;
}

const SKIN_TONES = [0xd8a484, 0xc68b67, 0x8d5538, 0xe8be9e, 0xa86f4c];
const HAIR_TONES = [0x141218, 0x2b1e16, 0x4a3420, 0x1a1822, 0x3b281c];

export class ArenaRenderer {
  public readonly renderer: THREE.WebGLRenderer;
  public readonly scene: THREE.Scene;
  public readonly camera: THREE.PerspectiveCamera;

  private keyLight!: THREE.DirectionalLight;
  private rimLight!: THREE.DirectionalLight;
  private hemiLight!: THREE.HemisphereLight;

  private playerTemplate: THREE.Object3D | null = null;
  private playerRigs = new Map<string, PlayerRig>();
  private ballGroup = new THREE.Group();
  private ballSpinPivot = new THREE.Group();
  private ballShadow!: THREE.Mesh;

  private selectionRing!: THREE.Mesh;
  private selectionArrow!: THREE.Mesh;
  private contactShadowMat!: THREE.ShaderMaterial;

  private crowdMesh: THREE.InstancedMesh | null = null;
  private crowdCount = 0;
  private crowdBaseTransforms: Array<{ x: number; y: number; z: number; ry: number; phase: number }> = [];
  private dummy = new THREE.Object3D();

  private netMeshes: THREE.Mesh[] = [];
  private netRipple = 0;
  private trainingTargetMesh!: THREE.Group;

  private camPos = new THREE.Vector3(0, 50, 70);
  private camLook = new THREE.Vector3(0, 0.5, 0);
  private targetCamPos = new THREE.Vector3();
  private targetLook = new THREE.Vector3();
  private orbitAngle = 0;
  private quality: GraphicsQuality = 'medium';
  private contextLost = false;
  private goalCheerTimer = 0;

  private boundResize: () => void;

  constructor(private canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#090b12');
    this.scene.fog = new THREE.Fog('#090b12', 105, 220);

    this.camera = new THREE.PerspectiveCamera(46, 16 / 9, 0.2, 260);
    if (this.goalCheerTimer > 0) {
      const shake = Math.sin(timeNow * 34) * 0.32 * (this.goalCheerTimer / 3.5);
    }
    this.camera.position.copy(this.camPos);
    if (this.goalCheerTimer > 0) {
      const shake = Math.sin(timeNow * 34) * 0.32 * (this.goalCheerTimer / 3.5);
      this.camera.position.x += shake;
      this.camera.position.y += Math.abs(shake) * 0.16;
    }

    this.contactShadowMat = this.createContactShadowMaterial();

    this.setupLights();
    this.buildArenaShell();
    this.buildSelectionIndicators();
    this.buildTrainingTarget();

    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.contextLost = true;
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
    });

    this.boundResize = () => this.resize();
    window.addEventListener('resize', this.boundResize);
    this.resize();
  }

  private createContactShadowMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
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
      `,
    });
  }

  private setupLights(): void {
    this.hemiLight = new THREE.HemisphereLight(0xdbe8ff, 0x1e2438, 1.35);
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(0xfff8f2, 2.35);
    this.keyLight.position.set(10, 26, 14);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(1024, 1024);
    this.keyLight.shadow.camera.near = 4;
    this.keyLight.shadow.camera.far = 150;
    this.keyLight.shadow.camera.left = -62;
    this.keyLight.shadow.camera.right = 62;
    this.keyLight.shadow.camera.top = 42;
    this.keyLight.shadow.camera.bottom = -42;
    this.keyLight.shadow.bias = -0.0005;
    this.scene.add(this.keyLight);

    this.rimLight = new THREE.DirectionalLight(0xe11d48, 0.55);
    this.rimLight.position.set(-16, 14, -18);
    this.rimLight.castShadow = false;
    this.scene.add(this.rimLight);
  }

  private createCourtOverlayTexture(): THREE.CanvasTexture {
    const cw = 1600;
    const ch = 1024;
    const c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    const ctx = c.getContext('2d')!;

    ctx.clearRect(0, 0, cw, ch);

    // Subtle glossy court sheen zones (subtle alternating bands)
    for (let i = 0; i < 10; i++) {
      ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.028)' : 'rgba(0,0,0,0.03)';
      ctx.fillRect((i * cw) / 10, 0, cw / 10, ch);
    }

    // Subtle crimson outer perimeter apron glow
    const padX = cw * 0.03;
    const padY = ch * 0.045;
    const innerW = cw - padX * 2;
    const innerH = ch - padY * 2;

    // Full-size football penalty areas, six-yard boxes and center circle
    const boxDepth = innerW * 0.165;
    const boxHeight = innerH * 0.62;
    const goalDepth = innerW * 0.055;
    const goalHeight = innerH * 0.30;
    const centerRadius = innerH * 0.143;
    ctx.strokeStyle = 'rgba(241, 245, 249, 0.94)';
    ctx.lineWidth = 6;
    ctx.strokeRect(padX, padY, innerW, innerH);
    ctx.beginPath();
    ctx.moveTo(cw / 2, padY);
    ctx.lineTo(cw / 2, ch - padY);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cw / 2, ch / 2, centerRadius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#E11D48';
    ctx.beginPath();
    ctx.arc(cw / 2, ch / 2, 10, 0, Math.PI * 2);
    ctx.fill();
    for (const sign of [1, -1]) {
      const goalX = sign === 1 ? padX : cw - padX - boxDepth;
      const goalAreaX = sign === 1 ? padX : cw - padX - goalDepth;
      ctx.fillStyle = 'rgba(225, 29, 72, 0.055)';
      ctx.fillRect(goalX, ch / 2 - boxHeight / 2, boxDepth, boxHeight);
      ctx.strokeStyle = 'rgba(241, 245, 249, 0.94)';
      ctx.strokeRect(goalX, ch / 2 - boxHeight / 2, boxDepth, boxHeight);
      ctx.strokeRect(goalAreaX, ch / 2 - goalHeight / 2, goalDepth, goalHeight);
      const spotX = sign === 1 ? padX + innerW * 0.105 : cw - padX - innerW * 0.105;
      ctx.fillStyle = '#F8FAFC';
      ctx.beginPath();
      ctx.arc(spotX, ch / 2, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(sign === 1 ? padX : cw - padX, ch / 2, centerRadius, -Math.PI / 2, Math.PI / 2);
      ctx.stroke();
    }

    // Center watermark text
    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.13)';
    ctx.font = '700 44px "Chakra Petch", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('NEXUS FOOTBALL', cw / 2, ch / 2 - 4);
    ctx.restore();

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }

  private createAdBoardTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 128;
    const ctx = c.getContext('2d')!;

    ctx.fillStyle = '#0d1018';
    ctx.fillRect(0, 0, 1024, 128);

    // Subtle red top & bottom accent lines
    ctx.fillStyle = '#E11D48';
    ctx.fillRect(0, 0, 1024, 6);
    ctx.fillRect(0, 122, 1024, 6);

    const panels = ['NEXUS PLAY', 'NEXUS FOOTBALL', '11v11 FOOTBALL', 'CYBER LEAGUE'];
    ctx.font = '700 26px "Chakra Petch", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    panels.forEach((label, idx) => {
      const x = idx * 256 + 128;
      if (idx % 2 === 1) {
        ctx.fillStyle = 'rgba(225, 29, 72, 0.20)';
        ctx.fillRect(idx * 256 + 8, 12, 240, 104);
      }
      ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.fillRect(idx * 256, 14, 2, 100);
      ctx.fillStyle = idx % 2 === 0 ? '#F8FAFC' : '#FDA4AF';
      ctx.fillText(label, x, 66);
    });

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.repeat.set(3, 1);
    return tex;
  }

  private createNetTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, 128, 128);
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.72)';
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
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(5, 3);
    return tex;
  }

  private buildArenaShell(): void {
    // 1. Court base floor using generated PBR texture
    const texLoader = new THREE.TextureLoader();
    const surfaceTex = texLoader.load('assets/textures/court_surface.png');
    surfaceTex.colorSpace = THREE.SRGBColorSpace;
    surfaceTex.wrapS = THREE.RepeatWrapping;
    surfaceTex.wrapT = THREE.RepeatWrapping;
    surfaceTex.repeat.set(12, 8);
    surfaceTex.anisotropy = 8;

    const outerFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(COURT_LENGTH + 18, COURT_WIDTH + 16),
      new THREE.MeshStandardMaterial({
        color: '#111520',
        roughness: 0.72,
        metalness: 0.12,
      })
    );
    outerFloor.rotation.x = -Math.PI / 2;
    outerFloor.position.y = -0.02;
    outerFloor.receiveShadow = true;
    this.scene.add(outerFloor);

    const courtBase = new THREE.Mesh(
      new THREE.PlaneGeometry(COURT_LENGTH + 1.4, COURT_WIDTH + 1.4),
      new THREE.MeshStandardMaterial({
        map: surfaceTex,
        color: '#d4dce8',
        roughness: 0.42,
        metalness: 0.08,
      })
    );
    courtBase.rotation.x = -Math.PI / 2;
    courtBase.receiveShadow = true;
    this.scene.add(courtBase);

    // Crisp futsal markings overlay plane
    const markings = new THREE.Mesh(
      new THREE.PlaneGeometry(COURT_LENGTH + 1.2, COURT_WIDTH + 1.2),
      new THREE.MeshStandardMaterial({
        map: this.createCourtOverlayTexture(),
        transparent: true,
        roughness: 0.35,
        metalness: 0.05,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
      })
    );
    markings.rotation.x = -Math.PI / 2;
    markings.position.y = 0.008;
    markings.receiveShadow = true;
    this.scene.add(markings);

    // 2. Perimeter dasher boards + NEXUS LED ad boards
    const adTex = this.createAdBoardTexture();
    const boardMat = new THREE.MeshStandardMaterial({
      map: adTex,
      emissive: new THREE.Color('#1c0b12'),
      emissiveIntensity: 0.45,
      roughness: 0.4,
      metalness: 0.25,
    });
    const darkTrimMat = new THREE.MeshStandardMaterial({
      color: '#12151f',
      roughness: 0.5,
      metalness: 0.4,
    });
    const redLedMat = new THREE.MeshStandardMaterial({
      color: '#E11D48',
      emissive: new THREE.Color('#E11D48'),
      emissiveIntensity: 1.5,
      roughness: 0.2,
    });

    const boardH = 1.05;
    // Far sideline (-Z)
    const farBoard = new THREE.Mesh(new THREE.BoxGeometry(COURT_LENGTH + 0.6, boardH, 0.25), boardMat);
    farBoard.position.set(0, boardH / 2, -HALF_WIDTH - 0.15);
    this.scene.add(farBoard);

    const farRail = new THREE.Mesh(new THREE.BoxGeometry(COURT_LENGTH + 0.6, 0.07, 0.29), redLedMat);
    farRail.position.set(0, boardH + 0.03, -HALF_WIDTH - 0.15);
    this.scene.add(farRail);

    // Near sideline (+Z) - slightly lower so broadcast camera never clips
    const nearBoard = new THREE.Mesh(new THREE.BoxGeometry(COURT_LENGTH + 0.6, 0.52, 0.22), darkTrimMat);
    nearBoard.position.set(0, 0.26, HALF_WIDTH + 0.15);
    this.scene.add(nearBoard);

    const nearRail = new THREE.Mesh(new THREE.BoxGeometry(COURT_LENGTH + 0.6, 0.06, 0.25), redLedMat);
    nearRail.position.set(0, 0.54, HALF_WIDTH + 0.15);
    this.scene.add(nearRail);

    // End boards (split around goal mouths)
    const sideEndLen = HALF_WIDTH - HALF_GOAL_WIDTH;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const seg = new THREE.Mesh(new THREE.BoxGeometry(0.25, boardH, sideEndLen), boardMat);
        seg.position.set(sx * (HALF_LENGTH + 0.15), boardH / 2, sz * (HALF_GOAL_WIDTH + sideEndLen / 2));
        this.scene.add(seg);

        const rail = new THREE.Mesh(new THREE.BoxGeometry(0.29, 0.07, sideEndLen), redLedMat);
        rail.position.set(sx * (HALF_LENGTH + 0.15), boardH + 0.03, sz * (HALF_GOAL_WIDTH + sideEndLen / 2));
        this.scene.add(rail);
      }
    }

    // 3. Goal nets (paired with loaded goal_frame.glb)
    const netMat = new THREE.MeshStandardMaterial({
      map: this.createNetTexture(),
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      roughness: 0.8,
      depthWrite: false,
    });

    for (const sx of [-1, 1]) {
      const gx = sx * HALF_LENGTH;
      const backNet = new THREE.Mesh(new THREE.PlaneGeometry(GOAL_WIDTH, GOAL_HEIGHT), netMat);
      backNet.position.set(gx + sx * GOAL_DEPTH, GOAL_HEIGHT / 2, 0);
      backNet.rotation.y = sx === 1 ? -Math.PI / 2 : Math.PI / 2;
      this.scene.add(backNet);
      this.netMeshes.push(backNet);

      const topNet = new THREE.Mesh(new THREE.PlaneGeometry(GOAL_DEPTH, GOAL_WIDTH), netMat);
      topNet.position.set(gx + sx * (GOAL_DEPTH / 2), GOAL_HEIGHT - 0.04, 0);
      topNet.rotation.x = Math.PI / 2;
      this.scene.add(topNet);

      for (const sz of [-1, 1]) {
        const sideNet = new THREE.Mesh(new THREE.PlaneGeometry(GOAL_DEPTH, GOAL_HEIGHT), netMat);
        sideNet.position.set(gx + sx * (GOAL_DEPTH / 2), GOAL_HEIGHT / 2, sz * HALF_GOAL_WIDTH);
        this.scene.add(sideNet);
      }
    }

    // 4. Tiered dark indoor stadium stands
    const standMat = new THREE.MeshStandardMaterial({
      color: '#11141e',
      roughness: 0.85,
      metalness: 0.15,
    });
    for (let tier = 0; tier < 4; tier++) {
      const y = 1.2 + tier * 1.15;
      const zOff = HALF_WIDTH + 2.4 + tier * 1.5;
      const farTier = new THREE.Mesh(new THREE.BoxGeometry(COURT_LENGTH + 14, 0.9, 1.45), standMat);
      farTier.position.set(0, y, -zOff);
      this.scene.add(farTier);

      // End stands
      const xOff = HALF_LENGTH + 3.2 + tier * 1.5;
      for (const sx of [-1, 1]) {
        const endTier = new THREE.Mesh(new THREE.BoxGeometry(1.45, 0.9, COURT_WIDTH + 6), standMat);
        endTier.position.set(sx * xOff, y, 0);
        this.scene.add(endTier);
      }
    }

    // 5. Overhead arena roof trusses & glowing LED light bars
    const trussMat = new THREE.MeshStandardMaterial({ color: '#181c28', roughness: 0.5, metalness: 0.7 });
    const lightBarMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: new THREE.Color('#eef6ff'),
      emissiveIntensity: 1.8,
    });
    for (const lx of [-11, 0, 11]) {
      const beam = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.45, COURT_WIDTH + 10), trussMat);
      beam.position.set(lx, 18.5, 0);
      this.scene.add(beam);

      const led = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.1, COURT_WIDTH - 2), lightBarMat);
      led.position.set(lx, 18.22, 0);
      this.scene.add(led);
    }

    // 6. Instanced stadium audience silhouettes
    this.buildCrowd(280);
  }

  private buildCrowd(count: number): void {
    if (this.crowdMesh) {
      this.scene.remove(this.crowdMesh);
      this.crowdMesh.geometry.dispose();
      (this.crowdMesh.material as THREE.Material).dispose();
      this.crowdMesh = null;
    }

    this.crowdCount = count;
    this.crowdBaseTransforms = [];

    const geo = new THREE.CapsuleGeometry(0.24, 0.42, 4, 6);
    const mat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.85,
      metalness: 0.05,
    });

    const mesh = new THREE.InstancedMesh(geo, mat, count);
    const palette = [
      new THREE.Color('#1f2638'),
      new THREE.Color('#2c3347'),
      new THREE.Color('#e11d48'),
      new THREE.Color('#9f1239'),
      new THREE.Color('#334155'),
      new THREE.Color('#475569'),
    ];

    for (let i = 0; i < count; i++) {
      const section = i % 5;
      const tier = Math.floor((i * 7) % 4);
      let x = 0;
      let z = 0;
      let ry = 0;

      if (section < 3) {
        // Far sideline crowd
        x = ((i * 1.73) % (COURT_LENGTH + 8)) - (COURT_LENGTH + 8) / 2;
        z = -(HALF_WIDTH + 2.3 + tier * 1.5);
        ry = 0;
      } else if (section === 3) {
        // Left end crowd
        x = -(HALF_LENGTH + 3.1 + tier * 1.5);
        z = ((i * 2.17) % (COURT_WIDTH + 2)) - (COURT_WIDTH + 2) / 2;
        ry = Math.PI / 2;
      } else {
        // Right end crowd
        x = HALF_LENGTH + 3.1 + tier * 1.5;
        z = ((i * 2.31) % (COURT_WIDTH + 2)) - (COURT_WIDTH + 2) / 2;
        ry = -Math.PI / 2;
      }

      const y = 2.0 + tier * 1.15;
      this.crowdBaseTransforms.push({ x, y, z, ry, phase: i * 0.71 });
      this.dummy.position.set(x, y, z);
      this.dummy.rotation.set(0, ry, 0);
      this.dummy.scale.set(1, 0.9 + (i % 3) * 0.08, 1);
      this.dummy.updateMatrix();
      mesh.setMatrixAt(i, this.dummy.matrix);
      mesh.setColorAt(i, palette[i % palette.length]);
    }

    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    this.crowdMesh = mesh;
    this.scene.add(mesh);
  }

  private buildSelectionIndicators(): void {
    const ringGeo = new THREE.RingGeometry(0.56, 0.74, 32);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: '#E11D48',
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.selectionRing = new THREE.Mesh(ringGeo, ringMat);
    this.selectionRing.position.y = 0.03;
    this.scene.add(this.selectionRing);

    const arrowGeo = new THREE.ConeGeometry(0.18, 0.34, 4);
    arrowGeo.rotateX(Math.PI);
    const arrowMat = new THREE.MeshBasicMaterial({ color: '#FB7185' });
    this.selectionArrow = new THREE.Mesh(arrowGeo, arrowMat);
    this.selectionArrow.position.y = 2.25;
    this.scene.add(this.selectionArrow);
  }

  private buildTrainingTarget(): void {
    this.trainingTargetMesh = new THREE.Group();
    const outer = new THREE.Mesh(
      new THREE.TorusGeometry(0.55, 0.06, 8, 24),
      new THREE.MeshStandardMaterial({
        color: '#E11D48',
        emissive: new THREE.Color('#E11D48'),
        emissiveIntensity: 1.6,
      })
    );
    outer.rotation.y = Math.PI / 2;
    this.trainingTargetMesh.add(outer);
    this.trainingTargetMesh.visible = false;
    this.scene.add(this.trainingTargetMesh);
  }

  async loadAssets(): Promise<void> {
    const loader = new GLTFLoader();
    const [playerGltf, ballGltf, goalGltf] = await Promise.all([
      loader.loadAsync('assets/models/player.glb'),
      loader.loadAsync('assets/models/futsal_ball.glb'),
      loader.loadAsync('assets/models/goal_frame.glb'),
    ]);

    this.playerTemplate = playerGltf.scene;
    this.playerTemplate.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        child.castShadow = true;
        child.receiveShadow = false;
      }
    });

    // Place left and right goals from goal_frame.glb
    // In goal_frame.glb, opening is at Z=0, back frame extends to +Z.
    // Right goal (x = +HALF_LENGTH): rotate -PI/2 around Y so +Z points to +X (into net behind right line)
    const rightGoal = goalGltf.scene.clone(true);
    rightGoal.position.set(HALF_LENGTH, 0, 0);
    rightGoal.rotation.y = Math.PI / 2;
    rightGoal.traverse((c) => {
      if ((c as THREE.Mesh).isMesh) {
        c.castShadow = true;
        c.receiveShadow = true;
      }
    });
    this.scene.add(rightGoal);

    const leftGoal = goalGltf.scene.clone(true);
    leftGoal.position.set(-HALF_LENGTH, 0, 0);
    leftGoal.rotation.y = -Math.PI / 2;
    leftGoal.traverse((c) => {
      if ((c as THREE.Mesh).isMesh) {
        c.castShadow = true;
        c.receiveShadow = true;
      }
    });
    this.scene.add(leftGoal);

    // Ball setup: center the model inside ballSpinPivot so rotations spin cleanly around center
    const ballMesh = ballGltf.scene;
    ballMesh.position.y = -BALL_RADIUS;
    ballMesh.traverse((c) => {
      if ((c as THREE.Mesh).isMesh) {
        c.castShadow = true;
      }
    });
    this.ballSpinPivot.add(ballMesh);
    this.ballGroup.add(this.ballSpinPivot);
    this.scene.add(this.ballGroup);

    const bsGeo = new THREE.PlaneGeometry(0.75, 0.75);
    bsGeo.rotateX(-Math.PI / 2);
    this.ballShadow = new THREE.Mesh(bsGeo, this.contactShadowMat);
    this.ballShadow.position.y = 0.025;
    this.scene.add(this.ballShadow);
  }

  private createNumberBadgeTexture(num: number): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, 128, 128);
    ctx.font = '700 84px "Chakra Petch", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 8;
    ctx.strokeStyle = 'rgba(10, 10, 15, 0.85)';
    ctx.strokeText(String(num), 64, 68);
    ctx.fillStyle = '#F8FAFC';
    ctx.fillText(String(num), 64, 68);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createPlayerNameplateTexture(name: string): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'rgba(5, 10, 20, 0.82)';
    ctx.beginPath();
    ctx.roundRect(12, 12, 488, 104, 24);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.82)';
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 48px "Chakra Petch", Tahoma, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = name.length > 18 ? name.slice(0, 17) + '…' : name;
    ctx.fillText(label, 256, 65, 450);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  }

  syncPlayersRoster(
    players: PlayerEntity[],
    homeTeam: TeamConfig,
    awayTeam: TeamConfig,
    customHomePrimary: string | null,
    customHomeSecondary: string | null
  ): void {
    if (!this.playerTemplate) return;

    // Remove stale rigs if count/ids changed
    for (const [id, rig] of this.playerRigs) {
      if (!players.some((p) => p.id === id)) {
        this.scene.remove(rig.root);
        this.scene.remove(rig.shadow);
        this.scene.remove(rig.remoteRing);
        this.scene.remove(rig.nameplate);
        rig.remoteRing.geometry.dispose();
        (rig.remoteRing.material as THREE.Material).dispose();
        (rig.nameplate.material as THREE.SpriteMaterial).map?.dispose();
        (rig.nameplate.material as THREE.Material).dispose();
        this.playerRigs.delete(id);
      }
    }

    players.forEach((p, idx) => {
      const team = p.side === 'home' ? homeTeam : awayTeam;
      const primaryHex =
        p.role === 'gk'
          ? team.gkColor
          : p.side === 'home' && customHomePrimary
            ? customHomePrimary
            : team.primaryColor;
      const secondaryHex =
        p.side === 'home' && customHomeSecondary ? customHomeSecondary : team.secondaryColor;

      let rig = this.playerRigs.get(p.id);
      if (!rig) {
        const root = new THREE.Group();
        const model = this.playerTemplate!.clone(true);
        let primaryMat: THREE.MeshStandardMaterial | null = null;
        let secondaryMat: THREE.MeshStandardMaterial | null = null;

        const skinMat = new THREE.MeshStandardMaterial({
          color: SKIN_TONES[idx % SKIN_TONES.length],
          roughness: 0.65,
        });
        const hairMat = new THREE.MeshStandardMaterial({
          color: HAIR_TONES[idx % HAIR_TONES.length],
          roughness: 0.72,
        });

        model.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (!mesh.isMesh) return;
          const orig = mesh.material as THREE.MeshStandardMaterial;
          if (orig?.name === 'JerseyPrimary') {
            if (!primaryMat) {
              primaryMat = orig.clone();
            }
            mesh.material = primaryMat;
          } else if (orig?.name === 'JerseySecondary') {
            if (!secondaryMat) {
              secondaryMat = orig.clone();
            }
            mesh.material = secondaryMat;
          } else if (orig?.name === 'Skin') {
            mesh.material = skinMat;
          } else if (orig?.name === 'Hair') {
            mesh.material = hairMat;
          }
        });

        root.add(model);

        const torso = model.getObjectByName('TorsoPivot') ?? null;
        const badgeGeo = new THREE.PlaneGeometry(0.28, 0.28);
        const badgeMat = new THREE.MeshBasicMaterial({
          map: this.createNumberBadgeTexture(p.number),
          transparent: true,
          depthWrite: false,
        });
        const numberBadge = new THREE.Mesh(badgeGeo, badgeMat);
        // On player.glb, PlayerRoot is rotated PI around Y so local +Z is back of torso
        numberBadge.position.set(0, 0.28, 0.165);
        if (torso) torso.add(numberBadge);

        const shGeo = new THREE.PlaneGeometry(1.15, 1.15);
        shGeo.rotateX(-Math.PI / 2);
        const shadow = new THREE.Mesh(shGeo, this.contactShadowMat);
        shadow.position.y = 0.022;
        this.scene.add(shadow);
        this.scene.add(root);

        const remoteRingGeo = new THREE.RingGeometry(0.58, 0.74, 32);
        remoteRingGeo.rotateX(-Math.PI / 2);
        const remoteRing = new THREE.Mesh(remoteRingGeo, new THREE.MeshBasicMaterial({
          color: '#ffffff', transparent: true, opacity: 0.96, side: THREE.DoubleSide, depthWrite: false,
        }));
        remoteRing.position.y = 0.04;
        remoteRing.visible = false;
        this.scene.add(remoteRing);
        const nameplateTexture = this.createPlayerNameplateTexture(p.name);
        const nameplate = new THREE.Sprite(new THREE.SpriteMaterial({
          map: nameplateTexture, transparent: true, depthWrite: false, sizeAttenuation: true,
        }));
        nameplate.scale.set(1.8, 0.45, 1);
        nameplate.visible = false;
        this.scene.add(nameplate);

        rig = {
          root,
          model,
          pelvis: model.getObjectByName('PelvisPivot') ?? null,
          torso,
          head: model.getObjectByName('HeadPivot') ?? null,
          armL: model.getObjectByName('ArmPivot_L') ?? null,
          armR: model.getObjectByName('ArmPivot_R') ?? null,
          legL: model.getObjectByName('LegPivot_L') ?? null,
          legR: model.getObjectByName('LegPivot_R') ?? null,
          shadow,
          primaryMat,
          secondaryMat,
          numberBadge,
          remoteRing,
          nameplate,
        };
        this.playerRigs.set(p.id, rig);
      }

      if (rig.primaryMat) rig.primaryMat.color.set(primaryHex);
      if (rig.secondaryMat) rig.secondaryMat.color.set(secondaryHex);
    });
  }

  async warmup(): Promise<void> {
    await warmupShaders(this.renderer, this.scene, this.camera);
  }

  setGraphicsQuality(q: GraphicsQuality): void {
    this.quality = q;
    if (q === 'low') {
      this.renderer.setPixelRatio(1);
      this.renderer.shadowMap.enabled = false;
      this.keyLight.castShadow = false;
      this.buildCrowd(80);
    } else if (q === 'medium') {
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

  triggerGoalEffect(): void {
    this.netRipple = 1.0;
    this.goalCheerTimer = 3.5;
  }

  setTrainingTarget(visible: boolean, zPos = 0, yPos = 1.1): void {
    this.trainingTargetMesh.visible = visible;
    if (visible) {
      this.trainingTargetMesh.position.set(HALF_LENGTH - 0.15, yPos, zPos);
    }
  }

  private animateRig(
    rig: PlayerRig,
    x: number,
    y: number,
    z: number,
    facing: number,
    animPhase: number,
    speedNorm: number,
    kickTimer: number,
    diveDir: number,
    diveTimer: number
  ): void {
    rig.root.position.set(x, y, z);
    rig.root.rotation.y = facing;
    rig.shadow.position.set(x, 0.022, z);

    const stride = Math.min(1.25, speedNorm);
    const swing = Math.sin(animPhase) * 0.88 * stride;

    if (rig.pelvis) {
      const bob = Math.abs(Math.cos(animPhase)) * 0.085 * stride;
      rig.pelvis.position.y = 0.86 + bob;
      // Goalkeeper dive roll
      if (diveTimer > 0 && diveDir !== 0) {
        const diveT = Math.sin((diveTimer / 0.55) * Math.PI);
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
        const k = Math.sin((kickTimer / 0.28) * Math.PI);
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

  renderFrame(
    dt: number,
    timeNow: number,
    phase: MatchPhase,
    isMenu: boolean,
    players: PlayerEntity[],
    ball: BallEntity,
    replayFrame: ReplayFrame | null,
    lastScoringSide: 'home' | 'away'
  ): void {
    if (this.contextLost) return;

    // 1. Update visual poses (live or replay)
    let ballX = ball.pos.x;
    let ballY = ball.pos.y;
    let ballZ = ball.pos.z;
    let ballVx = ball.vel.x;
    let ballVz = ball.vel.z;

    if (phase === 'replay' && replayFrame) {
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

    // Ball position & physical rolling
    this.ballGroup.position.set(ballX, ballY, ballZ);
    this.ballSpinPivot.rotation.z -= (ballVx * dt) / BALL_RADIUS;
    this.ballSpinPivot.rotation.x += (ballVz * dt) / BALL_RADIUS;

    const shadowScale = Math.max(0.45, 1.0 - (ballY - BALL_RADIUS) * 0.14);
    this.ballShadow.position.set(ballX, 0.025, ballZ);
    this.ballShadow.scale.setScalar(shadowScale);

    // Local player keeps the classic red selection marker; phone-controlled opponents get a white ring and nameplate.
    const controlled = players.find((p) => p.isControlled);
    const showSelection = !isMenu && phase !== 'replay' && !!controlled;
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
      const showRemote = !isMenu && phase !== 'replay' && !!p.isNetworkControlled;
      rig.remoteRing.visible = showRemote;
      rig.nameplate.visible = showRemote;
      if (showRemote) {
        const pulse = 1 + Math.sin(timeNow * 7) * 0.06;
        rig.remoteRing.position.set(p.pos.x, 0.04, p.pos.z);
        rig.remoteRing.scale.setScalar(pulse);
        rig.nameplate.position.set(p.pos.x, 2.45 + Math.sin(timeNow * 3.5) * 0.05, p.pos.z);
      }
    }

    // Net ripple on goal
    if (this.netRipple > 0) {
      this.netRipple = Math.max(0, this.netRipple - dt * 1.2);
      const wave = Math.sin(timeNow * 28) * 0.08 * this.netRipple;
      for (const n of this.netMeshes) {
        n.scale.set(1 + wave, 1, 1);
      }
    }

    // Subtle crowd animation (cheer wave after goal, light idle sway otherwise)
    if (this.goalCheerTimer > 0) this.goalCheerTimer = Math.max(0, this.goalCheerTimer - dt);
    if (this.crowdMesh && this.quality !== 'low') {
      const amp = this.goalCheerTimer > 0 ? 0.24 : 0.04;
      const freq = this.goalCheerTimer > 0 ? 11.0 : 2.2;
      for (let i = 0; i < this.crowdCount; i++) {
        const b = this.crowdBaseTransforms[i];
        const hop = Math.abs(Math.sin(timeNow * freq + b.phase)) * amp;
        this.dummy.position.set(b.x, b.y + hop, b.z);
        this.dummy.rotation.set(0, b.ry, 0);
        this.dummy.scale.set(1, 0.94 + (i % 3) * 0.06, 1);
        this.dummy.updateMatrix();
        this.crowdMesh.setMatrixAt(i, this.dummy.matrix);
      }
      this.crowdMesh.instanceMatrix.needsUpdate = true;
    }

    // Camera choreography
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
    } else if (phase === 'replay') {
      // Broadcast replay angle sweeping behind/beside the scored goal
      const goalX = lastScoringSide === 'home' ? HALF_LENGTH : -HALF_LENGTH;
      const sideSign = lastScoringSide === 'home' ? 1 : -1;
      targetCamPos.set(
        goalX - sideSign * 18 + Math.sin(timeNow * 0.8) * 5,
        15,
        28
      );
      targetLook.set(ballX, Math.max(0.8, ballY), ballZ);
      this.camPos.lerp(targetCamPos, Math.min(1, dt * 4.5));
      this.camLook.lerp(targetLook, Math.min(1, dt * 7.0));
    } else if (phase === 'goal_celebration') {
      const goalX = lastScoringSide === 'home' ? HALF_LENGTH : -HALF_LENGTH;
      targetCamPos.set(goalX * 0.72, 18, 34);
      targetLook.set(ballX, 1.1, ballZ);
      this.camPos.lerp(targetCamPos, Math.min(1, dt * 3.5));
      this.camLook.lerp(targetLook, Math.min(1, dt * 5.0));
    } else {
      // Smooth broadcast gameplay follow camera
      const focusX = controlled ? ballX * 0.62 + controlled.pos.x * 0.38 : ballX;
      const focusZ = controlled ? ballZ * 0.55 + controlled.pos.z * 0.45 : ballZ;
      const clampedX = Math.max(-36, Math.min(36, focusX));
      targetCamPos.set(clampedX * 0.82, 50, 70 + focusZ * 0.15);
      targetLook.set(clampedX * 0.92, 0.55, focusZ * 0.2);
      this.camPos.lerp(targetCamPos, Math.min(1, dt * 5.5));
      this.camLook.lerp(targetLook, Math.min(1, dt * 7.5));
    }

    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);

    this.renderer.render(this.scene, this.camera);
  }

  resize(): void {
    const parent = this.canvas.parentElement;
    const w = parent ? parent.clientWidth : window.innerWidth;
    const h = parent ? parent.clientHeight : window.innerHeight;
    if (w <= 0 || h <= 0) return;
    this.camera.aspect = w / h;
    // Slightly widen FOV on narrow viewports so full court width stays visible
    this.camera.fov = w / h < 1.35 ? 54 : 46;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  dispose(): void {
    window.removeEventListener('resize', this.boundResize);
    this.renderer.dispose();
  }
}
