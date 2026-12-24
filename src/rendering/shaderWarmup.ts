import * as THREE from 'three';

export async function warmupShaders(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera
): Promise<void> {
  const saved: Array<{ obj: THREE.Object3D; visible: boolean; frustumCulled: boolean }> = [];
  scene.traverse((obj) => {
    if (obj instanceof THREE.Light || obj instanceof THREE.Camera) return;
    if (!obj.visible || obj.frustumCulled) {
      saved.push({ obj, visible: obj.visible, frustumCulled: obj.frustumCulled });
      obj.visible = true;
      obj.frustumCulled = false;
    }
  });

  try {
    if (typeof renderer.compileAsync === 'function') {
      await renderer.compileAsync(scene, camera);
    } else {
      renderer.compile(scene, camera);
    }
    renderer.render(scene, camera);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    for (const s of saved) {
      s.obj.visible = s.visible;
      s.obj.frustumCulled = s.frustumCulled;
    }
  }
}
