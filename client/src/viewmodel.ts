import * as THREE from "three";
import {
  buildArms, buildWeapon, muzzleFlashMaterial, muzzleOffset, poseSupportSleeve, WeaponId,
} from "./art/weapons";
import { disposeParts } from "./art/geometry";

// First-person weapon rig. Everything here is cosmetic: the sim decides where
// bullets go, this decides how it feels to hold the thing, and the feel it is
// after is 1.6's. The gun is bolted to the view — no mouse lag — and rides the
// same bob as the camera; a shot jolts it back with a little scatter, throws a
// star of flame off the muzzle and brass out of the port. The view punch that
// actually moves the camera comes from the sim.

// Far enough forward that the stock isn't pressed against the near plane, and
// angled across the view the way a held weapon actually sits.
const BASE = new THREE.Vector3(5, -6.1, -11.5);
const LOWERED = new THREE.Vector3(9.5, -17, -20);
const BASE_ROTATION = new THREE.Euler(-0.02, 0.14, 0.02);

function ease(t: number, start: number, end: number): number {
  const x = Math.max(0, Math.min(1, (t - start) / (end - start)));
  return x * x * (3 - 2 * x);
}

/** GoldSrc's view bob (cl_bob 0.01, cl_bobcycle 0.8, cl_bobup 0.5), in units. */
function viewBob(time: number, speed: number): number {
  const cycle = (time % 0.8) / 0.8;
  const angle = cycle < 0.5 ? Math.PI * cycle / 0.5 : Math.PI + Math.PI * (cycle - 0.5) / 0.5;
  const bob = speed * 0.01;
  return Math.max(-7, Math.min(4, bob * 0.3 + bob * 0.7 * Math.sin(angle)));
}

const SHELLS = 6;
const SHELL_SECONDS = 0.55;
const SHELL_GRAVITY = 70;
/** Ejection port, rig-local. Close enough for every receiver in the set. */
const PORT = new THREE.Vector3(1.1, 1.7, -3.4);

interface Shell {
  mesh: THREE.Mesh;
  velocity: THREE.Vector3;
  ttl: number;
}

export interface ViewmodelPose {
  speedH: number;
  onGround: boolean;
  tickAlpha: number;
  /** Optional Source feel inputs (safe defaults keep headless tests working). */
  lookDx?: number;
  lookDy?: number;
  strafe?: number;
  ducked?: boolean;
  velY?: number;
}

export class Viewmodel {
  private readonly rig = new THREE.Group();
  private readonly slot = new THREE.Group();
  private readonly flash: THREE.Sprite;
  private readonly shells: Shell[] = [];
  private nextShell = 0;
  /** This frame's view bob, for the camera to share. */
  bob = 0;
  /** This frame's landing spring dip (in units), shared with the camera. */
  landDip = 0;
  /** This frame's subtle Source strafe roll angle (radians), shared with the camera. */
  strafeRoll = 0;
  private bobTime = 0;
  private idle = 0;
  private kickYaw = 0;
  private kickRoll = 0;
  private swayX = 0;
  private swayY = 0;
  private swayYaw = 0;
  private swayPitch = 0;
  private crouchBlend = 0;
  private landVel = 0;
  private wasOnGround = true;
  private lastVelY = 0;
  private inspect = 0;
  private blowback = 0;
  private readonly flashLight: THREE.PointLight;

  private model: THREE.Group | null = null;
  private arms: THREE.Group | null = null;
  private magazine: THREE.Object3D | undefined;
  private action: THREE.Object3D | undefined;
  private supportHand: THREE.Object3D | undefined;
  private supportSleeve: THREE.Object3D | undefined;
  private readonly magazineBase = new THREE.Vector3();
  private readonly actionBase = new THREE.Vector3();
  private readonly supportBase = new THREE.Vector3();
  private readonly handTarget = new THREE.Vector3();
  private readonly gripTarget = new THREE.Vector3();
  private readonly target = new THREE.Vector3();
  private weaponId = -1;
  private kick = 0;
  private slash = 0;
  private draw = 0;
  private flashTime = 0;
  private reloadDuration = 0;
  private lastReloadTicks = 0;

