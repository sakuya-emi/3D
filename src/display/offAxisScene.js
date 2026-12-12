/**
 * Three.js Generalized Perspective Projection (Kooima Off-Axis Projection) Renderer.
 *
 * Designed specifically for maximum naked-eye / smartphone-camera 3D depth perception:
 * - High-contrast lit architectural chamber with procedural depth-shaded tile textures
 *   (prevents smartphone cameras from crushing dark room walls to black).
 * - Continuous depth cues from deep back wall -> midground pedestal + floor contact shadow
 *   -> screen glass aperture (z = 0) -> bold protruding targets in front of the glass (z > 0).
 * - All built-in models stay completely stationary so every pixel shift is pure camera parallax.
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export class OffAxisDisplayScene {
  constructor(canvas) {
    this.canvas = canvas;
    this.widthMm = 64.5;
    this.heightMm = 139.5;
    this.parallaxGain = 1.0;
    this.zScale = 1.0;
    this.minZMm = 130;

    // Eye pose in mm (target vs smoothly rendered at display refresh rate)
    this.targetEyeMm = { x: 0, y: 0, z: 380 };
    this.renderEyeMm = { x: 0, y: 0, z: 380 };

    this.scenePreset = 'diorama';
    this.gltfLoader = new GLTFLoader();
    this.customModelRoot = null;
    this.customMixer = null;

    this.rafId = null;
    this.lastFrameMs = performance.now();
    this.fps = 60;
    this._fpsFrames = 0;
    this._fpsAccumMs = 0;

    this._initThree();
    this._buildTextures();
    this._buildRoom();
    this._buildDefaultScenes();
    this.setScenePreset('diorama');
  }

  _initThree() {
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    // Cap pixelRatio at 1.5 for crisp visuals and sustained 60fps on mobile GPUs
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.shadowMap.enabled = false;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.18;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0b111a);

    // Camera matrix is updated every frame with Kooima off-axis frustum
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 10);
    this.camera.matrixAutoUpdate = true;

    // Crisp multi-directional studio lighting (high readability on phone cameras)
    const hemi = new THREE.HemisphereLight(0xf0f7ff, 0x1e293b, 1.05);
    this.scene.add(hemi);

    this.keyLight = new THREE.DirectionalLight(0xfffaf0, 1.9);
    this.keyLight.position.set(0.22, 0.32, 0.45);
    this.scene.add(this.keyLight);

    this.fillLight = new THREE.DirectionalLight(0x7dd3fc, 0.95);
    this.fillLight.position.set(-0.28, -0.1, 0.25);
    this.scene.add(this.fillLight);

    this.roomGroup = new THREE.Group();
    this.scene.add(this.roomGroup);

    this.contentGroup = new THREE.Group();
    this.scene.add(this.contentGroup);
  }

  /**
   * Generate crisp procedural textures so the recessed 3D walls remain vividly legible
   * on smartphone camera recordings (no black-crush!) at zero extra network cost.
   */
  _buildTextures() {
    this.wallTex = this._makeWallGridTexture({ brightEdge: true });
    this.backTex = this._makeBackWallTexture();
    this.floorTex = this._makeFloorTexture();
    this.targetTex = this._makeTargetTexture('#ef4444', '#ffffff');
    this.targetAmberTex = this._makeTargetTexture('#f59e0b', '#ffffff');
    this.shadowTex = this._makeSoftShadowTexture();
  }

  _makeWallGridTexture() {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d');

    // Front-to-back atmospheric depth gradient (u=0 -> back deep, u=1 -> bright front glass)
    const grad = ctx.createLinearGradient(0, 0, 256, 0);
    grad.addColorStop(0.0, '#131d2b');
    grad.addColorStop(0.45, '#223247');
    grad.addColorStop(1.0, '#364c69');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 256, 256);

    // Subtle alternating architectural panel bands
    ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
    for (let i = 0; i < 8; i += 2) {
      ctx.fillRect(i * 32, 0, 32, 256);
    }

    // Crisp bright perspective grid lines
    ctx.strokeStyle = 'rgba(186, 224, 255, 0.48)';
    ctx.lineWidth = 2;
    for (let i = 0; i <= 8; i++) {
      const p = i * 32;
      ctx.beginPath();
      ctx.moveTo(p, 0);
      ctx.lineTo(p, 256);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(0, p);
      ctx.lineTo(256, p);
      ctx.stroke();
    }

    // Bright cyan edge highlight right at the front window rim (x=254)
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(251, 0, 5, 256);

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  _makeFloorTexture() {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d');

    // Checkerboard studio floor with front-to-back depth falloff (y=0 back, y=256 front)
    const step = 32;
    for (let y = 0; y < 8; y++) {
      const depthT = y / 7; // 0 = back, 1 = front
      const light = Math.round(32 + depthT * 36);
      const dark = Math.round(20 + depthT * 24);
      for (let x = 0; x < 8; x++) {
        const v = (x + y) % 2 === 0 ? light : dark;
        ctx.fillStyle = `rgb(${v}, ${Math.round(v * 1.18)}, ${Math.round(v * 1.42)})`;
        ctx.fillRect(x * step, y * step, step, step);
      }
    }

    ctx.strokeStyle = 'rgba(186, 224, 255, 0.35)';
    ctx.lineWidth = 1.5;
    for (let i = 0; i <= 8; i++) {
      ctx.beginPath();
      ctx.moveTo(i * step, 0);
      ctx.lineTo(i * step, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i * step);
      ctx.lineTo(256, i * step);
      ctx.stroke();
    }

    // Front glass highlight
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(0, 251, 256, 5);

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  _makeBackWallTexture() {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d');

    ctx.fillStyle = '#152030';
    ctx.fillRect(0, 0, 256, 256);

    const step = 32;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        if ((x + y) % 2 === 0) {
          ctx.fillStyle = '#1c2b40';
          ctx.fillRect(x * step, y * step, step, step);
        }
      }
    }

    ctx.strokeStyle = 'rgba(148, 197, 240, 0.38)';
    ctx.lineWidth = 2;
    for (let i = 0; i <= 8; i++) {
      ctx.beginPath();
      ctx.moveTo(i * step, 0);
      ctx.lineTo(i * step, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i * step);
      ctx.lineTo(256, i * step);
      ctx.stroke();
    }

    // Center depth crosshair on back wall for instant parallax reference
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.65)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(128, 128, 44, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(96, 128);
    ctx.lineTo(160, 128);
    ctx.moveTo(128, 96);
    ctx.lineTo(128, 160);
    ctx.stroke();

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _makeTargetTexture(ringColor, baseColor) {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d');
    const r = 64;
    const bands = [
      { rad: 62, col: ringColor },
      { rad: 47, col: baseColor },
      { rad: 33, col: ringColor },
      { rad: 19, col: baseColor },
      { rad: 9, col: ringColor },
    ];
    ctx.clearRect(0, 0, 128, 128);
    for (const b of bands) {
      ctx.fillStyle = b.col;
      ctx.beginPath();
      ctx.arc(r, r, b.rad, 0, Math.PI * 2);
      ctx.fill();
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _makeSoftShadowTexture() {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d');
    const grad = ctx.createRadialGradient(64, 64, 6, 64, 64, 60);
    grad.addColorStop(0, 'rgba(2, 6, 12, 0.72)');
    grad.addColorStop(0.55, 'rgba(2, 6, 12, 0.32)');
    grad.addColorStop(1, 'rgba(2, 6, 12, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
    return new THREE.CanvasTexture(c);
  }

  /**
   * Build the recessed bright-grid architectural room whose front opening matches exact
   * physical screen dimensions (W x H at z = 0).
   */
  _buildRoom() {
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
    const depth = Math.max(W, H) * 1.95;
    const halfW = W * 0.5;
    const halfH = H * 0.5;

    // 5 individual lit walls with front-to-back depth gradient textures
    const leftWallMat = new THREE.MeshBasicMaterial({ map: this.wallTex });
    const leftWall = new THREE.Mesh(new THREE.PlaneGeometry(depth, H), leftWallMat);
    leftWall.position.set(-halfW, 0, -depth * 0.5);
    leftWall.rotation.y = Math.PI * 0.5; // u=0 at -depth (back), u=1 at 0 (front)
    this.roomGroup.add(leftWall);

    const rightWallTex = this.wallTex.clone();
    rightWallTex.needsUpdate = true;
    rightWallTex.wrapS = THREE.RepeatWrapping;
    rightWallTex.repeat.x = -1;
    const rightWall = new THREE.Mesh(
      new THREE.PlaneGeometry(depth, H),
      new THREE.MeshBasicMaterial({ map: rightWallTex })
    );
    rightWall.position.set(halfW, 0, -depth * 0.5);
    rightWall.rotation.y = -Math.PI * 0.5;
    this.roomGroup.add(rightWall);

    const floorMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(W, depth),
      new THREE.MeshBasicMaterial({ map: this.floorTex })
    );
    floorMesh.position.set(0, -halfH, -depth * 0.5);
    floorMesh.rotation.x = -Math.PI * 0.5;
    this.roomGroup.add(floorMesh);

    const ceilTex = this.floorTex.clone();
    ceilTex.needsUpdate = true;
    ceilTex.wrapT = THREE.RepeatWrapping;
    ceilTex.repeat.y = -1;
    const ceilMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(W, depth),
      new THREE.MeshBasicMaterial({ map: ceilTex, color: 0xbfd7f0 })
    );
    ceilMesh.position.set(0, halfH, -depth * 0.5);
    ceilMesh.rotation.x = Math.PI * 0.5;
    this.roomGroup.add(ceilMesh);

    const backWall = new THREE.Mesh(
      new THREE.PlaneGeometry(W, H),
      new THREE.MeshBasicMaterial({ map: this.backTex })
    );
    backWall.position.set(0, 0, -depth);
    this.roomGroup.add(backWall);

    // Physical 3D architectural depth ribs recessed along the room walls
    const ribMat = new THREE.MeshStandardMaterial({
      color: 0x475e7a,
      metalness: 0.4,
      roughness: 0.45,
    });
    const ribThick = minDim * 0.032;
    for (const frac of [0.28, 0.58, 0.85]) {
      const rz = -depth * frac;
      const sideRibGeo = new THREE.BoxGeometry(ribThick, H * 0.98, ribThick);
      const ribL = new THREE.Mesh(sideRibGeo, ribMat);
      ribL.position.set(-halfW + ribThick * 0.5, 0, rz);
      this.roomGroup.add(ribL);

      const ribR = new THREE.Mesh(sideRibGeo, ribMat);
      ribR.position.set(halfW - ribThick * 0.5, 0, rz);
      this.roomGroup.add(ribR);
    }

    // Crisp luminous window aperture frame locked exactly to the glass plane (z = 0)
    const rimPos = [
      -halfW, -halfH, -0.0005, halfW, -halfH, -0.0005,
      halfW, -halfH, -0.0005, halfW, halfH, -0.0005,
      halfW, halfH, -0.0005, -halfW, halfH, -0.0005,
      -halfW, halfH, -0.0005, -halfW, -halfH, -0.0005,
    ];
    const rimGeo = new THREE.BufferGeometry();
    rimGeo.setAttribute('position', new THREE.Float32BufferAttribute(rimPos, 3));
    this.roomGroup.add(
      new THREE.LineSegments(rimGeo, new THREE.LineBasicMaterial({ color: 0x38bdf8 }))
    );

    this.roomDepth = depth;
  }

  /**
   * Build stationary 3D showcase scenes spanning deep interior -> glass -> pop-out foreground.
   */
  _buildDefaultScenes() {
    const W = this.widthMm / 1000;
    const H = this.heightMm / 1000;
    const minDim = Math.min(W, H);
    const halfH = H * 0.5;
    const depth = this.roomDepth || Math.max(W, H) * 1.95;
    const unit = minDim * 0.34;

    // =========================================================================
    // Preset 1 (Default): Spatial Depth Stage (Johnny Lee / Sony ELF-MN1 Style)
    // Protruding target discs on slender rods + grounded midground monument
    // =========================================================================
    this.dioramaGroup = new THREE.Group();

    const rodMat = new THREE.MeshStandardMaterial({
      color: 0xcbd5e1,
      metalness: 0.78,
      roughness: 0.25,
    });

    // Helper: creates a crisp target disc mounted on a horizontal rod extending from the back wall
    const addTargetOnRod = (x, y, zFront, radius, tex, isPopOut = false) => {
      const rodLen = zFront - (-depth);
      const rodGeo = new THREE.CylinderGeometry(minDim * 0.011, minDim * 0.011, rodLen, 10);
      rodGeo.rotateX(Math.PI * 0.5);
      const rod = new THREE.Mesh(rodGeo, rodMat);
      rod.position.set(x, y, -depth + rodLen * 0.5);
      this.dioramaGroup.add(rod);

      // Backing rim cylinder + front face bullseye disc
      const rimGeo = new THREE.CylinderGeometry(radius, radius, minDim * 0.028, 28);
      rimGeo.rotateX(Math.PI * 0.5);
      const rimMat = new THREE.MeshStandardMaterial({
        color: isPopOut ? 0xf8fafc : 0x94a3b8,
        metalness: 0.35,
        roughness: 0.35,
      });
      const disc = new THREE.Mesh(rimGeo, rimMat);
      disc.position.set(x, y, zFront);
      this.dioramaGroup.add(disc);

      const face = new THREE.Mesh(
        new THREE.CircleGeometry(radius * 0.96, 28),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true })
      );
      face.position.set(x, y, zFront + minDim * 0.015);
      this.dioramaGroup.add(face);
    };

    // 1. Center hero target protruding BOLDLY OUT IN FRONT of the screen glass (z > 0)!
    addTargetOnRod(0, minDim * 0.04, minDim * 0.34, minDim * 0.16, this.targetTex, true);

    // 2. Upper-left target protruding slightly out of the glass (z = +0.16 * minDim)
    addTargetOnRod(-W * 0.24, H * 0.2, minDim * 0.16, minDim * 0.125, this.targetAmberTex, true);

    // 3. Lower-right target sitting right inside the screen glass (z = -0.24 * minDim)
    addTargetOnRod(W * 0.22, -H * 0.18, -minDim * 0.24, minDim * 0.135, this.targetTex, false);

    // 4. Deep recessed upper-right target (z = -0.95 * minDim)
    addTargetOnRod(W * 0.2, H * 0.24, -minDim * 0.95, minDim * 0.15, this.targetAmberTex, false);

    // 5. Deep recessed lower-left architectural cube on a floor pedestal + contact shadow!
    const pedX = -W * 0.18;
    const pedZ = -minDim * 0.65;
    const pedH = H * 0.24;
    const pedMesh = new THREE.Mesh(
      new THREE.BoxGeometry(minDim * 0.28, pedH, minDim * 0.28),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.2, roughness: 0.45 })
    );
    pedMesh.position.set(pedX, -halfH + pedH * 0.5, pedZ);
    this.dioramaGroup.add(pedMesh);

    const gemMesh = new THREE.Mesh(
      new THREE.OctahedronGeometry(minDim * 0.15, 0),
      new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0369a1,
        emissiveIntensity: 0.45,
        metalness: 0.4,
        roughness: 0.16,
      })
    );
    gemMesh.position.set(pedX, -halfH + pedH + minDim * 0.17, pedZ);
    gemMesh.rotation.set(0.35, 0.6, 0.15);
    this.dioramaGroup.add(gemMesh);

    // Soft grounded floor contact shadow under the pedestal
    const shadowDisc = new THREE.Mesh(
      new THREE.PlaneGeometry(minDim * 0.55, minDim * 0.55),
      new THREE.MeshBasicMaterial({ map: this.shadowTex, transparent: true, depthWrite: false })
    );
    shadowDisc.rotation.x = -Math.PI * 0.5;
    shadowDisc.position.set(pedX, -halfH + 0.0005, pedZ);
    this.dioramaGroup.add(shadowDisc);

    // =========================================================================
    // Preset 2: Static Kinetic Gyroscope + Pop-Out Beacons
    // =========================================================================
    this.gyroGroup = new THREE.Group();
    this.gyroGroup.position.set(0, 0, -minDim * 0.45);

    const metalMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      metalness: 0.85,
      roughness: 0.2,
    });
    const accentMat = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      metalness: 0.72,
      roughness: 0.24,
      emissive: 0x78350f,
      emissiveIntensity: 0.35,
    });
    const coreMat = new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      emissive: 0x0369a1,
      emissiveIntensity: 0.55,
      metalness: 0.35,
      roughness: 0.14,
    });

    this.gyroOuter = new THREE.Mesh(new THREE.TorusGeometry(unit * 1.08, unit * 0.055, 16, 56), metalMat);
    this.gyroOuter.rotation.set(0.42, 0.35, 0);
    this.gyroGroup.add(this.gyroOuter);

    this.gyroMid = new THREE.Mesh(new THREE.TorusGeometry(unit * 0.78, unit * 0.048, 14, 48), accentMat);
    this.gyroMid.rotation.set(-0.28, 0.72, 0.35);
    this.gyroGroup.add(this.gyroMid);

    this.gyroInner = new THREE.Mesh(new THREE.OctahedronGeometry(unit * 0.42, 0), coreMat);
    this.gyroInner.rotation.set(0.45, 0.65, 0.2);
    this.gyroGroup.add(this.gyroInner);

    // Stem connecting gyro center to a protruding amber orb IN FRONT of z = 0
    const popStemLen = minDim * 0.72;
    const popStemGeo = new THREE.CylinderGeometry(minDim * 0.01, minDim * 0.01, popStemLen, 10);
    popStemGeo.rotateX(Math.PI * 0.5);
    const popStem = new THREE.Mesh(popStemGeo, rodMat);
    popStem.position.set(0, 0, popStemLen * 0.5);
    this.gyroGroup.add(popStem);

    const orbMat = new THREE.MeshStandardMaterial({
      color: 0xfef3c7,
      emissive: 0xf59e0b,
      emissiveIntensity: 0.85,
      metalness: 0.35,
      roughness: 0.2,
    });
    const popOrb = new THREE.Mesh(new THREE.SphereGeometry(unit * 0.2, 16, 16), orbMat);
    popOrb.position.set(0, 0, popStemLen); // Reaches z = +0.27 * minDim IN FRONT of screen!
    this.gyroGroup.add(popOrb);

    const gyroShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(minDim * 0.75, minDim * 0.75),
      new THREE.MeshBasicMaterial({ map: this.shadowTex, transparent: true, depthWrite: false })
    );
    gyroShadow.rotation.x = -Math.PI * 0.5;
    gyroShadow.position.set(0, -halfH + 0.0005, 0);
    this.gyroGroup.add(gyroShadow);

    // =========================================================================
    // Preset 3: Layered Depth Monoliths (Static staircase deep -> pop-out)
    // =========================================================================
    this.terrariumGroup = new THREE.Group();
    const layers = [
      { z: -minDim * 1.25, x: -unit * 0.68, y: unit * 0.45, s: unit * 0.5, color: 0x0ea5e9 },
      { z: -minDim * 0.85, x: unit * 0.66, y: -unit * 0.35, s: unit * 0.45, color: 0x14b8a6 },
      { z: -minDim * 0.48, x: -unit * 0.52, y: -unit * 0.52, s: unit * 0.38, color: 0x38bdf8 },
      { z: -minDim * 0.18, x: 0, y: 0, s: unit * 0.52, color: 0xf8fafc },
      { z: minDim * 0.26, x: unit * 0.28, y: unit * 0.24, s: unit * 0.26, color: 0xf59e0b },
    ];
    for (let i = 0; i < layers.length; i++) {
      const cfg = layers[i];
      const geo = i === 3
        ? new THREE.IcosahedronGeometry(cfg.s, 0)
        : i === 4
          ? new THREE.TorusKnotGeometry(cfg.s * 0.62, cfg.s * 0.2, 48, 10)
          : new THREE.BoxGeometry(cfg.s, cfg.s, cfg.s);
      const mat = new THREE.MeshStandardMaterial({
        color: cfg.color,
        metalness: i >= 3 ? 0.65 : 0.35,
        roughness: 0.25,
        emissive: cfg.color,
        emissiveIntensity: i === 4 ? 0.3 : 0.1,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(cfg.x, cfg.y, cfg.z);
      mesh.rotation.set(0.35 + i * 0.28, 0.55 + i * 0.35, 0.12);
      this.terrariumGroup.add(mesh);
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

  setParallaxGain(gain) {
    this.parallaxGain = Math.max(0.5, Math.min(2.0, Number(gain) || 1.0));
  }

  setCloseUpCorrection({ zScale, minZMm } = {}) {
    if (zScale != null) this.zScale = Math.max(0.6, Math.min(2.2, Number(zScale) || 1.0));
    if (minZMm != null) this.minZMm = Math.max(60, Math.min(350, Number(minZMm) || 130));
  }

  setScenePreset(preset) {
    this.scenePreset = preset;
    this.contentGroup.clear();
    if (preset === 'diorama') {
      this.contentGroup.add(this.dioramaGroup);
    } else if (preset === 'gyro') {
      this.contentGroup.add(this.gyroGroup);
    } else if (preset === 'terrarium') {
      this.contentGroup.add(this.terrariumGroup);
    } else if (preset === 'custom' && this.customModelRoot) {
      this.contentGroup.add(this.customModelRoot);
    } else {
      this.scenePreset = 'diorama';
      this.contentGroup.add(this.dioramaGroup);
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
    root.position.set(
      -center.x * scale,
      -center.y * scale,
      -center.z * scale - minScreenM * 0.25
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

    const ex = (this.renderEyeMm.x / 1000) * this.parallaxGain;
    const ey = (this.renderEyeMm.y / 1000) * this.parallaxGain;
    const scaledZMm = Math.max(this.minZMm, this.renderEyeMm.z * this.zScale);
    const ez = Math.max(0.06, scaledZMm / 1000);

    // Camera stays strictly parallel to the physical screen plane (looking along -Z)
    this.camera.position.set(ex, ey, ez);
    this.camera.quaternion.identity();
    this.camera.updateMatrixWorld();

    const near = Math.min(0.015, ez * 0.12);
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

      this._fpsFrames++;
      this._fpsAccumMs += dt * 1000;
      if (this._fpsAccumMs >= 500) {
        this.fps = Math.round((this._fpsFrames * 1000) / this._fpsAccumMs);
        this._fpsFrames = 0;
        this._fpsAccumMs = 0;
      }

      // Snappy display-rate interpolation (eliminates rubber-band lag while keeping 60/120Hz silky)
      const smoothFactor = 1 - Math.exp(-dt * 45);
      this.renderEyeMm.x += (this.targetEyeMm.x - this.renderEyeMm.x) * smoothFactor;
      this.renderEyeMm.y += (this.targetEyeMm.y - this.renderEyeMm.y) * smoothFactor;
      this.renderEyeMm.z += (this.targetEyeMm.z - this.renderEyeMm.z) * smoothFactor;

      if (this.scenePreset === 'custom' && this.customMixer) {
        this.customMixer.update(dt);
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
