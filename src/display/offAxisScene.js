/**
 * Three.js Generalized Perspective Projection (Kooima Off-Axis Projection) Renderer.
 *
 * Coordinate System (meters, Right-Handed):
 *   Display physical screen lies on z = 0, spanning [-W/2, +W/2] x [-H/2, +H/2].
 *   Viewer / Camera eye position is at (e_x, e_y, e_z) with e_z > 0.
 *   Objects at z < 0 appear recessed behind the glass; objects at z > 0 float in front of the glass.
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export class OffAxisDisplayScene {
  constructor(canvas) {
    this.canvas = canvas;
    this.widthMm = 64.5;
    this.heightMm = 139.5;

    // Eye pose in mm (target vs smoothly rendered at display refresh rate)
    this.targetEyeMm = { x: 0, y: 0, z: 420 };
    this.renderEyeMm = { x: 0, y: 0, z: 420 };

    this.scenePreset = 'gyro';
    this.gltfLoader = new GLTFLoader();
    this.customModelRoot = null;
    this.customMixer = null;

    this.rafId = null;
    this.lastFrameMs = performance.now();
    this.fps = 60;
    this._fpsFrames = 0;
    this._fpsAccumMs = 0;

    this._initThree();
    this._buildRoom();
    this._buildDefaultScenes();
    this.setScenePreset('gyro');
  }

  _initThree() {
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x06080c);

    // Camera matrix is updated every frame with Kooima off-axis frustum
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 10);
    this.camera.matrixAutoUpdate = true;

    // Studio lighting designed to accentuate depth & specular metallic surfaces
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x111827, 0.7);
    this.scene.add(hemi);

    this.keyLight = new THREE.DirectionalLight(0xfff7ed, 2.2);
    this.keyLight.position.set(0.18, 0.25, 0.35);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(1024, 1024);
    this.keyLight.shadow.camera.near = 0.05;
    this.keyLight.shadow.camera.far = 1.5;
    const d = 0.25;
    this.keyLight.shadow.camera.left = -d;
    this.keyLight.shadow.camera.right = d;
    this.keyLight.shadow.camera.top = d;
    this.keyLight.shadow.camera.bottom = -d;
    this.keyLight.shadow.bias = -0.0005;
    this.scene.add(this.keyLight);

    this.rimLight = new THREE.PointLight(0x38bdf8, 1.8, 1.2, 1.4);
    this.rimLight.position.set(-0.1, 0.08, -0.05);
    this.scene.add(this.rimLight);

    this.warmLight = new THREE.PointLight(0xf59e0b, 1.5, 1.2, 1.4);
    this.warmLight.position.set(0.1, -0.08, 0.08);
    this.scene.add(this.warmLight);

    this.roomGroup = new THREE.Group();
    this.scene.add(this.roomGroup);

    this.contentGroup = new THREE.Group();
    this.scene.add(this.contentGroup);
  }

  /**
   * Build the recessed architectural grid room whose front opening matches exact
   * physical screen dimensions (W x H at z = 0).
   */
  _buildRoom() {
    // Clear previous geometry cleanly
    while (this.roomGroup.children.length > 0) {
      const child = this.roomGroup.children.pop();
      child.geometry?.dispose?.();
      if (Array.isArray(child.material)) {
        child.material.forEach((m) => m.dispose?.());
      } else {
        child.material?.dispose?.();
      }
    }

    const W = this.widthMm / 1000;
    const H = this.heightMm / 1000;
    const minDim = Math.min(W, H);
    const depth = Math.max(W, H) * 1.9;

    // 1. Matte dark box interior walls (BackSide) that catch shadows and ground floating models
    const boxGeo = new THREE.BoxGeometry(W, H, depth);
    const wallMat = new THREE.MeshStandardMaterial({
      color: 0x0b1017,
      roughness: 0.88,
      metalness: 0.12,
      side: THREE.BackSide,
    });
    const boxMesh = new THREE.Mesh(boxGeo, wallMat);
    boxMesh.position.set(0, 0, -depth * 0.5);
    boxMesh.receiveShadow = true;
    this.roomGroup.add(boxMesh);

    // 2. Crisp perspective grid lines on all 4 walls + back wall
    const positions = [];
    const colors = [];

    const cFront = new THREE.Color(0x38bdf8); // Bright cyan near screen glass
    const cBack = new THREE.Color(0x0f2942);  // Deep slate-blue at back wall
    const cWarm = new THREE.Color(0xf59e0b);  // Subtle warm accent at z = 0 aperture

    const pushSeg = (x1, y1, z1, x2, y2, z2, col1, col2) => {
      positions.push(x1, y1, z1, x2, y2, z2);
      colors.push(col1.r, col1.g, col1.b, col2.r, col2.g, col2.b);
    };

    const colorAtZ = (z) => {
      const t = Math.max(0, Math.min(1, -z / depth));
      return cFront.clone().lerp(cBack, t * 0.85);
    };

    const halfW = W * 0.5;
    const halfH = H * 0.5;
    const cols = Math.max(4, Math.round(W / (minDim / 6)));
    const rows = Math.max(4, Math.round(H / (minDim / 6)));
    const slices = Math.max(8, Math.round(depth / (minDim / 5)));

    // Depth rings (parallel to screen plane z = -k * step)
    for (let s = 0; s <= slices; s++) {
      const z = -(s / slices) * depth;
      const col = s === 0 ? cWarm : colorAtZ(z);
      pushSeg(-halfW, -halfH, z, halfW, -halfH, z, col, col);
      pushSeg(halfW, -halfH, z, halfW, halfH, z, col, col);
      pushSeg(halfW, halfH, z, -halfW, halfH, z, col, col);
      pushSeg(-halfW, halfH, z, -halfW, -halfH, z, col, col);
    }

    // Longitudinal rails along floor & ceiling
    for (let i = 0; i <= cols; i++) {
      const x = -halfW + (i / cols) * W;
      pushSeg(x, -halfH, 0, x, -halfH, -depth, cFront, cBack);
      pushSeg(x, halfH, 0, x, halfH, -depth, cFront, cBack);
      // Back wall vertical grid
      pushSeg(x, -halfH, -depth, x, halfH, -depth, cBack, cBack);
    }

    // Longitudinal rails along left & right walls
    for (let j = 0; j <= rows; j++) {
      const y = -halfH + (j / rows) * H;
      pushSeg(-halfW, y, 0, -halfW, y, -depth, cFront, cBack);
      pushSeg(halfW, y, 0, halfW, y, -depth, cFront, cBack);
      // Back wall horizontal grid
      pushSeg(-halfW, y, -depth, halfW, y, -depth, cBack, cBack);
    }

    const gridGeo = new THREE.BufferGeometry();
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    gridGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

    const gridMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
    });
    const gridLines = new THREE.LineSegments(gridGeo, gridMat);
    this.roomGroup.add(gridLines);

    // 3. Subtle floating depth-calibration corner brackets protruding slightly IN FRONT of z = 0
    //    so pop-out parallax is immediately legible at the frame perimeter
    const popZ = minDim * 0.14;
    const tick = minDim * 0.08;
    const popPos = [];
    const corners = [
      [-halfW * 0.72, halfH * 0.72],
      [halfW * 0.72, halfH * 0.72],
      [halfW * 0.72, -halfH * 0.72],
      [-halfW * 0.72, -halfH * 0.72],
    ];
    for (const [cx, cy] of corners) {
      const sx = cx > 0 ? -1 : 1;
      const sy = cy > 0 ? -1 : 1;
      popPos.push(cx, cy, popZ, cx + sx * tick, cy, popZ);
      popPos.push(cx, cy, popZ, cx, cy + sy * tick, popZ);
      popPos.push(cx, cy, 0, cx, cy, popZ);
    }
    const popGeo = new THREE.BufferGeometry();
    popGeo.setAttribute('position', new THREE.Float32BufferAttribute(popPos, 3));
    const popMat = new THREE.LineBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.55,
    });
    this.roomGroup.add(new THREE.LineSegments(popGeo, popMat));
  }

  /**
   * Build the built-in showcase 3D models scaled proportionally to the physical screen size.
   */
  _buildDefaultScenes() {
    const minDim = Math.min(this.widthMm, this.heightMm) / 1000;
    const unit = minDim * 0.34;

    // --- Preset 1: Kinetic Gyroscope + Pop-Out Satellites ---
    this.gyroGroup = new THREE.Group();
    this.gyroGroup.position.set(0, 0, -minDim * 0.22);

    const metalMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      metalness: 0.88,
      roughness: 0.18,
    });
    const accentMat = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      metalness: 0.75,
      roughness: 0.24,
      emissive: 0x78350f,
      emissiveIntensity: 0.35,
    });
    const coreMat = new THREE.MeshPhysicalMaterial({
      color: 0x38bdf8,
      emissive: 0x0369a1,
      emissiveIntensity: 0.6,
      metalness: 0.2,
      roughness: 0.1,
      clearcoat: 1.0,
      clearcoatRoughness: 0.08,
    });

    this.gyroOuter = new THREE.Mesh(new THREE.TorusGeometry(unit * 1.05, unit * 0.055, 24, 96), metalMat);
    this.gyroOuter.castShadow = true;
    this.gyroGroup.add(this.gyroOuter);

    this.gyroMid = new THREE.Mesh(new THREE.TorusGeometry(unit * 0.78, unit * 0.048, 20, 72), accentMat);
    this.gyroMid.castShadow = true;
    this.gyroGroup.add(this.gyroMid);

    this.gyroInner = new THREE.Mesh(new THREE.OctahedronGeometry(unit * 0.42, 0), coreMat);
    this.gyroInner.castShadow = true;
    this.gyroGroup.add(this.gyroInner);

    // Pop-out orbiting beacon that intentionally crosses z = 0 OUT IN FRONT of the screen!
    this.popOrbitGroup = new THREE.Group();
    this.popOrbitGroup.position.set(0, 0, 0);
    const orbGeo = new THREE.SphereGeometry(unit * 0.16, 24, 24);
    const orbMat = new THREE.MeshStandardMaterial({
      color: 0xfef3c7,
      emissive: 0xf59e0b,
      emissiveIntensity: 0.9,
      metalness: 0.4,
      roughness: 0.2,
    });
    this.popOrb1 = new THREE.Mesh(orbGeo, orbMat);
    this.popOrb1.position.set(0, 0, minDim * 0.28); // Reaches z > 0 (in front of screen!)
    this.popOrb1.castShadow = true;
    this.popOrbitGroup.add(this.popOrb1);

    const orb2Mat = new THREE.MeshStandardMaterial({
      color: 0xe0f2fe,
      emissive: 0x38bdf8,
      emissiveIntensity: 0.9,
      metalness: 0.3,
      roughness: 0.2,
    });
    this.popOrb2 = new THREE.Mesh(new THREE.SphereGeometry(unit * 0.12, 20, 20), orb2Mat);
    this.popOrb2.position.set(unit * 0.65, 0, minDim * 0.16);
    this.popOrbitGroup.add(this.popOrb2);

    this.gyroGroup.add(this.popOrbitGroup);

    // --- Preset 2: Layered Spatial Monoliths (Deep -> Pop-out depth staircase) ---
    this.terrariumGroup = new THREE.Group();
    const layers = [
      { z: -minDim * 0.95, x: -unit * 0.7, y: unit * 0.45, s: unit * 0.48, color: 0x0ea5e9 },
      { z: -minDim * 0.7, x: unit * 0.68, y: -unit * 0.35, s: unit * 0.44, color: 0x14b8a6 },
      { z: -minDim * 0.42, x: -unit * 0.55, y: -unit * 0.55, s: unit * 0.36, color: 0x38bdf8 },
      { z: -minDim * 0.2, x: 0, y: 0, s: unit * 0.55, color: 0xf8fafc },
      { z: minDim * 0.18, x: unit * 0.32, y: unit * 0.28, s: unit * 0.24, color: 0xf59e0b }, // Pops OUT in front of screen!
    ];
    this.terrariumItems = [];
    for (let i = 0; i < layers.length; i++) {
      const cfg = layers[i];
      const geo = i === 3
        ? new THREE.IcosahedronGeometry(cfg.s, 0)
        : i === 4
          ? new THREE.TorusKnotGeometry(cfg.s * 0.62, cfg.s * 0.2, 64, 12)
          : new THREE.BoxGeometry(cfg.s, cfg.s, cfg.s);
      const mat = new THREE.MeshStandardMaterial({
        color: cfg.color,
        metalness: i >= 3 ? 0.75 : 0.45,
        roughness: 0.22,
        emissive: cfg.color,
        emissiveIntensity: i === 4 ? 0.35 : 0.12,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(cfg.x, cfg.y, cfg.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.terrariumGroup.add(mesh);
      this.terrariumItems.push({ mesh, baseY: cfg.y, phase: i * 1.3 });
    }
  }

  /**
   * Update physical screen dimensions (mm) and rebuild the aligned room & scene proportions.
   */
  setPhysicalSize(widthMm, heightMm) {
    const changed =
      Math.abs(widthMm - this.widthMm) > 0.2 || Math.abs(heightMm - this.heightMm) > 0.2;
    this.widthMm = Math.max(30, widthMm);
    this.heightMm = Math.max(30, heightMm);

    this.renderer.setSize(window.innerWidth, window.innerHeight, false);

    if (changed) {
      this._buildRoom();
      const prevPreset = this.scenePreset;
      const savedCustom = this.customModelRoot;
      this.contentGroup.clear();
      this._buildDefaultScenes();
      this.customModelRoot = savedCustom;
      if (savedCustom) {
        this._fitCustomModel(savedCustom);
      }
      this.setScenePreset(prevPreset);
    }
  }

  setScenePreset(preset) {
    this.scenePreset = preset;
    this.contentGroup.clear();
    if (preset === 'gyro') {
      this.contentGroup.add(this.gyroGroup);
    } else if (preset === 'terrarium') {
      this.contentGroup.add(this.terrariumGroup);
    } else if (preset === 'custom' && this.customModelRoot) {
      this.contentGroup.add(this.customModelRoot);
    } else {
      this.scenePreset = 'gyro';
      this.contentGroup.add(this.gyroGroup);
    }
  }

  /**
   * Load a user-provided .glb / .gltf File via drag-and-drop or file picker.
   */
  async loadCustomGltfFile(file) {
    const arrayBuffer = await file.arrayBuffer();
    return new Promise((resolve, reject) => {
      this.gltfLoader.parse(
        arrayBuffer,
        '',
        (gltf) => {
          const root = new THREE.Group();
          const model = gltf.scene || gltf.scenes[0];
          model.traverse((obj) => {
            if (obj.isMesh) {
              obj.castShadow = true;
              obj.receiveShadow = true;
            }
          });
          root.add(model);
          this._fitCustomModel(root);

          if (this.customMixer) {
            this.customMixer.stopAllAction();
            this.customMixer = null;
          }
          if (gltf.animations && gltf.animations.length > 0) {
            this.customMixer = new THREE.AnimationMixer(model);
            for (const clip of gltf.animations) {
              this.customMixer.clipAction(clip).play();
            }
          }

          this.customModelRoot = root;
          this.setScenePreset('custom');
          resolve({ name: file.name, animations: gltf.animations?.length || 0 });
        },
        (err) => reject(err)
      );
    });
  }

  _fitCustomModel(root) {
    root.position.set(0, 0, 0);
    root.scale.set(1, 1, 1);
    const box = new THREE.Box3().setFromObject(root);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    const maxExtent = Math.max(size.x, size.y, size.z) || 1;
    const minScreenM = Math.min(this.widthMm, this.heightMm) / 1000;
    const targetSize = minScreenM * 0.78;
    const scale = targetSize / maxExtent;

    root.scale.setScalar(scale);
    // Center in XY, recessed slightly so front portion pops gently past z = 0
    root.position.set(
      -center.x * scale,
      -center.y * scale,
      -center.z * scale - minScreenM * 0.16
    );
  }

  /**
   * Set the target viewer/camera eye position in Display World mm.
   */
  setEyePoseMm(x, y, z, immediate = false) {
    this.targetEyeMm.x = x;
    this.targetEyeMm.y = y;
    this.targetEyeMm.z = Math.max(60, z);
    if (immediate) {
      this.renderEyeMm = { ...this.targetEyeMm };
    }
  }

  /**
   * Apply Robert Kooima's Generalized Perspective Projection (Off-Axis Frustum).
   * Screen lies on z = 0: [-W/2, +W/2] x [-H/2, +H/2].
   */
  _updateOffAxisCamera() {
    const W = this.widthMm / 1000;
    const H = this.heightMm / 1000;

    const ex = this.renderEyeMm.x / 1000;
    const ey = this.renderEyeMm.y / 1000;
    const ez = Math.max(0.06, this.renderEyeMm.z / 1000);

    // Place camera at eye position looking strictly perpendicular to screen (-Z)
    this.camera.position.set(ex, ey, ez);
    this.camera.quaternion.identity();
    this.camera.updateMatrixWorld();

    // Near plane safely in front of eye, far plane deep behind virtual box
    const near = Math.min(0.02, ez * 0.15);
    const far = 8.0;
    const scale = near / ez;

    const left = (-W * 0.5 - ex) * scale;
    const right = (W * 0.5 - ex) * scale;
    const bottom = (-H * 0.5 - ey) * scale;
    const top = (H * 0.5 - ey) * scale;

    // Three.js Matrix4.makePerspective signature: (left, right, top, bottom, near, far)
    this.camera.projectionMatrix.makePerspective(left, right, top, bottom, near, far);
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
  }

  start() {
    if (this.rafId !== null) return;
    this.lastFrameMs = performance.now();
    const tick = (now) => {
      this.rafId = requestAnimationFrame(tick);
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameMs) / 1000));
      this.lastFrameMs = now;

      // FPS tracking
      this._fpsFrames++;
      this._fpsAccumMs += dt * 1000;
      if (this._fpsAccumMs >= 500) {
        this.fps = Math.round((this._fpsFrames * 1000) / this._fpsAccumMs);
        this._fpsFrames = 0;
        this._fpsAccumMs = 0;
      }

      // Micro-interpolate pose at display refresh rate for buttery 60/120Hz motion
      const smoothFactor = 1 - Math.exp(-dt * 28);
      this.renderEyeMm.x += (this.targetEyeMm.x - this.renderEyeMm.x) * smoothFactor;
      this.renderEyeMm.y += (this.targetEyeMm.y - this.renderEyeMm.y) * smoothFactor;
      this.renderEyeMm.z += (this.targetEyeMm.z - this.renderEyeMm.z) * smoothFactor;

      // Animate showcase 3D objects
      const t = now * 0.001;
      if (this.scenePreset === 'gyro' && this.gyroOuter) {
        this.gyroOuter.rotation.x = t * 0.45;
        this.gyroOuter.rotation.y = t * 0.32;
        this.gyroMid.rotation.y = -t * 0.72;
        this.gyroMid.rotation.z = t * 0.4;
        this.gyroInner.rotation.x = -t * 0.6;
        this.gyroInner.rotation.y = t * 0.85;
        this.popOrbitGroup.rotation.y = t * 0.65;
        this.popOrbitGroup.rotation.x = Math.sin(t * 0.5) * 0.22;
      } else if (this.scenePreset === 'terrarium' && this.terrariumItems) {
        for (const item of this.terrariumItems) {
          item.mesh.rotation.x = t * 0.35 + item.phase;
          item.mesh.rotation.y = t * 0.5 + item.phase;
          item.mesh.position.y = item.baseY + Math.sin(t * 1.1 + item.phase) * 0.004;
        }
      } else if (this.scenePreset === 'custom') {
        if (this.customMixer) {
          this.customMixer.update(dt);
        } else if (this.customModelRoot) {
          this.customModelRoot.rotation.y = Math.sin(t * 0.45) * 0.45;
        }
      }

      this._updateOffAxisCamera();
      this.renderer.render(this.scene, this.camera);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  destroy() {
    this.stop();
    this.renderer.dispose();
  }
}