  constructor(private readonly camera: THREE.PerspectiveCamera) {
    this.rig.add(this.slot);
    this.rig.position.copy(BASE);
    camera.add(this.rig);

    // Muzzle flash: an additive star and a brief light on the weapon and hands.
    this.flash = new THREE.Sprite(muzzleFlashMaterial());
    this.flash.visible = false;
    this.slot.add(this.flash);

    // Spent brass lives in view space, so it falls away as the gun recoils.
    const brass = new THREE.MeshPhongMaterial({ color: 0xb8923c, shininess: 60 });
    const casing = new THREE.CylinderGeometry(0.2, 0.2, 1, 6).rotateX(Math.PI / 2);
    for (let i = 0; i < SHELLS; ++i) {
      const mesh = new THREE.Mesh(casing, brass);
      mesh.visible = false;
      camera.add(mesh);
      this.shells.push({ mesh, velocity: new THREE.Vector3(), ttl: 0 });
    }

    this.flashLight = new THREE.PointLight(0xffc266, 0, 500, 2);
    this.flashLight.visible = false;
    this.slot.add(this.flashLight);
  }

  setWeapon(id: number): void {
    if (id === this.weaponId) return;
    this.weaponId = id;
    if (this.model) {
      this.slot.remove(this.model);
      disposeParts(this.model);
    }
    if (this.arms) {
      this.rig.remove(this.arms);
      disposeParts(this.arms);
    }
    this.model = buildWeapon(id);
    this.slot.add(this.model);
    this.arms = buildArms(id);
    this.rig.add(this.arms);
    this.magazine = this.model.getObjectByName("magazine");
    this.action = this.model.getObjectByName("action");
    this.supportHand = this.arms.getObjectByName("support_hand");
    this.supportSleeve = this.arms.getObjectByName("support_sleeve");
    if (this.magazine) this.magazineBase.copy(this.magazine.position);
    if (this.action) this.actionBase.copy(this.action.position);
    if (this.supportHand) this.supportBase.copy(this.supportHand.position);

    const muzzle = muzzleOffset(id);
    this.flash.position.set(muzzle[0], muzzle[1], muzzle[2] - 1);
    this.flashLight.position.set(muzzle[0], muzzle[1], muzzle[2] - 2);
    this.reset();
  }

  /** A weapon switch or respawn starts a fresh draw, never a leftover reload. */
  reset(): void {
    this.draw = 1;
    this.kick = this.slash = this.flashTime = this.reloadDuration = this.lastReloadTicks = 0;
    this.inspect = 0;
    this.blowback = 0;
  }

  /** Trigger Source-style weapon inspect (KeyF), cancelled by firing/reloading/drawing. */
  triggerInspect(): void {
    if (this.draw > 0.1 || this.reloadDuration > 0 || this.slash > 0) return;
    this.inspect = 1;
  }

  /** Observe every sim tick so a slow render frame cannot miss reload start. */
  setReloadTicks(ticks: number): void {
    if (ticks > this.lastReloadTicks) this.reloadDuration = ticks;
    if (ticks === 0) this.reloadDuration = 0;
    this.lastReloadTicks = ticks;
  }

  /** Down the scope, or dead: the weapon has no business in the frame. */
  setHidden(hidden: boolean): void {
    this.rig.visible = !hidden;
  }

  onShot(): void {
    this.draw = 0; // an accepted shot means the sim has finished drawing
    this.inspect = 0;
    if (this.weaponId === WeaponId.knife) {
      this.slash = 1;
      return;
    }
    this.kick = 1;
    this.blowback = 1;
    this.flashTime = 0.045;
    this.flash.material.rotation = Math.random() * Math.PI;
    this.flash.scale.setScalar(7 + Math.random() * 4);
    // No two shots of a spray sit the gun back in quite the same place.
    this.kickYaw = (Math.random() - 0.5) * 0.03;
    this.kickRoll = (Math.random() - 0.5) * 0.05;
    if (this.weaponId >= WeaponId.usp && this.weaponId !== WeaponId.awp) {
      const shell = this.shells[this.nextShell++ % SHELLS]!;
      shell.mesh.position.copy(PORT).applyQuaternion(this.rig.quaternion).add(this.rig.position);
      shell.mesh.rotation.set(Math.random() * 3, Math.random() * 3, 0);
      shell.velocity.set(11 + Math.random() * 6, 9 + Math.random() * 5, 2 + Math.random() * 4);
      shell.ttl = SHELL_SECONDS;
      shell.mesh.visible = true;
    }
  }

  /** Match the overlay's screen position when the tracer uses the world FOV. */
  muzzleWorld(out: THREE.Vector3, worldCamera: THREE.PerspectiveCamera): THREE.Vector3 {
    this.flash.getWorldPosition(out);
    this.camera.worldToLocal(out);
    const scale = Math.tan(THREE.MathUtils.degToRad(worldCamera.fov / 2)) /
      Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    out.x *= scale;
    out.y *= scale;
    return worldCamera.localToWorld(out);
  }

  update(dt: number, pose: ViewmodelPose): void {
    this.kick = Math.max(0, this.kick - dt * 8.5);
    this.blowback = Math.max(0, this.blowback - dt * 15);
    this.slash = Math.max(0, this.slash - dt * 3.8);
    this.draw = Math.max(0, this.draw - dt * 4);
    if (this.reloadDuration > 0) this.inspect = 0;
    this.inspect = Math.max(0, this.inspect - dt * 0.42);

    // Source-style landing spring dip (impulses both gun and camera softly).
    if (!this.wasOnGround && pose.onGround) {
      const impact = Math.min(1.0, Math.abs(this.lastVelY) / 420);
      this.landVel -= 14 + impact * 24;
    }
    this.wasOnGround = pose.onGround;
    if (pose.velY !== undefined) this.lastVelY = pose.velY;
    // Critically damped spring back to 0.
    const springK = 165, damp = 21;
    this.landVel += (-springK * this.landDip - damp * this.landVel) * dt;
    this.landDip = Math.max(-2.6, Math.min(1.2, this.landDip + this.landVel * dt));

    // Inertial mouse sway (clamped so flicks feel weighty, never floaty).
    const lookDx = pose.lookDx ?? 0;
    const lookDy = pose.lookDy ?? 0;
    const swayDecay = Math.min(1, dt * 13);
    this.swayX = THREE.MathUtils.clamp(this.swayX + lookDx * 5.2, -1.35, 1.35);
    this.swayY = THREE.MathUtils.clamp(this.swayY - lookDy * 4.4, -1.05, 1.05);
    this.swayYaw = THREE.MathUtils.clamp(this.swayYaw + lookDx * 0.32, -0.095, 0.095);
    this.swayPitch = THREE.MathUtils.clamp(this.swayPitch + lookDy * 0.28, -0.08, 0.08);
    this.swayX += (0 - this.swayX) * swayDecay;
    this.swayY += (0 - this.swayY) * swayDecay;
    this.swayYaw += (0 - this.swayYaw) * swayDecay;
    this.swayPitch += (0 - this.swayPitch) * swayDecay;

    // Subtle Source strafe tilt (cl_rollangle) and crouch tuck.
    const targetRoll = -(pose.strafe ?? 0) * (pose.onGround ? 0.014 : 0.008);
    this.strafeRoll += (targetRoll - this.strafeRoll) * Math.min(1, dt * 11);
    const targetCrouch = pose.ducked ? 1 : 0;
    this.crouchBlend += (targetCrouch - this.crouchBlend) * Math.min(1, dt * 12);

    // Flash decay.
    this.flashTime = Math.max(0, this.flashTime - dt);
    const lit = this.flashTime > 0;
    this.flash.visible = lit;
    this.flashLight.visible = lit;
    this.flashLight.intensity = lit ? 3.2 : 0;

    for (const shell of this.shells) {
      if (shell.ttl <= 0) continue;
      shell.ttl -= dt;
      shell.velocity.y -= SHELL_GRAVITY * dt;
      shell.mesh.position.addScaledVector(shell.velocity, dt);
      shell.mesh.rotation.x += dt * 14;
      shell.mesh.visible = shell.ttl > 0;
    }

    // The engine's bob: the clock always runs and speed sets the size, so the
    // gun pumps forward and back along the view as you run and is dead still
    // when you stop. Eased, so landing does not snap it.
    this.bobTime += dt;
    this.idle += dt;
    const bob = viewBob(this.bobTime, pose.onGround ? pose.speedH : 0);
    this.bob += (bob - this.bob) * Math.min(1, dt * 12);
    const bobSide = pose.onGround ? Math.sin(this.bobTime * Math.PI / 0.8) * Math.min(1, pose.speedH / 250) * 0.34 : 0;
    const breath = Math.sin(this.idle * 1.3);

    // Normalize the countdown observed from the sim, including frame fractions.
    // Cancellation, switching and the final ammo-transfer tick all return home.
    const phase = this.magazine && this.reloadDuration > 0 ?
      1 - Math.max(0, this.lastReloadTicks - pose.tickAlpha) / this.reloadDuration : 0;
    const reload = ease(phase, 0, 0.16) * (1 - ease(phase, 0.82, 1));
    const extract = ease(phase, 0.18, 0.36) * (1 - ease(phase, 0.48, 0.66));
    const reach = ease(phase, 0.05, 0.18) * (1 - ease(phase, 0.65, 0.72));
    const rackReach = ease(phase, 0.67, 0.73) * (1 - ease(phase, 0.86, 0.95));
    const rack = ease(phase, 0.73, 0.79) * (1 - ease(phase, 0.81, 0.87));
    const pistol = this.weaponId === WeaponId.usp || this.weaponId === WeaponId.glock;
    if (this.magazine) {
      this.magazine.position.copy(this.magazineBase);
      this.magazine.position.x -= extract * 2.5;
      this.magazine.position.y -= extract * (pistol ? 8 : 10);
      this.magazine.position.z += extract * 2;
      this.magazine.rotation.x = extract * (this.weaponId === WeaponId.ak47 ? 0.28 : 0.08);
    }
    if (this.action) {
      this.action.position.copy(this.actionBase);
      const fireCycle = this.weaponId === WeaponId.awp ? 0 : this.blowback * (pistol ? 1.55 : 1.85);
      this.action.position.z += Math.max(rack * (pistol ? 1.6 : 2.5), fireCycle);
      this.action.rotation.z = this.weaponId === WeaponId.awp ? rack * 0.8 : 0;
    }
    if (this.supportHand && this.supportSleeve && this.magazine && this.action) {
      const hand = this.handTarget.copy(this.supportBase);
      const grip = this.gripTarget.set(-0.8, pistol ? -3.8 : -3, 0)
        .applyEuler(this.magazine.rotation).add(this.magazine.position);
      hand.lerp(grip, reach);
      grip.copy(this.action.position);
      grip.x -= 1.2; grip.y += 1.2;
      hand.lerp(grip, rackReach);
      hand.y -= this.draw * 2;
      hand.z += this.draw * 2;
      this.supportHand.position.copy(hand);
      this.supportHand.rotation.set(reach * 0.35, 0, -rackReach * 0.25);
      poseSupportSleeve(this.supportSleeve, this.supportHand);
    }

    // Smooth cinematic weapon inspect envelope (0 -> 1 -> 0 over ~2.3s).
    const ins = this.inspect > 0
      ? ease(1 - this.inspect, 0, 0.22) * (1 - ease(1 - this.inspect, 0.72, 1))
      : 0;

    const target = this.target.copy(BASE);
    if (this.weaponId === WeaponId.knife) {
      // Tactical knife carry: held forward-right with the wrist naturally aligned.
      target.set(5.2, -5.4, -12.6);
    } else if (this.weaponId === WeaponId.usp || this.weaponId === WeaponId.glock) {
      // Short weapons need the grip higher in frame to keep both hands visible.
      target.x -= 1.2;
      target.y += 1.7;
      target.z -= 3.2;
    }
    target.lerp(LOWERED, this.draw * this.draw);
    target.x -= reload * (pistol ? 2 : 3.2) + ins * 2.2 + this.crouchBlend * 0.45;
    target.y += reload * 1.4 + ins * 0.9 - this.crouchBlend * 0.35;
    target.z += reload * 0.7 + ins * 1.6;
    const settle = Math.sin((1 - this.draw) * Math.PI) * this.draw;
    const slashArc = Math.sin(this.slash * Math.PI);
    this.rig.position.set(
      target.x - slashArc * 5.2 + this.swayX + bobSide,
      target.y + breath * 0.05 + this.kick * 0.28 - slashArc * 1.4 + this.swayY + this.landDip * 0.42,
      target.z - this.bob * 0.42 + this.kick * 1.65 - slashArc * 3.8,
    );
    // A knife angles cleanly across the right view so the flat of the blade reads.
    const blade = this.weaponId === WeaponId.knife ? 1 : 0;
    this.rig.rotation.set(
      blade * 0.22 + BASE_ROTATION.x + this.kick * 0.068 - slashArc * 0.42 + reload * (pistol ? 0.38 : 0.16) +
        this.draw * 0.4 - settle * 0.15 + this.swayPitch + this.landDip * 0.03 + ins * 0.16,
      blade * 0.38 + BASE_ROTATION.y + this.kick * this.kickYaw + slashArc * 0.75 + reload * 0.55 +
        this.swayYaw + ins * 0.78,
      blade * 0.22 + BASE_ROTATION.z + this.kick * this.kickRoll + slashArc * 0.55 + breath * 0.004 -
        reload * 0.45 + this.strafeRoll * 2.8 - this.crouchBlend * 0.045 - ins * 0.32 +
        this.draw * (this.weaponId === WeaponId.knife ? -0.9 : pistol ? 0.4 : 0.18),
    );
  }
}
