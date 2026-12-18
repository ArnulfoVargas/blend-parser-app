// The 3D preview: orbit / pan / zoom with OrbitControls, the painted mesh with
// one colour per leaf triangle, the brush, the measuring tape, the size, move
// and rotate handles, the section cut and the printer's plate. Picking and painting run in Rust; this file only
// turns pointer positions into rays, recolours what changed and keeps the HTML
// labels over the canvas in step with the camera.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { Hit, KitPiece, PaintResult, Plate, PreviewMesh, Summary, Vec3 } from "./api";
import { SectionLine, planeFromStroke, strokeCrossesMesh, type LineError } from "./section-line";
import { CutPreview, type CutExtent } from "./cut-preview";

// Colours are shown exactly as the filament swatches, without tone mapping.
THREE.ColorManagement.enabled = false;

export type View = "filament" | "texture";
/** What the mesh mode paints over the model: nothing, overhangs, wall thickness or flagged edges. */
export type Analysis = "none" | "overhang" | "thickness" | "edges";
/** What each analysis view paints with, in preview units. */
export interface AnalysisData {
  /** Faces looking down more than this (degrees) overhang; faces on the plate do not. */
  overhangDeg: number;
  /** How far above the lowest point a face still rests on the plate. */
  plateTol: number;
  /** Measured wall thickness at sample points (millimetres), and the minimum it should reach. */
  thickness?: { points: Vec3[]; mm: (number | null)[]; threshold: number };
  /** Open edges, and edges shared by more than two faces or by two that disagree. */
  edges?: { open: [Vec3, Vec3][]; bad: [Vec3, Vec3][] };
}

/** Analysis colours (sRGB bytes): the model in neutral grey, then a warm ramp for the problem. */
const NEUTRAL: [number, number, number] = [196, 198, 192];
const UNKNOWN: [number, number, number] = [150, 152, 150];
const RAMP: [number, number, number][] = [[214, 48, 32], [236, 150, 40], [232, 208, 74], [96, 178, 110]];
/** A point on RAMP, 0 (worst) to 1 (fine). */
function ramp(t: number): [number, number, number] {
  const x = Math.min(1, Math.max(0, t)) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(x));
  const f = x - i;
  return [0, 1, 2].map((k) => Math.round(RAMP[i][k] + (RAMP[i + 1][k] - RAMP[i][k]) * f)) as [number, number, number];
}
export type Tool = "orbit" | "brush" | "bucket" | "measure" | "size" | "move" | "rotate" | "section" | "clip" | "thickness" | "separate" | "connect" | "split" | "region";
export type Axis = 0 | 1 | 2;
/** Where a thumbnail looks from: the default three-quarter view, the front, or the view as it is now. */
export type ThumbAngle = "iso" | "front" | "current";

/** Plane point in preview units; XYZ Euler angles in degrees; negative side kept unless flipped. */
export interface Section { point: Vec3; rotation: Vec3; flip: boolean; selected: number[] }
export function sectionNormal(s: Section): Vec3 {
  return new THREE.Vector3(0, 0, 1).applyEuler(new THREE.Euler(...s.rotation.map(THREE.MathUtils.degToRad) as Vec3, "XYZ")).toArray() as Vec3;
}

export interface BrushHandlers {
  /** A right click (not a drag) on the view: the object under the pointer and the plate it is on, or the plate clicked. */
  contextMenu?(at: { x: number; y: number }, object: number | null, plate: number | null): void;
  /** A plate's number tag was clicked. */
  plateClick?(plate: number): void;
  pick(origin: Vec3, dir: Vec3): Promise<Hit | null>;
  paint(origin: Vec3, dir: Vec3): Promise<PaintResult | null>;
  endStroke(): void;
  /** A click with the bucket, as a ray into the model. */
  bucket(origin: Vec3, dir: Vec3): void;
  /** A click on the model with the measuring tool. */
  measure(point: Vec3): void;
  /** How the tape reads two preview points: along any line, the model's height, or one axis. */
  distance(a: Vec3, b: Vec3, kind: "free" | "height" | Axis): string;
  /** Scale factors dragged with the size handles; false when they were refused. */
  resize(factors: Vec3): Promise<boolean>;
  /** Where the model's centre was dragged on the plate, in millimetres from the plate's centre; false when refused. */
  move(offsetMm: [number, number]): Promise<boolean>;
  /** A turn dragged on a ring, in degrees about its axis; false when refused. */
  rotate(axis: Axis, degrees: number): Promise<boolean>;
  /** The cut was slid in the view. */
  section(s: Section): void;
  /** A click on the model with the thickness tool, as a ray (preview units). */
  thickness?(origin: Vec3, dir: Vec3): void;
  /** The pointer resting over the model with the thickness tool, as a ray; null once it leaves. */
  thicknessHover?(origin: Vec3 | null, dir: Vec3 | null): void;
  sectionLine(active: boolean, error?: LineError): void;
  cutChoice(both: boolean): void;
  cutPicking(active: boolean): void;
  cutDimensions(low: Vec3 | null, high: Vec3 | null): void;
  /** A click (not a drag) on the view with a tool that picks pieces: the preview triangle under it, if any. */
  toolClick?(tool: Tool, triangle: number | null, additive: boolean): void;
  /** A click on the view with the connectors tool: where it meets the cut plane, if it does. */
  planeClick?(point: Vec3 | null): void;
  /** Half A or B (`b`) picked on the view with the connectors tool. */
  halfPicked?(b: boolean): void;
  /** A stroke of the region brush: selects (never paints) what lies under it. */
  select?(origin: Vec3, dir: Vec3): Promise<PaintResult | null>;
  /** The region brush was lifted. */
  endSelect?(): void;
}

/** A size handle: one axis, or all three from the corner. */
type Grip = Axis | "all";
/** A move handle: along X or Y, or anywhere on the plate. */
type Slide = Axis | "plane";

/** Blender's axis colours: X red, Y green, Z blue. */
const AXIS_COLOURS = ["--axis-x", "--axis-y", "--axis-z"];

/** The one axis two points differ on, if they differ on exactly one. */
function axisOf(a: Vec3, b: Vec3): Axis | null {
  const moved = [0, 1, 2].filter((i) => Math.abs(a[i] - b[i]) > 1e-6);
  return moved.length === 1 ? (moved[0] as Axis) : null;
}

/** Resolves a CSS colour token (oklch included) through a 1×1 canvas. */
function cssColor(name: string): THREE.Color {
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "gray";
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return new THREE.Color(r / 255, g / 255, b / 255);
}

/** Finding marker colours (linear RGB): match the panel's error, its accent and its muted grey. */
const FINDING = [0.85, 0.12, 0.06];
const ENOUGH = [0.05, 0.45, 0.3];
const UNMEASURED = [0.45, 0.47, 0.46];

/** RGBA rows read bottom-up from WebGL as a PNG file, the right way up. */
async function toPng(pixels: Uint8Array, size: number): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(size, size);
  const row = size * 4;
  for (let y = 0; y < size; y++) img.data.set(pixels.subarray((size - 1 - y) * row, (size - y) * row), y * row);
  ctx.putImageData(img, 0, 0);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (!blob) throw new Error("PNG");
  return new Uint8Array(await blob.arrayBuffer());
}

export class Viewer {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(35, 1, 0.1, 10000);
  private controls: OrbitControls;
  private mesh: THREE.Mesh | null = null;
  private colors: Uint8Array | null = null;
  /** Colour per preview triangle that replaces its filament while a tool shows pieces. */
  private tint: (Vec3 | null)[] | null = null;
  /** The region tool picks faces with a click (by colour) instead of brushing them. */
  private regionPicking = false;
  /** How much of a tint covers the filament under it: 1 hides it, less lets it show through. */
  private tintMix = 1;
  /** What cutting a region out would make: its closing faces, and the pieces pulled out along their way off. */
  private regionView = new THREE.Group();
  /** The colour kit's pieces, shown in place of the model while they are looked at. */
  private kitView = new THREE.Group();
  private kitPull = 0;
  /** The assembled kit's diagonal, in preview units. */
  private kitSize = 0;
  /** Triangles the bucket would fill, tinted with its colour until it applies or is cancelled. */
  private highlight: { tris: number[]; rgb: [number, number, number] } | null = null;
  private data: PreviewMesh | null = null;
  private palette: [number, number, number][] = [];
  private view: View = "filament";
  private tool: Tool = "orbit";
  private cursor = new THREE.Group();
  private cursorFill: THREE.MeshBasicMaterial;
  private plate: THREE.Mesh;
  private tape = new THREE.Group();
  private findings = new THREE.Group();
  /** The analysis view: its colours per leaf, and the flagged edges drawn over the model. */
  private analysis: Analysis = "none";
  private analysisData: AnalysisData | null = null;
  private analysisRgb: Uint8Array | null = null;
  private edgeLines = new THREE.Group();
  /** The mesh's edges drawn over it, and the wall measured with the thickness tool. */
  private wire: THREE.LineSegments | null = null;
  private wall = new THREE.Group();
  private wallLabel: HTMLDivElement;
  private wallAt: [Vec3, Vec3] | null = null;
  /** The faces a proposed turn would rest on the plate, tinted over the model. */
  private resting: THREE.Mesh | null = null;
  private tapePoints: Vec3[] = [];
  /** Where the pointer is on the model while measuring. */
  private hover: Vec3 | null = null;
  private hoverDot = new THREE.Group();
  private rubber: THREE.Line;
  private sizeBox: THREE.LineSegments;
  private sizeValues: number[] | null = null;
  /** Shift held: the second measuring point stays on one axis from the first. */
  private shift = false;
  private heightLine: THREE.Line;
  private heightLabel: HTMLDivElement;
  private grips = new THREE.Group();
  private hoverGrip: Grip | null = null;
  private drag: { grip: Grip; pivot: THREE.Vector3; dir: THREE.Vector3; reach: number; factors: THREE.Vector3 } | null = null;
  /** Dragging one axis scales all three, as the size panel's lock does. */
  proportional = true;
  private slides = new THREE.Group();
  private hoverSlide: Slide | null = null;
  /** `d` is how far the model has slid on the plate so far, in preview units; the camera follows it back. */
  private moveDrag: { slide: Slide; base: THREE.Vector3; from: THREE.Vector3; d: THREE.Vector3; startMm: [number, number]; mm: [number, number] } | null = null;
  private rings = new THREE.Group();
  private hoverRing: Axis | null = null;
  private turnDrag: { axis: Axis; centre: THREE.Vector3; sign: number; last: number; total: number; degrees: number; section: Section | null } | null = null;
  private planeDrag: { slide: Slide; base: THREE.Vector3; from: THREE.Vector3; section: Section } | null = null;
  /** Turns snap to this many degrees unless Shift is held. */
  private turnStep = 15;
  private section: Section | null = null;
  private clip = new THREE.Plane();
  private cut = new THREE.Group();
  private cutLabelAnchor = new THREE.Object3D();
  private cutParts: Summary["parts"] = [];
  private sectionLine: SectionLine;
  private lineStart: Section | null = null;
  private cutGrid: THREE.LineSegments;
  private cutSnap = 15;
  private cutPreview: CutPreview;
  private cutExtent: CutExtent | null = null;
  private cutDirty = false;
  private keepBoth = false;
  private pickingPart = false;
  private halfLabels: HTMLButtonElement[];
  private placeLabel: HTMLDivElement;
  private settling = false;
  private bed = new THREE.Group();
  private bedPlate: { plate: Plate; scale: number } | null = null;
  /** The plate the side panel shows and new things go to; drawn brighter, with its number. */
  private activePlate = 0;
  private plateTags: HTMLButtonElement[] = [];
  private plateLayer: HTMLDivElement;
  /** Each plate's rectangle on the view's floor, in preview units. */
  private plateRects: { x0: number; y0: number; x1: number; y1: number; z: number }[] = [];
  private rightDown: { x: number; y: number } | null = null;
  private showBed = false;
  private overlay: HTMLDivElement;
  private tapeLabel: HTMLDivElement;
  private sizeChips: HTMLLabelElement[];
  private down: { x: number; y: number } | null = null;
  private ray = new THREE.Raycaster();
  private pending = false;
  private painting = false;
  private frame = 0;
  /** Pixel ratio of a still view: the screen's, up to 2. */
  private fullDpr = Math.min(window.devicePixelRatio, 2);
  /** Pixel ratio while the view moves; lowered when frames come too slowly, so a weak GPU keeps up. */
  private movingDpr = this.fullDpr;
  /** Smoothed time between frames while the view moves, in ms; 0 when the last frame was not drawn. */
  private frameMs = 0;
  private lastFrameAt = 0;
  /** Frames in a row that came quickly; a second of them earns sharper frames again. */
  private fastFrames = 0;
  /** Frames since the view last moved; at rest it is drawn once more at full sharpness. */
  private idleFrames = 0;
  /** Whether the pointer was over the model when it was last picked, for grabbing it with the move tool. */
  private overMesh = false;
  /** Brush radius in preview units (millimetres before the user's scale). */
  brushRadius = 3;

  constructor(private canvas: HTMLCanvasElement, private handlers: BrushHandlers) {
    // On a laptop with two GPUs, the faster one.
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.setPixelRatio(this.fullDpr);
    this.renderer.localClippingEnabled = true;
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.addEventListener("change", () => { this.sectionLine?.clear(); this.requestRender(); });
    this.cutPreview = new CutPreview(cssColor("--color-accent-deep"));
    this.scene.add(this.cutPreview.group);
    const choices = Object.assign(document.createElement("div"), { className: "cut-choice-overlay" });
    this.halfLabels = [false, true].map((flip) => {
      const button = Object.assign(document.createElement("button"), { type: "button", className: "cut-half", hidden: true, textContent: flip ? "B" : "A" });
      button.addEventListener("click", () => this.chooseCutSide(flip));
      choices.append(button);
      return button;
    });
    canvas.after(choices);
    this.sectionLine = new SectionLine(canvas, {
      begin: () => { this.lineStart = this.getSection(); },
      state: (active) => {
        this.controls.enableDamping = !active;
        this.controls.update();
        this.controls.enabled = !active;
        this.canvas.style.cursor = active ? "crosshair" : "";
        this.showHandles();
        this.handlers.sectionLine(active);
      },
      cancel: () => {
        this.setSection(this.lineStart, true);
        if (this.lineStart) this.handlers.section(this.lineStart);
      },
      preview: (a, b) => { this.updateLinePlane(a, b, false); },
      finish: (a, b) => this.updateLinePlane(a, b, true),
    });

    this.scene.add(this.findings);
    this.edgeLines.renderOrder = 25;
    this.scene.add(this.edgeLines);
    this.scene.add(this.regionView);
    this.scene.add(this.kitView);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f86, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(0.6, -1, 1.4);
    this.camera.add(key);
    this.scene.add(this.camera);

    this.plate = new THREE.Mesh(
      new THREE.CircleGeometry(1, 96),
      new THREE.MeshBasicMaterial({ color: cssColor("--color-paper-3"), transparent: true, opacity: 0.85 }),
    );
    this.plate.visible = false;
    this.scene.add(this.plate);

    // Brush footprint: the slot colour at 30%, a light ring and a dark ring so it
    // reads on any surface.
    const flat = (color: THREE.Color, opacity: number) =>
      new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity, side: THREE.DoubleSide });
    this.cursorFill = flat(cssColor("--color-accent"), 0.3);
    const parts: [THREE.BufferGeometry, THREE.Material][] = [
      [new THREE.CircleGeometry(1, 64), this.cursorFill],
      [new THREE.RingGeometry(0.9, 1.04, 96), flat(cssColor("--glint"), 1)],
      [new THREE.RingGeometry(0.94, 1, 96), flat(cssColor("--color-ink"), 1)],
    ];
    parts.forEach(([g, m], i) => {
      const mesh = new THREE.Mesh(g, m);
      mesh.renderOrder = 10 + i;
      this.cursor.add(mesh);
    });
    this.cursor.visible = false;
    this.scene.add(this.cursor);
    this.tape.renderOrder = 20;
    this.scene.add(this.tape);

    // Measuring: a dot under the pointer, and a dashed line from the first point to it.
    const solid = (name: string) => new THREE.MeshBasicMaterial({ color: cssColor(name), depthTest: false, transparent: true });
    const ring = new THREE.Mesh(new THREE.SphereGeometry(1.45, 16, 12), solid("--glint"));
    const dot = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), solid("--color-accent-deep"));
    ring.renderOrder = 23;
    dot.renderOrder = 24;
    this.hoverDot.add(ring, dot);
    this.hoverDot.visible = false;
    this.scene.add(this.hoverDot);
    this.rubber = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineDashedMaterial({ color: cssColor("--color-accent-deep"), dashSize: 1, gapSize: 0.6, depthTest: false, transparent: true }),
    );
    this.rubber.renderOrder = 22;
    this.rubber.visible = false;
    this.scene.add(this.rubber);
    // With nothing measured yet, the tape shows the model's height.
    this.heightLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineBasicMaterial({ color: cssColor("--axis-z"), depthTest: false, transparent: true }),
    );
    this.heightLine.renderOrder = 22;
    this.heightLine.visible = false;
    this.scene.add(this.heightLine);

    // Size grips: a cube past each face, coloured by axis, and one on a top corner for all three.
    [0, 1, 2, 3].forEach((i) => {
      const grip = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial({ color: cssColor(i < 3 ? AXIS_COLOURS[i] : "--color-ink"), depthTest: false, transparent: true }),
      );
      grip.userData.grip = i < 3 ? i : "all";
      grip.renderOrder = 25;
      this.grips.add(grip);
    });
    this.grips.visible = false;
    this.scene.add(this.grips);

    // The model's box while sizing.
    this.sizeBox = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      new THREE.LineBasicMaterial({ color: cssColor("--color-accent-deep"), depthTest: false, transparent: true, opacity: 0.7 }),
    );
    this.sizeBox.renderOrder = 19;
    this.sizeBox.visible = false;
    this.scene.add(this.sizeBox);
    this.bed.visible = false;
    this.scene.add(this.bed);

    // One shared handle design for the model and the cutting plane.
    const handleMat = (name: string) =>
      new THREE.MeshBasicMaterial({ color: cssColor(name), depthTest: false, transparent: true, opacity: 0.85, side: THREE.DoubleSide });
    const unseen = new THREE.MeshBasicMaterial({ visible: false });
    ([0, 1, 2] as Axis[]).forEach((axis) => {
      const arrow = new THREE.Group();
      const mat = handleMat(AXIS_COLOURS[axis]);
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.78, 12), mat);
      shaft.position.y = 0.39;
      const tip = new THREE.Mesh(new THREE.ConeGeometry(0.1, 0.24, 20), mat);
      tip.position.y = 0.88;
      // Wider than it looks, so it is easy to catch.
      const pick = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 1, 8), unseen);
      pick.position.y = 0.5;
      const arm = new THREE.Group();
      arm.add(shaft, tip, pick);
      // The cylinders stand on Y; for X they lie down.
      if (axis === 0) arm.rotation.z = -Math.PI / 2;
      if (axis === 2) arm.rotation.x = Math.PI / 2;
      arrow.add(arm);
      arrow.userData.slide = axis;
      this.slides.add(arrow);
    });
    const square = new THREE.Group();
    const face = new THREE.Mesh(new THREE.PlaneGeometry(0.26, 0.26), handleMat("--color-accent"));
    const rim = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.PlaneGeometry(0.26, 0.26)),
      new THREE.LineBasicMaterial({ color: cssColor("--color-ink"), depthTest: false, transparent: true }),
    );
    face.position.set(0.22, 0.22, 0);
    rim.position.copy(face.position);
    square.add(face, rim);
    square.userData.slide = "plane";
    this.slides.add(square);
    this.slides.traverse((o) => (o.renderOrder = 26));
    this.slides.visible = false;
    this.scene.add(this.slides);

    // Rotate rings round the centre, one per axis; their tubes are rebuilt to keep a width on screen.
    ([0, 1, 2] as Axis[]).forEach((axis) => {
      const ring = new THREE.Group();
      const tube = new THREE.Mesh(new THREE.BufferGeometry(), handleMat(AXIS_COLOURS[axis]));
      tube.renderOrder = 26;
      ring.add(tube, new THREE.Mesh(new THREE.BufferGeometry(), unseen));
      // A torus lies round Z; turned, round X or Y.
      if (axis === 0) ring.rotation.y = Math.PI / 2;
      if (axis === 1) ring.rotation.x = Math.PI / 2;
      ring.userData.ring = axis;
      this.rings.add(ring);
    });
    this.rings.visible = false;
    this.scene.add(this.rings);

    // The plane only draws its sheet and grid; it uses the shared arrows and rings.
    const sheet = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ color: cssColor("--color-accent-soft"), transparent: true, opacity: 0.18, depthWrite: false, side: THREE.DoubleSide }),
    );
    const outline = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.PlaneGeometry(1, 1)),
      new THREE.LineBasicMaterial({ color: cssColor("--color-accent-deep"), depthTest: false, transparent: true, opacity: 0.9 }),
    );
    sheet.renderOrder = 18;
    outline.renderOrder = 19;
    this.cut.add(sheet, outline, this.cutLabelAnchor);
    const gridPoints: THREE.Vector3[] = [];
    for (const d of [-0.25, 0, 0.25]) {
      gridPoints.push(new THREE.Vector3(d, -0.5, 0), new THREE.Vector3(d, 0.5, 0), new THREE.Vector3(-0.5, d, 0), new THREE.Vector3(0.5, d, 0));
    }
    this.cutGrid = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(gridPoints),
      new THREE.LineBasicMaterial({ color: cssColor("--color-accent-deep"), transparent: true, opacity: 0.25, depthTest: false }));
    this.cutGrid.renderOrder = 19;
    this.cut.add(this.cutGrid);
    this.cut.visible = false;
    this.scene.add(this.cut);

    this.overlay = Object.assign(document.createElement("div"), { className: "overlay" });
    canvas.after(this.overlay);
    this.overlay.setAttribute("aria-hidden", "true");
    this.tapeLabel = Object.assign(document.createElement("div"), { className: "tape-label", hidden: true });
    this.wallLabel = Object.assign(document.createElement("div"), { className: "tape-label wall-label", hidden: true });
    this.wall.renderOrder = 26;
    this.scene.add(this.wall);
    this.heightLabel = Object.assign(document.createElement("div"), { className: "tape-label is-z", hidden: true });
    this.sizeChips = ([0, 1, 2] as Axis[]).map((axis) => {
      const chip = Object.assign(document.createElement("label"), { className: `size-chip is-${"xyz"[axis]}`, hidden: true });
      chip.innerHTML = `<span class="size-chip__axis">${"XYZ"[axis]}</span><span class="size-chip__value"></span><span class="size-chip__unit">mm</span>`;
      return chip;
    });
    this.placeLabel = Object.assign(document.createElement("div"), { className: "tape-label is-live", hidden: true });
    this.overlay.append(this.tapeLabel, this.wallLabel, this.heightLabel, this.placeLabel, ...this.sizeChips);
    // Plate numbers sit over the view and can be clicked to make a plate the active one.
    this.plateLayer = Object.assign(document.createElement("div"), { className: "plate-tags" });
    this.overlay.after(this.plateLayer);

    // Shift changes the tape while the pointer rests, so listen to the key itself too.
    const onShift = (e: KeyboardEvent) => {
      if (e.key !== "Shift" || this.shift === e.shiftKey) return;
      this.shift = e.shiftKey;
      if (this.tool === "measure") this.setHover(this.hover);
    };
    window.addEventListener("keydown", onShift);
    window.addEventListener("keyup", onShift);
    // Esc while moving or turning puts the model back; nothing else hears it.
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.pickingPart) {
        e.preventDefault(); e.stopImmediatePropagation(); this.pickCutPart(false); return;
      }
      if (e.key !== "Escape" || !(this.moveDrag || this.turnDrag || this.planeDrag)) return;
      e.stopImmediatePropagation();
      this.cancelPlace();
    }, { capture: true });

    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener("pointermove", (e) => this.onMove(e));
    canvas.addEventListener("pointerdown", (e) => this.onDown(e));
    canvas.addEventListener("pointerdown", (e) => this.grab(e), { capture: true });
    window.addEventListener("pointerup", (e) => this.onUp(e));
    canvas.addEventListener("pointercancel", () => this.cancelPlace());
    // The right button still orbits or pans when dragged; a click opens the object's menu.
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener("pointerdown", (e) => {
      this.rightDown = e.button === 2 ? { x: e.clientX, y: e.clientY } : null;
    });
    window.addEventListener("pointerup", (e) => {
      const d = this.rightDown;
      if (e.button !== 2 || !d) return;
      this.rightDown = null;
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5 || !this.mesh || this.sectionLine.active) return;
      const { object, plate } = this.pickObject(e.clientX, e.clientY);
      this.handlers.contextMenu?.({ x: e.clientX, y: e.clientY }, object, plate);
    });
    canvas.addEventListener("lostpointercapture", () => {
      if (this.moveDrag || this.turnDrag || this.planeDrag) this.cancelPlace();
    });
    window.addEventListener("blur", () => this.cancelPlace());
    canvas.addEventListener("pointerleave", () => {
      if (this.tool === "thickness") this.handlers.thicknessHover?.(null, null);
      this.cursor.visible = false;
      this.setHover(null);
    });
    this.setTool("orbit");
    requestAnimationFrame(this.loop);
  }

  private loop = (now: number) => {
    requestAnimationFrame(this.loop);
    if (this.cutDirty) this.updateCutPreview();
    // Damping needs a few frames after the user lets go.
    if (this.controls.update() || this.frame > 0) {
      this.pace(now);
      this.renderer.render(this.scene, this.camera);
      this.placeOverlay();
      this.frame = Math.max(0, this.frame - 1);
      this.idleFrames = 0;
    } else {
      this.lastFrameAt = 0;
      // A quarter of a second still: one sharp frame. Sooner, a brush stroke's pauses would resize the canvas on every dab.
      if (++this.idleFrames === 15 && this.renderer.getPixelRatio() !== this.fullDpr) {
        this.renderer.setPixelRatio(this.fullDpr);
        this.renderer.render(this.scene, this.camera);
      }
    }
  };

  /**
   * Keeps a moving view smooth on a slow GPU: when frames come slower than
   * 25 a second, fewer pixels are drawn (down to half the screen's); after a
   * second of quick frames, more again. Only consecutive frames are timed.
   */
  private pace(now: number) {
    if (this.lastFrameAt > 0) {
      const dt = now - this.lastFrameAt;
      this.frameMs = this.frameMs > 0 ? this.frameMs * 0.8 + dt * 0.2 : dt;
      this.fastFrames = dt < 18 ? this.fastFrames + 1 : 0;
      if (this.frameMs > 40 && this.movingDpr > 0.5) {
        this.movingDpr = Math.max(0.5, this.movingDpr * 0.8);
        this.frameMs = 0;
      } else if (this.fastFrames >= 60 && this.movingDpr < this.fullDpr) {
        this.movingDpr = Math.min(this.fullDpr, this.movingDpr * 1.15);
        this.fastFrames = 0;
      }
    }
    this.lastFrameAt = now;
    if (Math.abs(this.renderer.getPixelRatio() - this.movingDpr) > 1e-3) this.renderer.setPixelRatio(this.movingDpr);
  }

  requestRender() {
    this.frame = 2;
  }

  private resize() {
    this.sectionLine.cancel();
    this.sectionLine.clear();
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  /** Replaces the mesh. Keeps the camera unless `frame` is set. */
  load(data: PreviewMesh, frame: boolean) {
    this.sectionLine.cancel();
    this.sectionLine.clear();
    this.data = data;
    this.setResting(null);
    this.setWall(null);
    this.tint = null;
    this.highlight = null;
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh.traverse((o) => {
        const materials = (o as THREE.Mesh).material;
        if (materials) for (const m of [materials].flat()) m.dispose();
      });
    }
    if (data.positions.length === 0) {
      this.mesh = null;
      this.cutPreview.invalidate();
      this.cancelPlace();
      this.buildBed();
      this.showHandles();
      this.requestRender();
      return;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
    this.colors = new Uint8Array(data.labels.length * 9);
    geo.setAttribute("color", new THREE.BufferAttribute(this.colors, 3, true));
    // No normals: flat shading takes each face's from the screen-space slope of
    // its positions. On millions of triangles they would be as large as the
    // positions themselves, to compute, upload and keep.
    geo.computeBoundingSphere();
    geo.computeBoundingBox();
    // Pushed back a hair, so the wireframe drawn on the faces does not flicker through them.
    this.mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0, flatShading: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
    // Where the cut opens the model, its inner faces show flat, as a section's face.
    const inside = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: cssColor("--color-ink-2"), side: THREE.BackSide }));
    this.mesh.add(inside);
    this.cutPreview.attach(geo);
    this.mesh.visible = this.kitView.children.length === 0;
    this.scene.add(this.mesh);
    this.buildAnalysis();
    this.recolorAll();
    this.reshaped();
    if (frame) this.frameAll();
    this.requestRender();
  }

  /**
   * Moves the shown mesh as a whole turn did in the backend, `p' = matrix · p + shift`,
   * instead of loading it again: its triangles and colours are the same.
   */
  moveMesh(matrix: number[][], shift: Vec3) {
    if (!this.mesh || !this.data) return;
    this.cutPreview.invalidate();
    const p = this.data.positions;
    const [[a, b, c], [d, e, f], [g, h, k]] = matrix;
    const [sx, sy, sz] = shift;
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i], y = p[i + 1], z = p[i + 2];
      p[i] = a * x + b * y + c * z + sx;
      p[i + 1] = d * x + e * y + f * z + sy;
      p[i + 2] = g * x + h * y + k * z + sz;
    }
    const geo = this.mesh.geometry;
    geo.getAttribute("position").needsUpdate = true;
    geo.computeBoundingSphere();
    geo.computeBoundingBox();
    this.reshaped();
    this.requestRender();
  }

  /** Everything that follows the mesh's shape: the shadow, the handles, the cut and the plate. */
  private reshaped() {
    const geo = this.mesh!.geometry;
    const box = geo.boundingBox!;
    const sphere = geo.boundingSphere!;
    this.plate.position.set(sphere.center.x, sphere.center.y, box.min.z - 0.01);
    this.plate.scale.setScalar(Math.max(box.max.x - box.min.x, box.max.y - box.min.y) * 0.75);
    this.mesh!.quaternion.identity();
    this.mesh!.position.set(0, 0, 0);
    this.mesh!.scale.set(1, 1, 1);
    // A drag cut short by the new mesh must not leave the orbit switched off.
    if (this.drag || this.moveDrag || this.turnDrag || this.planeDrag) {
      if (this.moveDrag) this.unslide(this.moveDrag.d);
      this.controls.enabled = true;
      this.canvas.style.cursor = "";
    }
    this.drag = null;
    this.moveDrag = null;
    this.turnDrag = null;
    this.planeDrag = null;
    this.placeGrips();
    this.sizeBox.visible = this.tool === "size";
    this.grips.visible = this.tool === "size";
    this.applySection();
    this.showHandles();
    this.buildBed();
  }

  /** Height of the shown mesh in preview units. */
  modelHeight(): number {
    const b = this.mesh?.geometry.boundingBox;
    return b ? b.max.z - b.min.z : 0;
  }

  frameAll() {
    this.sectionLine.cancel();
    const s = this.mesh?.geometry.boundingSphere;
    if (!s) return;
    const dist = s.radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.1;
    const dir = new THREE.Vector3(0.55, -1, 0.62).normalize();
    this.controls.target.copy(s.center);
    this.camera.position.copy(s.center).addScaledVector(dir, dist);
    this.camera.near = dist / 100;
    this.camera.far = dist * 10;
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.requestRender();
  }

  /**
   * The painted model as PNG pictures `sizes` pixels square, in the filament
   * colours whatever the view shows, without the plate, handles or the cut, on
   * a clear background. Null when there is no model or WebGL cannot read back.
   */
  async snapshot(sizes: number[], angle: ThumbAngle): Promise<Uint8Array[] | null> {
    if (!this.mesh || !this.data) return null;
    const src = this.mesh.geometry;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", src.getAttribute("position"));
    geo.setAttribute("normal", src.getAttribute("normal"));
    const colors = new Uint8Array(this.data.labels.length * 9);
    this.data.labels.forEach((label, l) => {
      const [r, g, b] = this.palette[label] ?? [200, 200, 200];
      for (let k = 0; k < 9; k += 3) colors.set([r, g, b], l * 9 + k);
    });
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3, true));
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0, flatShading: true })));
    scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f86, 1.6));
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 10000);
    camera.up.set(0, 0, 1);
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(0.6, -1, 1.4);
    camera.add(key);
    scene.add(camera);
    const sphere = src.boundingSphere!;
    const dir = angle === "front" ? new THREE.Vector3(0, -1, 0.18)
      : angle === "current" ? this.camera.position.clone().sub(this.controls.target)
      : new THREE.Vector3(0.55, -1, 0.62);
    const dist = sphere.radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.02;
    camera.position.copy(sphere.center).addScaledVector(dir.normalize(), dist);
    camera.near = dist / 100;
    camera.far = dist * 10;
    camera.lookAt(sphere.center);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    // Frame the model's outline rather than its bounding sphere, with a little room round it.
    const pos = src.getAttribute("position");
    const p = new THREE.Vector3();
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    const step = Math.max(1, Math.floor(pos.count / 30000));
    for (let i = 0; i < pos.count; i += step) {
      p.fromBufferAttribute(pos, i).project(camera);
      [x0, y0, x1, y1] = [Math.min(x0, p.x), Math.min(y0, p.y), Math.max(x1, p.x), Math.max(y1, p.y)];
    }
    const half = Math.max(x1 - x0, y1 - y0) / 2 * 1.08;
    if (half > 0 && Number.isFinite(half)) {
      const full = 1000;
      const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2];
      camera.setViewOffset(full, full, ((cx - half + 1) / 2) * full, ((1 - cy - half) / 2) * full, half * full, half * full);
    }

    const r = this.renderer;
    const clear = r.getClearColor(new THREE.Color());
    const alpha = r.getClearAlpha();
    const out: Uint8Array[] = [];
    try {
      r.setClearColor(0x000000, 0);
      for (const size of sizes) {
        const target = new THREE.WebGLRenderTarget(size, size, { samples: 4 });
        try {
          r.setRenderTarget(target);
          r.render(scene, camera);
          const pixels = new Uint8Array(size * size * 4);
          r.readRenderTargetPixels(target, 0, 0, size, size, pixels);
          out.push(await toPng(pixels, size));
        } finally {
          r.setRenderTarget(null);
          target.dispose();
        }
      }
    } catch {
      return null;
    } finally {
      r.setClearColor(clear, alpha);
      geo.dispose();
      this.requestRender();
    }
    return out;
  }

  setPalette(hex: string[]) {
    this.palette = hex.map((h) => {
      const n = parseInt(h.slice(1), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    });
    this.recolorAll();
  }

  setView(v: View) {
    this.view = v;
    this.recolorAll();
  }

  /** The tools that show and move the cutting plane. */
  private planeTool() {
    return this.tool === "section" || this.tool === "connect" || this.tool === "clip";
  }

  /** Adds something drawn by a tool to the scene; the tool keeps it up to date. */
  addOverlay(o: THREE.Object3D) {
    this.scene.add(o);
    this.requestRender();
  }

  /** Preview units per screen pixel at `at`, to keep a tool's marks a steady size. */
  pixelSize(at: Vec3) {
    return this.unitsPerPixel(new THREE.Vector3(...at));
  }

  setTool(t: Tool) {
    this.sectionLine.cancel();
    this.sectionLine.clear();
    if (this.pickingPart) this.pickCutPart(false);
    // A tool picked from the keyboard mid-drag ends the drag first.
    if (this.moveDrag || this.turnDrag || this.planeDrag) this.cancelPlace();
    // A stroke cut short by a tool picked from the keyboard still ends, so nothing stays held.
    if (this.painting) {
      this.painting = false;
      if (this.tool === "region") this.handlers.endSelect?.();
      else this.handlers.endStroke();
    }
    this.tool = t;
    // In brush mode the left button paints; the right button orbits and the middle pans.
    this.controls.mouseButtons = this.brushes(t) || t === "bucket"
      ? { LEFT: null as unknown as THREE.MOUSE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE }
      : { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    if (!this.brushes(t)) {
      this.cursor.visible = false;
      this.canvas.style.cursor = "";
    }
    if (t !== "measure") this.setHover(null);
    if (t !== "bucket") this.setHighlight(null);
    this.overMesh = false;
    this.sizeBox.visible = t === "size" && this.mesh !== null;
    this.grips.visible = this.sizeBox.visible;
    this.heightLine.visible = false;
    this.hoverSlide = null;
    this.hoverRing = null;
    // The cut starts across the middle the first time its tool is picked; it stays after.
    if (this.planeTool() && !this.section) this.setSection(this.defaultSection());
    this.showHandles();
    this.cutDirty = true;
    // Moving needs the plate to move against.
    this.buildBed();
  }

  private showHandles() {
    const on = this.mesh !== null;
    this.cut.visible = on && this.planeTool() && this.section !== null && !this.sectionLine?.active;
    this.slides.visible = on && (this.tool === "move" || this.cut.visible);
    this.rings.visible = on && (this.tool === "rotate" || this.cut.visible);
    this.placeHandles();
    this.requestRender();
  }

  setBrushColor(hex: string) {
    this.cursorFill.color.set(hex);
    this.requestRender();
  }

  /** Recolours the leaves of the given triangles with `slot`. */
  applyPaint(tris: number[], slot: number) {
    if (!this.data || !this.colors) return;
    const { offsets, labels } = this.data;
    for (const t of tris) {
      for (let l = offsets[t]; l < offsets[t + 1]; l++) labels[l] = slot;
    }
    if (this.view === "filament" && tris.length) {
      const attr = this.mesh!.geometry.getAttribute("color") as THREE.BufferAttribute;
      // Only the bytes that changed go to the GPU, in runs: the whole buffer is
      // tens of megabytes on a large model, a dab a few hundred bytes.
      const sorted = Uint32Array.from(tris).sort();
      let from = -1;
      let to = -1;
      for (const t of sorted) {
        this.colorLeaves(offsets[t], offsets[t + 1]);
        const [a, b] = [offsets[t] * 9, offsets[t + 1] * 9];
        if (from >= 0 && a - to <= 4096) to = Math.max(to, b);
        else {
          if (from >= 0) attr.addUpdateRange(from, to - from);
          [from, to] = [a, b];
        }
      }
      attr.addUpdateRange(from, to - from);
      attr.needsUpdate = true;
    }
    this.requestRender();
  }

  /** Tints `tris` half way to `hex`; null clears the tint. */
  setHighlight(tris: number[] | null, hex = "#ffffff") {
    const n = parseInt(hex.slice(1), 16);
    this.highlight = tris && { tris, rgb: [(n >> 16) & 255, (n >> 8) & 255, n & 255] };
    this.recolorAll();
  }

  private recolorAll() {
    if (!this.data || !this.colors) return;
    this.colorLeaves(0, this.data.labels.length);
    if (this.highlight) {
      const { offsets } = this.data;
      const [hr, hg, hb] = this.highlight.rgb;
      const c = this.colors;
      for (const t of this.highlight.tris) {
        for (let i = offsets[t] * 9; i < offsets[t + 1] * 9; i += 3) {
          c[i] = (c[i] + hr) >> 1; c[i + 1] = (c[i + 1] + hg) >> 1; c[i + 2] = (c[i + 2] + hb) >> 1;
        }
      }
    }
    const attr = this.mesh!.geometry.getAttribute("color") as THREE.BufferAttribute;
    // All of it: ranges left from painting would upload only themselves.
    attr.clearUpdateRanges();
    attr.needsUpdate = true;
    this.requestRender();
  }

  /** The tools whose left button strokes the model: painting, and selecting a region. */
  private brushes(t: Tool = this.tool) {
    return t === "brush" || (t === "region" && !this.regionPicking);
  }

  /** With `on`, a click with the region tool picks the face under it and dragging orbits; otherwise it brushes. */
  setRegionPicking(on: boolean) {
    if (on === this.regionPicking) return;
    this.regionPicking = on;
    if (this.tool === "region") this.setTool("region");
  }

  /** Colours preview triangles (RGB 0–255) over their filament; null puts the filaments back.
   *  With `mix` under 1 the filament shows through, so a highlight never hides the painting. */
  setTriangleTint(colors: (Vec3 | null)[] | null, mix = 1) {
    this.tint = colors && this.data && colors.length === this.data.offsets.length - 1 ? colors : null;
    this.tintMix = mix;
    this.recolorAll();
  }

  /**
   * Shows what cutting a region out would make, in preview units: the faces
   * that close the rest, and with `pull` above 0 each piece moved that far
   * along its way off, so both sides can be seen apart. Null clears it.
   */
  setRegionPreview(preview: { closure: number[]; pieces: number[][]; directions: Vec3[] } | null, pull = 0) {
    for (const child of this.regionView.children) {
      (child as THREE.Mesh).geometry.dispose();
      ((child as THREE.Mesh).material as THREE.Material).dispose();
    }
    this.regionView.clear();
    if (preview) {
      const surface = (flat: number[], color: string, opacity: number, xray: boolean) => {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(flat, 3));
        geo.computeVertexNormals();
        const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
          color: cssColor(color), roughness: 0.7, metalness: 0, flatShading: true, side: THREE.DoubleSide,
          transparent: opacity < 1, opacity, depthTest: !xray, depthWrite: !xray,
        }));
        mesh.renderOrder = xray ? 16 : 15;
        return mesh;
      };
      // The closing faces lie inside the model: seen through it, so the proposal is never hidden.
      if (preview.closure.length) this.regionView.add(surface(preview.closure, "--color-warn", 0.55, true));
      if (pull > 0) {
        preview.pieces.forEach((flat, i) => {
          const piece = surface(flat, "--color-accent", 1, false);
          piece.position.copy(new THREE.Vector3(...(preview.directions[i] ?? [0, 0, 1])).multiplyScalar(pull));
          this.regionView.add(piece);
        });
      }
    }
    this.requestRender();
  }

  /**
   * The colour kit's pieces in place of the model, each in its slot's colour;
   * null brings the model back. Pieces are in mm, `scale` mm to a preview unit.
   */
  setKitPieces(pieces: KitPiece[] | null, scale = 1) {
    for (const child of this.kitView.children) {
      (child as THREE.Mesh).geometry.dispose();
      ((child as THREE.Mesh).material as THREE.Material).dispose();
    }
    this.kitView.clear();
    for (const p of pieces ?? []) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(p.positions.map((v) => v / scale), 3));
      geo.setIndex(new THREE.BufferAttribute(p.index, 1));
      geo.computeVertexNormals();
      const [r, g, b] = this.palette[p.slot] ?? [200, 200, 200];
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        color: new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace), roughness: 0.7, metalness: 0, flatShading: true,
      }));
      // A piece comes out the way it went in, backwards; a body stays put.
      const out = new THREE.Vector3(...p.insert).negate();
      mesh.userData.out = out.lengthSq() > 0 ? out.normalize() : out;
      this.kitView.add(mesh);
    }
    const box = new THREE.Box3().setFromObject(this.kitView);
    this.kitSize = box.isEmpty() ? 0 : box.getSize(new THREE.Vector3()).length();
    if (this.mesh) this.mesh.visible = !pieces;
    this.setKitPull(this.kitPull);
  }

  /** How far the kit's pieces stand out of place: 0 assembled, 1 about half the model's size. */
  setKitPull(pull: number) {
    this.kitPull = pull;
    const reach = this.kitSize * 0.5 * pull;
    for (const child of this.kitView.children) child.position.copy(child.userData.out as THREE.Vector3).multiplyScalar(reach);
    this.requestRender();
  }

  /** The preview triangle a leaf belongs to. */
  private triangleOf(leaf: number): number {
    const offsets = this.data!.offsets;
    let lo = 0, hi = offsets.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (offsets[mid] <= leaf) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  private colorLeaves(from: number, to: number) {
    const { labels, sourceRgb } = this.data!;
    const c = this.colors!;
    const a = this.analysisRgb;
    let tri = this.tint && from < to ? this.triangleOf(from) : 0;
    for (let l = from; l < to; l++) {
      let r: number, g: number, b: number;
      if (this.tint) while (l >= this.data!.offsets[tri + 1]) tri++;
      const tinted = this.tint?.[tri];
      if (a) {
        r = a[l * 3]; g = a[l * 3 + 1]; b = a[l * 3 + 2];
      } else if (this.view === "texture") {
        r = sourceRgb[l * 3]; g = sourceRgb[l * 3 + 1]; b = sourceRgb[l * 3 + 2];
      } else {
        [r, g, b] = this.palette[labels[l]] ?? [200, 200, 200];
      }
      if (tinted) {
        const k = this.tintMix;
        r = Math.round(tinted[0] * k + r * (1 - k)); g = Math.round(tinted[1] * k + g * (1 - k)); b = Math.round(tinted[2] * k + b * (1 - k));
      }
      const i = l * 9;
      c[i] = c[i + 3] = c[i + 6] = r;
      c[i + 1] = c[i + 4] = c[i + 7] = g;
      c[i + 2] = c[i + 5] = c[i + 8] = b;
    }
  }

  // ---- brush ----------------------------------------------------------------

  private rayFrom(e: PointerEvent): [Vec3, Vec3] {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.camera);
    const { origin: o, direction: d } = this.ray.ray;
    return [[o.x, o.y, o.z], [d.x, d.y, d.z]];
  }

  private showCursor(hit: Hit | null) {
    // Over the model the footprint replaces the system cursor.
    this.canvas.style.cursor = this.brushes() ? (hit ? "none" : "crosshair") : "";
    if (!hit) {
      this.cursor.visible = false;
    } else {
      const n = new THREE.Vector3(...hit.normal);
      this.cursor.position.set(...hit.point).addScaledVector(n, this.brushRadius * 0.02);
      this.cursor.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
      this.cursor.scale.setScalar(this.brushRadius);
      this.cursor.visible = true;
    }
    this.requestRender();
  }

  private async onMove(e: PointerEvent) {
    if (this.sectionLine.active) return;
    if (this.pickingPart) { this.canvas.style.cursor = "crosshair"; return; }
    if (this.drag) return this.dragTo(e);
    if (this.moveDrag) return this.slideTo(e);
    if (this.turnDrag) return this.turnTo(e);
    if (this.planeDrag) return this.slidePlaneTo(e);
    // The thickness tool shows the wall under the pointer before the click: from the surface to where it ends.
    if (this.tool === "thickness" && e.buttons === 0 && this.mesh) {
      const [o, dir] = this.rayFrom(e);
      const from = this.clipRay(o, dir);
      this.handlers.thicknessHover?.(from, from ? dir : null);
      return;
    }
    if ((this.tool === "move" || this.tool === "rotate" || this.planeTool()) && e.buttons === 0) {
      this.rayFrom(e);
      let over = false;
      if (this.tool === "move") {
        const slide = this.slideAt();
        over = slide !== null || this.overMesh;
        if (slide !== this.hoverSlide) this.hoverSlide = slide;
        if (slide === null) void this.hoverModel(e);
        else this.overMesh = false;
      } else if (this.tool === "rotate") {
        const ring = this.ringAt();
        over = ring !== null;
        if (ring !== this.hoverRing) this.hoverRing = ring;
      } else {
        this.hoverSlide = this.slideAt();
        this.hoverRing = this.hoverSlide === null ? this.ringAt() : null;
        over = this.hoverSlide !== null || this.hoverRing !== null;
      }
      this.canvas.style.cursor = over ? "grab" : "";
      this.placeHandles();
      this.requestRender();
      return;
    }
    if (this.tool === "size" && e.buttons === 0) {
      const grip = this.gripAt(e);
      if (grip !== this.hoverGrip) {
        // Grows under the pointer.
        this.hoverGrip = grip;
        this.placeGrips();
        this.requestRender();
      }
      this.canvas.style.cursor = grip === null ? "" : "grab";
      return;
    }
    // Measuring: the point under the pointer, and the tape stretched to it.
    this.shift = e.shiftKey;
    if (this.tool === "measure" && this.mesh && !this.pending && e.buttons === 0) {
      this.pending = true;
      const [o, d] = this.rayFrom(e);
      try {
        const hit = await this.pick(o, d);
        this.setHover(hit ? hit.point : null);
      } finally {
        this.pending = false;
      }
      return;
    }
    if (!this.brushes() || !this.mesh || this.pending) return;
    this.pending = true;
    const [o, d] = this.rayFrom(e);
    try {
      if (this.painting) {
        const r = this.tool === "region" ? await this.selectAt(o, d) : await this.paint(o, d);
        this.showCursor(r);
      } else if (e.buttons === 0) {
        this.showCursor(await this.pick(o, d));
      }
    } finally {
      this.pending = false;
    }
  }

  /** Final sizes the labels show, in millimetres; `fmt` writes them in the interface's numbers. */
  setSizeValues(mm: number[] | null, fmt: (n: number) => string = String) {
    this.sizeValues = mm;
    this.sizeFmt = fmt;
    this.showSizes(new THREE.Vector3(1, 1, 1));
  }
  private sizeFmt: (n: number) => string = String;

  private showSizes(f: THREE.Vector3) {
    this.sizeChips.forEach((chip, i) => {
      chip.querySelector(".size-chip__value")!.textContent = this.sizeValues ? this.sizeFmt(this.sizeValues[i] * f.getComponent(i)) : "";
    });
    this.requestRender();
  }

  // ---- size grips -------------------------------------------------------------

  /** The model's box as the preview shows it now, drag included. */
  private liveBox(): THREE.Box3 | null {
    const b = this.mesh?.geometry.boundingBox;
    return b ? b.clone().applyMatrix4(this.mesh!.matrixWorld) : null;
  }

  private placeGrips() {
    this.mesh?.updateMatrixWorld();
    const box = this.liveBox();
    if (!box) return;
    const c = box.getCenter(new THREE.Vector3());
    this.sizeBox.position.copy(c);
    this.sizeBox.scale.copy(box.getSize(new THREE.Vector3()));
    const r = this.markerSize();
    const gap = r * 6;
    const cam = this.camera.position;
    const spots = [
      new THREE.Vector3(box.max.x + gap, c.y, c.z),
      new THREE.Vector3(c.x, box.max.y + gap, c.z),
      new THREE.Vector3(c.x, c.y, box.max.z + gap),
      // The top corner nearest the camera.
      new THREE.Vector3(cam.x < c.x ? box.min.x : box.max.x, cam.y < c.y ? box.min.y : box.max.y, box.max.z),
    ];
    this.grips.children.forEach((g, i) => {
      g.position.copy(spots[i]);
      // The same size on screen at any zoom: 18 px, 24 px under the pointer.
      const px = g.userData.grip === this.hoverGrip || g.userData.grip === this.drag?.grip ? 24 : 18;
      g.scale.setScalar(px * this.unitsPerPixel(g.position));
    });
  }

  /** Preview units one screen pixel spans at `at`. */
  private unitsPerPixel(at: THREE.Vector3) {
    const dist = this.camera.position.distanceTo(at);
    return (2 * dist * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))) / Math.max(1, this.canvas.clientHeight);
  }

  private gripAt(e: PointerEvent): Grip | null {
    if (!this.grips.visible) return null;
    this.rayFrom(e);
    const hit = this.ray.intersectObjects(this.grips.children, false)[0];
    return hit ? (hit.object.userData.grip as Grip) : null;
  }

  /** Starts dragging a grip; the model scales about its base centre, as the size does. */
  private grab(e: PointerEvent) {
    if (this.sectionLine.active) return;
    if (this.tool === "section" && this.pickingPart && e.button === 0) {
      e.stopImmediatePropagation(); e.preventDefault();
      this.down = { x: e.clientX, y: e.clientY };
      this.canvas.setPointerCapture(e.pointerId);
      return;
    }
    // While the last move, turn or resize is still being applied, the pointer orbits.
    if (e.button !== 0 || !this.mesh || this.settling || this.drag || this.moveDrag || this.turnDrag || this.planeDrag) return;
    if (this.tool === "move" || this.tool === "rotate" || this.planeTool()) {
      this.rayFrom(e);
      const started = this.tool === "move" ? this.grabSlide() : this.tool === "rotate" ? this.grabRing(e) : this.grabPlaneSlide() || this.grabRing(e);
      if (!started) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      this.controls.enabled = false;
      this.canvas.setPointerCapture(e.pointerId);
      this.canvas.style.cursor = "grabbing";
      return;
    }
    if (this.tool !== "size") return;
    const grip = this.gripAt(e);
    if (grip === null) return;
    // Ours, not an orbit.
    e.stopImmediatePropagation();
    e.preventDefault();
    const box = this.mesh.geometry.boundingBox!;
    const c = box.getCenter(new THREE.Vector3());
    this.rayFrom(e);
    const pivot = new THREE.Vector3(c.x, c.y, box.min.z);
    const dir = grip === "all" ? this.grips.children[3].position.clone().sub(pivot).normalize() : new THREE.Vector3().setComponent(grip, 1);
    // Where the pointer grabbed is a factor of 1: the model follows it from there.
    const reach = this.along(pivot, dir);
    if (reach === null || reach <= 1e-6) return;
    this.drag = { grip, pivot, dir, reach, factors: new THREE.Vector3(1, 1, 1) };
    this.controls.enabled = false;
    this.canvas.setPointerCapture(e.pointerId);
    this.canvas.style.cursor = "grabbing";
  }

  /** How far along the line from `pivot` in `dir` the last ray passes closest; null when they run parallel. */
  private along(pivot: THREE.Vector3, dir: THREE.Vector3): number | null {
    const { origin: o, direction: u } = this.ray.ray;
    const w0 = pivot.clone().sub(o);
    const b = dir.dot(u);
    const denom = 1 - b * b;
    return denom < 1e-4 ? null : (b * u.dot(w0) - dir.dot(w0)) / denom;
  }

  private dragTo(e: PointerEvent) {
    const d = this.drag!;
    this.rayFrom(e);
    const t = this.along(d.pivot, d.dir);
    if (t === null) return;
    const k = THREE.MathUtils.clamp(t / d.reach, 0.05, 20);
    const all = d.grip === "all" || this.proportional;
    d.factors.set(1, 1, 1);
    if (all) d.factors.setScalar(k);
    else d.factors.setComponent(d.grip as Axis, k);
    // Scale about the pivot: x' = p + (x - p) f.
    const m = this.mesh!;
    m.scale.copy(d.factors);
    m.position.copy(d.pivot).multiply(new THREE.Vector3(1, 1, 1).sub(d.factors));
    this.placeGrips();
    this.showSizes(d.factors);
  }

  private async release() {
    const d = this.drag;
    if (!d) return;
    // Over on release: moving the pointer while the new size loads must not scale it further.
    this.drag = null;
    this.controls.enabled = true;
    this.canvas.style.cursor = "";
    const f = d.factors.toArray() as Vec3;
    if (f.every((v) => Math.abs(v - 1) < 1e-4)) return this.placeGrips();
    // Until the resized mesh arrives, the view keeps showing the size let go at.
    if (!(await this.settle(this.handlers.resize(f)))) {
      // Refused: back to the size the model has.
      this.mesh?.scale.set(1, 1, 1);
      this.mesh?.position.set(0, 0, 0);
      this.placeGrips();
      this.showSizes(new THREE.Vector3(1, 1, 1));
    }
  }

  // ---- moving on the plate --------------------------------------------------
  // The model stays where it is and the plate slides the other way; the camera
  // follows the plate, so on screen the model is what moves.

  /** Millimetres per preview unit. */
  private mmPerUnit() {
    return this.bedPlate?.scale ?? 1;
  }

  private slideAt(): Slide | null {
    if (!this.slides.visible) return null;
    let o: THREE.Object3D | null = this.ray.intersectObjects(this.slides.children.filter((h) => h.visible), true)[0]?.object ?? null;
    while (o && o.userData.slide === undefined) o = o.parent;
    return o ? (o.userData.slide as Slide) : null;
  }

  /**
   * Whether the pointer is over what the cut keeps of the model, asked of the
   * backend's tree while the pointer moves. Three.js would test every triangle
   * on the click itself, which on millions of them stalls the grab.
   */
  private async hoverModel(e: PointerEvent) {
    if (!this.mesh || this.pending) return;
    this.pending = true;
    try {
      const [o, d] = this.rayFrom(e);
      const over = (await this.pick(o, d)) !== null;
      if (over !== this.overMesh && !this.moveDrag) this.canvas.style.cursor = over ? "grab" : "";
      this.overMesh = over;
    } finally {
      this.pending = false;
    }
  }

  /** Where the last ray meets the handle's line or, for the square, the level plane through the base. */
  private slidePoint(slide: Slide, base: THREE.Vector3): THREE.Vector3 | null {
    if (slide === "plane") return this.ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 0, 1), -base.z), new THREE.Vector3());
    const dir = new THREE.Vector3().setComponent(slide, 1);
    const t = this.along(base, dir);
    return t === null ? null : base.clone().addScaledVector(dir, t);
  }

  /** On an arrow, along its axis; on the square or the model itself, anywhere on the plate. */
  private grabSlide(): boolean {
    const box = this.mesh?.geometry.boundingBox;
    const slide = this.slideAt() ?? (this.overMesh ? "plane" : null);
    if (slide === null || !box || !this.bedPlate) return false;
    const base = box.getCenter(new THREE.Vector3()).setZ(box.min.z);
    const from = this.slidePoint(slide, base);
    if (!from) return false;
    const [x, y] = this.bedPlate.plate.offsetMm;
    this.moveDrag = { slide, base, from, d: new THREE.Vector3(), startMm: [x, y], mm: [x, y] };
    return true;
  }

  private slideTo(e: PointerEvent) {
    const m = this.moveDrag!;
    this.rayFrom(e);
    const p = this.slidePoint(m.slide, m.base);
    if (!p) return;
    // The pointer is read with the camera already moved by `d`; on the plate it has gone `d` further.
    const next = p.sub(m.from).add(m.d).setZ(0);
    const k = this.mmPerUnit();
    // Tenths of a millimetre, and the plate's centre catches it from 8 px away.
    const snap = 8 * this.unitsPerPixel(m.base) * k;
    const mm = [0, 1].map((i) => {
      if (m.slide !== "plane" && m.slide !== i) return m.startMm[i];
      const v = m.startMm[i] + next.getComponent(i) * k;
      return Math.abs(v) < snap ? 0 : Math.round(v * 10) / 10;
    }) as [number, number];
    next.set((mm[0] - m.startMm[0]) / k, (mm[1] - m.startMm[1]) / k, 0);
    const step = next.clone().sub(m.d);
    this.camera.position.sub(step);
    this.controls.target.sub(step);
    m.d.copy(next);
    m.mm = mm;
    this.bed.position.set(-next.x, -next.y, 0);
    this.requestRender();
  }

  private async releaseSlide() {
    const m = this.moveDrag!;
    this.moveDrag = null;
    this.controls.enabled = true;
    this.canvas.style.cursor = "";
    if (m.d.lengthSq() < 1e-12) return this.requestRender();
    // Accepted, the new plate arrives through setPlate.
    if (!(await this.settle(this.handlers.move(m.mm)))) this.unslide(m.d);
  }

  /** Waits for a change the backend is applying; no new drag starts meanwhile. */
  private async settle(change: Promise<boolean>): Promise<boolean> {
    this.settling = true;
    try {
      return await change;
    } finally {
      this.settling = false;
    }
  }

  private unslide(d: THREE.Vector3) {
    this.camera.position.add(d);
    this.controls.target.add(d);
    this.bed.position.set(0, 0, 0);
    this.requestRender();
  }

  // ---- turning --------------------------------------------------------------

  private ringAt(): Axis | null {
    if (!this.rings.visible) return null;
    const hit = this.ray.intersectObjects(this.rings.children.map((r) => r.children[1]), false)[0];
    return hit ? (hit.object.parent!.userData.ring as Axis) : null;
  }

  /** The pointer's angle round `centre` on screen, counter-clockwise. */
  private screenAngle(e: PointerEvent, centre: THREE.Vector3) {
    const rect = this.canvas.getBoundingClientRect();
    const p = centre.clone().project(this.camera);
    const x = rect.left + ((p.x + 1) / 2) * rect.width;
    const y = rect.top + ((1 - p.y) / 2) * rect.height;
    return Math.atan2(y - e.clientY, e.clientX - x);
  }

  /** The angle a dragged ring snaps to. */
  setTurnStep(degrees: number) {
    this.turnStep = degrees;
  }

  private grabRing(e: PointerEvent): boolean {
    const axis = this.ringAt();
    const section = this.planeTool() ? this.getSection() : null;
    const centre = section ? new THREE.Vector3(...section.point) : this.mesh?.geometry.boundingBox?.getCenter(new THREE.Vector3());
    if (axis === null || !centre) return false;
    // Counter-clockwise on screen is a positive turn when the axis points at the camera.
    const sign = this.camera.position.getComponent(axis) - centre.getComponent(axis) >= 0 ? 1 : -1;
    this.turnDrag = { axis, centre, sign, last: this.screenAngle(e, centre), total: 0, degrees: 0, section };
    return true;
  }

  private turnTo(e: PointerEvent) {
    const r = this.turnDrag!;
    const a = this.screenAngle(e, r.centre);
    const step = a - r.last;
    r.total += Math.atan2(Math.sin(step), Math.cos(step));
    r.last = a;
    const raw = THREE.MathUtils.radToDeg(r.total * r.sign);
    const snap = e.shiftKey ? 0.1 : r.section ? this.cutSnap : this.turnStep;
    r.degrees = Math.round(raw / snap) * snap;
    // Round the centre: x' = c + q (x - c).
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3().setComponent(r.axis, 1), THREE.MathUtils.degToRad(r.degrees));
    if (r.section) {
      const start = new THREE.Quaternion().setFromEuler(new THREE.Euler(...r.section.rotation.map(THREE.MathUtils.degToRad) as Vec3, "XYZ"));
      const rotation = new THREE.Euler().setFromQuaternion(q.multiply(start), "XYZ");
      this.setSection({ ...r.section, rotation: [rotation.x, rotation.y, rotation.z].map(THREE.MathUtils.radToDeg) as Vec3 });
      this.handlers.section(this.section!);
      return;
    }
    this.mesh!.quaternion.copy(q);
    this.mesh!.position.copy(r.centre).sub(r.centre.clone().applyQuaternion(q));
    this.requestRender();
  }

  private async releaseTurn() {
    const r = this.turnDrag!;
    this.turnDrag = null;
    this.controls.enabled = true;
    this.canvas.style.cursor = "";
    if (r.section) {
      this.placeHandles();
      this.requestRender();
      return;
    }
    // Accepted, the turned mesh arrives through load.
    if (r.degrees % 360 === 0 || !(await this.settle(this.handlers.rotate(r.axis, r.degrees)))) this.unturn();
  }

  private unturn() {
    this.mesh?.quaternion.identity();
    this.mesh?.position.set(0, 0, 0);
    this.requestRender();
  }

  /** Esc during a move or a turn: everything back where it was. */
  private cancelPlace() {
    if (!this.moveDrag && !this.turnDrag && !this.planeDrag) return;
    const section = this.planeDrag?.section ?? this.turnDrag?.section;
    if (this.moveDrag) this.unslide(this.moveDrag.d);
    if (this.turnDrag && !this.turnDrag.section) this.unturn();
    this.moveDrag = null;
    this.turnDrag = null;
    this.planeDrag = null;
    if (section) { this.setSection(section); this.handlers.section(section); }
    this.controls.enabled = true;
    this.canvas.style.cursor = "";
  }

  // ---- the section cut ------------------------------------------------------

  private updateLinePlane(a: { x: number; y: number }, b: { x: number; y: number }, validate: boolean): boolean {
    const box = this.mesh?.geometry.boundingBox;
    if (!box || !this.data) return false;
    const rect = this.canvas.getBoundingClientRect();
    const plane = planeFromStroke(a, b, rect, this.camera, box.getCenter(new THREE.Vector3()));
    const selected = this.lineStart?.selected ?? [];
    const ranges = this.cutParts.length ? this.cutParts.filter((_, i) => !selected.length || selected.includes(i))
      : [{ previewStart: 0, previewEnd: this.data.labels.length }];
    const error = typeof plane === "string" ? plane
      : validate && !strokeCrossesMesh(a, b, rect, this.camera, plane, this.data.positions, ranges) ? "misses" : null;
    if (error || typeof plane === "string") {
      if (validate) this.handlers.sectionLine(true, error ?? "misses");
      return false;
    }
    this.setSection({ ...(this.lineStart ?? this.defaultSection()), ...plane });
    this.handlers.section(this.section!);
    return true;
  }

  private updateCutPreview() {
    this.cutDirty = false;
    const section = this.section;
    if (!section || !this.data || !this.planeTool()) {
      this.cutExtent = null;
      this.cutPreview.show(null, false, null, false);
      this.halfLabels.forEach((button) => button.hidden = true);
      return;
    }
    const ranges = this.cutParts.length ? this.cutParts.filter((_, i) => !section.selected.length || section.selected.includes(i))
      : [{ previewStart: 0, previewEnd: this.data.labels.length }];
    // Connectors keep both halves: the far one shows as a solid ghost.
    const both = this.keepBoth || this.tool === "connect";
    this.cutPreview.show(this.clip, both, null, false);
    this.cutExtent = null;
    this.cutPreview.calculate(this.data.positions, ranges, section.point, sectionNormal(section), (extent) => {
      this.cutExtent = extent;
      this.cutPreview.show(this.clip, both, extent, section.selected.length > 0);
      const size = (box: THREE.Box3) => box.isEmpty() ? null : box.getSize(new THREE.Vector3()).toArray() as Vec3;
      this.handlers.cutDimensions(size(extent.low), size(extent.high));
      this.requestRender();
    });
    this.requestRender();
  }

  setCutBoth(both: boolean) {
    this.keepBoth = both;
    this.cutDirty = true;
    this.requestRender();
  }

  chooseCutSide(flip: boolean) {
    if (this.tool === "connect") return this.handlers.halfPicked?.(flip);
    if (!this.section || this.sectionLine.active) return;
    this.setCutBoth(false);
    this.handlers.cutChoice(false);
    this.setSection({ ...this.section, flip }, true);
    this.handlers.section(this.section!);
  }

  pickCutPart(active: boolean) {
    this.sectionLine.cancel();
    this.sectionLine.clear();
    this.pickingPart = active;
    this.controls.mouseButtons = active
      ? { LEFT: null as unknown as THREE.MOUSE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE }
      : { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    this.canvas.style.cursor = active ? "crosshair" : "";
    this.handlers.cutPicking(active);
  }

  drawSectionLine() {
    if (this.sectionLine.active) return this.sectionLine.cancel();
    if (!this.mesh || this.settling) return;
    if (this.tool !== "section") this.setTool("section");
    if (this.pickingPart) this.pickCutPart(false);
    this.cancelPlace();
    this.controls.update();
    this.lineStart = this.getSection();
    this.sectionLine.start();
  }

  cancelSectionLine() { this.sectionLine.cancel(); }

  defaultSection(axis: Axis = 2): Section {
    return { point: (this.sectionBox()?.getCenter(new THREE.Vector3()).toArray() ?? [0, 0, 0]) as Vec3,
      rotation: axis === 0 ? [0, 90, 0] : axis === 1 ? [-90, 0, 0] : [0, 0, 0], flip: false, selected: [] };
  }

  setCutSnap(degrees: number) {
    if (Number.isFinite(degrees) && degrees > 0) {
      this.cutSnap = degrees;
    }
  }

  setCutParts(parts: Summary["parts"]) {
    this.cutParts = parts;
    if (parts[parts.length - 1]?.previewEnd === this.data?.labels.length) this.applySection();
  }

  private sectionBox(): THREE.Box3 | null {
    if (!this.data || !this.section?.selected.length) return this.mesh?.geometry.boundingBox?.clone() ?? null;
    const box = new THREE.Box3();
    for (const i of this.section.selected) {
      const part = this.cutParts[i];
      if (!part) continue;
      for (let v = part.previewStart * 9; v < part.previewEnd * 9; v += 3) box.expandByPoint(new THREE.Vector3().fromArray(this.data.positions, v));
    }
    return box.isEmpty() ? null : box;
  }

  /** The projected bounds along the normal; used by the slider and its drag. */
  sectionRange(s: Section): [number, number] {
    const box = this.sectionBox();
    if (!box) return [0, 1];
    const n = new THREE.Vector3(...sectionNormal(s));
    const c = box.getCenter(new THREE.Vector3()).dot(n);
    const d = box.getSize(new THREE.Vector3());
    const radius = (Math.abs(n.x) * d.x + Math.abs(n.y) * d.y + Math.abs(n.z) * d.z) / 2;
    return [c - radius, c + radius];
  }

  /** Uses the exact same point and normal that are sent to Rust. */
  setSection(s: Section | null, preserveStroke = false) {
    if (!preserveStroke && !this.sectionLine?.active) this.sectionLine?.clear();
    this.section = s && { ...s, point: [...s.point], rotation: [...s.rotation], selected: [...s.selected] };
    this.applySection();
    this.showHandles();
  }

  getSection(): Section | null {
    return this.section && { ...this.section, point: [...this.section.point], rotation: [...this.section.rotation], selected: [...this.section.selected] };
  }

  /** Puts the clipping plane where the section says, on the model as it is now. */
  private applySection() {
    this.cutDirty = true;
    const box = this.mesh?.geometry.boundingBox;
    const s = this.section;
    if (s && box) {
      const n = new THREE.Vector3(...sectionNormal(s)).multiplyScalar(s.flip ? 1 : -1);
      this.clip.setFromNormalAndCoplanarPoint(n, new THREE.Vector3(...s.point));
    }
    const planes = s && box ? [this.clip] : [];
    if (this.wire) {
      const m = this.wire.material as THREE.Material;
      if ((m.clippingPlanes?.length ?? 0) !== planes.length) m.needsUpdate = true;
      m.clippingPlanes = planes;
    }
    if (this.mesh) {
      // Uncut, the inner faces are never seen: not drawn at all.
      this.mesh.children[0].visible = planes.length > 0;
      // Geometry groups apply clipping only to selected parts, retaining the rest.
      const geo = this.mesh.geometry;
      geo.clearGroups();
      if (!Array.isArray(this.mesh.material)) {
        const surface = this.mesh.material;
        this.mesh.material = [surface, surface.clone()];
        const inside = this.mesh.children[0] as THREE.Mesh;
        const material = inside.material as THREE.Material;
        inside.material = [material, material.clone()];
      }
      const insideMaterials = (this.mesh.children[0] as THREE.Mesh).material as THREE.Material[];
      for (const [i, material] of [...this.mesh.material, ...insideMaterials].entries()) {
        const clipping = i % 2 === 0 ? planes : [];
        if ((material.clippingPlanes?.length ?? 0) !== clipping.length) material.needsUpdate = true;
        material.clippingPlanes = clipping;
      }
      insideMaterials[1].visible = false;
      if (this.cutParts.length) {
        this.cutParts.forEach((part, i) => geo.addGroup(part.previewStart * 3, (part.previewEnd - part.previewStart) * 3,
          s && s.selected.length && !s.selected.includes(i) ? 1 : 0));
      } else geo.addGroup(0, geo.getAttribute("position").count, 0);
    }
    this.requestRender();
  }

  /** A point the cut does not hide. */
  private kept(p: THREE.Vector3) {
    return !this.section || this.clip.distanceToPoint(p) >= -1e-4;
  }

  /** The ray from where it enters what the cut keeps, so picking skips what is hidden; null when it never enters. */
  private clipRay(o: Vec3, d: Vec3): Vec3 | null {
    if (!this.section) return o;
    if (this.section.selected.length && this.mesh) {
      // An unselected piece is fully visible, including on the discarded side.
      this.ray.set(new THREE.Vector3(...o), new THREE.Vector3(...d));
      const hit = this.ray.intersectObject(this.mesh, true).find((h) => {
        const part = this.cutParts.findIndex((p) => h.faceIndex != null && h.faceIndex >= p.previewStart && h.faceIndex < p.previewEnd);
        return !this.section!.selected.includes(part) || this.kept(h.point);
      });
      return hit ? hit.point.addScaledVector(new THREE.Vector3(...d), -1e-5).toArray() as Vec3 : null;
    }
    const origin = new THREE.Vector3(...o);
    const dist = this.clip.distanceToPoint(origin);
    if (dist >= 0) return o;
    const toward = this.clip.normal.dot(new THREE.Vector3(...d));
    if (toward <= 1e-9) return null;
    origin.addScaledVector(new THREE.Vector3(...d), -dist / toward);
    return [origin.x, origin.y, origin.z];
  }

  private async pick(o: Vec3, d: Vec3): Promise<Hit | null> {
    const from = this.clipRay(o, d);
    if (!from) return null;
    const hit = await this.handlers.pick(from, d);
    return hit && (this.section?.selected.length || this.kept(new THREE.Vector3(...hit.point))) ? hit : null;
  }

  /** Paints only where the cut keeps the model. */
  private async paint(o: Vec3, d: Vec3): Promise<PaintResult | null> {
    const from = this.clipRay(o, d);
    if (!from || (this.section && !(await this.pick(from, d)))) return null;
    return this.handlers.paint(from, d);
  }

  /** Selects only where the cut keeps the model, as painting does. */
  private async selectAt(o: Vec3, d: Vec3): Promise<PaintResult | null> {
    const from = this.clipRay(o, d);
    if (!from || !this.handlers.select || (this.section && !(await this.pick(from, d)))) return null;
    return this.handlers.select(from, d);
  }

  private grabPlaneSlide(): boolean {
    const section = this.getSection();
    const slide = this.slideAt();
    if (!section || slide === null) return false;
    const base = new THREE.Vector3(...section.point);
    const from = this.slidePoint(slide, base);
    if (!from) return false;
    this.planeDrag = { slide, base, from, section };
    return true;
  }

  private slidePlaneTo(e: PointerEvent) {
    const drag = this.planeDrag!;
    this.rayFrom(e);
    const point = this.slidePoint(drag.slide, drag.base);
    if (!point) return;
    const delta = point.sub(drag.from);
    const mm = this.mmPerUnit();
    const step = e.shiftKey ? 0.01 : 0.1;
    const position = drag.section.point.map((v, axis) => {
      if (drag.slide === "plane" ? axis === 2 : axis !== drag.slide) return v;
      return Math.round((v + delta.getComponent(axis)) * mm / step) * step / mm;
    }) as Vec3;
    this.setSection({ ...drag.section, point: position });
    this.handlers.section(this.section!);
  }

  private releasePlaneSlide() {
    this.planeDrag = null;
    this.controls.enabled = true;
    this.canvas.style.cursor = "";
    this.placeHandles();
    this.requestRender();
  }

  // ---- handles --------------------------------------------------------------

  /** Keeps the move, rotate and cut handles on the model at a steady size on screen. */
  private placeHandles() {
    const box = this.mesh?.geometry.boundingBox;
    if (!box) return;
    const c = box.getCenter(new THREE.Vector3());
    const isCut = this.planeTool() && this.section !== null;
    const centre = isCut ? new THREE.Vector3(...this.section!.point) : c;
    if (this.slides.visible) {
      const base = isCut ? centre : c.clone().setZ(box.min.z);
      this.slides.position.copy(base);
      this.slides.scale.setScalar(80 * this.unitsPerPixel(base));
      const active = this.planeDrag?.slide ?? this.moveDrag?.slide ?? this.hoverSlide;
      this.slides.children.forEach((h) => {
        h.visible = h.userData.slide !== 2 || isCut;
        const hot = h.userData.slide === active;
        h.scale.setScalar(hot ? 1.12 : 1);
        h.traverse((o) => {
          const m = (o as THREE.Mesh).material as THREE.MeshBasicMaterial | undefined;
          if (m?.visible) m.opacity = hot ? 1 : 0.85;
        });
      });
    }
    if (this.rings.visible) {
      this.rings.position.copy(centre);
      const upp = this.unitsPerPixel(centre);
      const radius = 105 * upp;
      const active = this.turnDrag?.axis ?? this.hoverRing;
      this.rings.children.forEach((ring) => {
        const hot = ring.userData.ring === active;
        const tube = (hot ? 3.5 : 2) * upp;
        // Rebuilt only when the zoom or the hover changes its width enough to see.
        if (Math.abs(radius - (ring.userData.radius ?? 0)) > radius * 0.025 || Math.abs(tube - (ring.userData.tube ?? 0)) > tube * 0.08) {
          const [shown, pick] = ring.children as THREE.Mesh[];
          shown.geometry.dispose();
          pick.geometry.dispose();
          shown.geometry = new THREE.TorusGeometry(radius, tube, 8, 128);
          pick.geometry = new THREE.TorusGeometry(radius, 8 * upp, 6, 64);
          ring.userData.radius = radius;
          ring.userData.tube = tube;
        }
        // While turning, only the ring being dragged.
        ring.visible = !this.turnDrag || hot;
      });
    }
    if (this.cut.visible && this.section) {
      const s = this.section;
      this.cut.position.set(...s.point);
      this.cut.quaternion.setFromEuler(new THREE.Euler(...s.rotation.map(THREE.MathUtils.degToRad) as Vec3, "XYZ"));
      // The sheet spans the box a little past its two other axes.
      const size = box.getSize(new THREE.Vector3()).multiplyScalar(1.12);
      const projection = (v: THREE.Vector3) => {
        v.applyQuaternion(this.cut.quaternion);
        return Math.abs(v.x) * size.x + Math.abs(v.y) * size.y + Math.abs(v.z) * size.z;
      };
      const w = projection(new THREE.Vector3(1, 0, 0));
      const h = projection(new THREE.Vector3(0, 1, 0));
      this.cut.children[0].scale.set(w, h, 1);
      this.cut.children[1].scale.set(w, h, 1);
      this.cutGrid.scale.set(w, h, 1);
      // The coordinate label sits near the sheet's corner; it is not another helper.
      this.cut.updateMatrixWorld();
      const cam = this.cut.worldToLocal(this.camera.position.clone());
      this.cutLabelAnchor.position.set(Math.sign(cam.x || 1) * w / 2, Math.sign(cam.y || 1) * h / 2, 0);
    }
    // Picked before the next frame draws them.
    [this.slides, this.rings, this.cut].forEach((g) => g.visible && g.updateMatrixWorld(true));
  }

  /** The label a move, a turn or the cut shows, and where. */
  private placeReading(): { text: string; at: THREE.Vector3; cls: string } | null {
    const box = this.mesh?.geometry.boundingBox;
    if (!box) return null;
    const fmt = this.sizeFmt;
    if (this.moveDrag) {
      const [x, y] = this.moveDrag.mm;
      return { text: `X ${fmt(x)} · Y ${fmt(y)} mm`, at: this.moveDrag.base, cls: "is-live" };
    }
    if (this.turnDrag) {
      const r = this.turnDrag;
      return { text: `${"XYZ"[r.axis]} ${r.degrees > 0 ? "+" : ""}${Math.round(r.degrees)}°`, at: r.centre, cls: `is-${"xyz"[r.axis]}` };
    }
    if (this.cut.visible && this.section) {
      const s = this.section;
      return { text: s.point.map((v, i) => `${"XYZ"[i]} ${fmt(v * this.mmPerUnit())}`).join(" · ") + " mm",
        at: this.cutLabelAnchor.getWorldPosition(new THREE.Vector3()), cls: "is-live" };
    }
    return null;
  }

  /** The printer's plate under the model; `scale` turns preview units into millimetres. */
  setPlate(plate: Plate, scale: number) {
    this.bedPlate = { plate, scale };
    this.buildBed();
  }

  /** Shows the printer's plate, or just a soft shadow under the model. */
  setBedVisible(on: boolean) {
    this.showBed = on;
    this.buildBed();
  }

  private buildBed() {
    this.bed.clear();
    this.bed.position.set(0, 0, 0);
    this.plateRects = [];
    const box = this.mesh?.geometry.boundingBox;
    const on = (this.showBed || this.tool === "move") && this.bedPlate !== null && box !== undefined && box !== null;
    this.bed.visible = on;
    this.plate.visible = !on && this.mesh !== null;
    if (!on) {
      this.syncPlateTags(0);
      return this.requestRender();
    }
    const { plate, scale } = this.bedPlate!;
    // Each plate's pieces have their centre on the plate's centre, as the 3MF places them.
    // An empty plate takes the place it keeps in the row, after the plate before it.
    const checks: (Plate | Plate["plates"][number])[] = plate.plates.length ? plate.plates : [plate];
    const bedW = (plate.area.x1 - plate.area.x0) / scale;
    const occupied = checks.map((g) => !("objects" in g) || g.objects > 0);
    const first = occupied.indexOf(true);
    const span = (i: number) => Math.max(bedW, "sizeMm" in checks[i] ? (checks[i] as Plate["plates"][number]).sizeMm[0] / scale : 0);
    const centreOf = (i: number) => ("centre" in checks[i] && checks[i].objects > 0 ? new THREE.Vector3(...(checks[i] as Plate["plates"][number]).centre) : box.getCenter(new THREE.Vector3()));
    const centres: THREE.Vector3[] = new Array(checks.length);
    if (first < 0) {
      checks.forEach((_, i) => (centres[i] = box.getCenter(new THREE.Vector3()).setX(i * bedW * 1.2)));
    } else {
      centres[first] = centreOf(first);
      for (let i = first + 1; i < checks.length; i++) {
        const prev = centres[i - 1];
        centres[i] = occupied[i] ? centreOf(i) : new THREE.Vector3(prev.x + span(i - 1) / 2 + bedW * 0.2 + bedW / 2, prev.y, prev.z);
      }
      for (let i = first - 1; i >= 0; i--) {
        const next = centres[i + 1];
        centres[i] = new THREE.Vector3(next.x - span(i + 1) / 2 - bedW * 0.2 - bedW / 2, next.y, next.z);
      }
    }
    const z = box.min.z - 0.02 / scale;
    const active = Math.min(this.activePlate, checks.length - 1);
    checks.forEach((check, i) => this.buildPlate(check, centres[i], z, scale, plate.prefs.towerGapMm, checks.length > 1 && i === active));
    this.syncPlateTags(checks.length);
    this.requestRender();
  }

  /** One numbered tag per plate, at its front left corner, when there is more than one. */
  private syncPlateTags(count: number) {
    const shown = count > 1 ? count : 0;
    while (this.plateTags.length < shown) {
      const i = this.plateTags.length;
      const tag = Object.assign(document.createElement("button"), { type: "button", className: "plate-tag" });
      tag.addEventListener("click", () => this.handlers.plateClick?.(i));
      this.plateLayer.append(tag);
      this.plateTags.push(tag);
    }
    this.plateTags.forEach((tag, i) => {
      tag.hidden = i >= shown;
      tag.textContent = String(i + 1);
      tag.setAttribute("aria-pressed", String(i === this.activePlate));
    });
  }

  /** One plate under the pieces whose centre is `c`. */
  private buildPlate(plate: Pick<Plate, "area" | "excluded" | "tower" | "model">, c: THREE.Vector3, z: number, scale: number, towerGap: number, active = false) {
    const mx = (plate.model.x0 + plate.model.x1) / 2;
    const my = (plate.model.y0 + plate.model.y1) / 2;
    const flat = (r: { x0: number; y0: number; x1: number; y1: number }, color: string, opacity: number, lift: number) => {
      const w = (r.x1 - r.x0) / scale;
      const d = (r.y1 - r.y0) / scale;
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(Math.max(w, 1e-3), Math.max(d, 1e-3)),
        new THREE.MeshBasicMaterial({ color: cssColor(color), transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide }),
      );
      mesh.position.set(c.x + ((r.x0 + r.x1) / 2 - mx) / scale, c.y + ((r.y0 + r.y1) / 2 - my) / scale, z + lift / scale);
      mesh.renderOrder = 1;
      this.bed.add(mesh);
      const edge = new THREE.LineSegments(
        new THREE.EdgesGeometry(mesh.geometry),
        new THREE.LineBasicMaterial({ color: cssColor(color === "--color-paper-3" ? "--color-muted" : color), transparent: true, opacity: 0.9 }),
      );
      edge.position.copy(mesh.position);
      this.bed.add(edge);
    };
    const a = plate.area;
    const ax = c.x + ((a.x0 + a.x1) / 2 - mx) / scale;
    const ay = c.y + ((a.y0 + a.y1) / 2 - my) / scale;
    const [hw, hd] = [(a.x1 - a.x0) / scale / 2, (a.y1 - a.y0) / scale / 2];
    this.plateRects.push({ x0: ax - hw, y0: ay - hd, x1: ax + hw, y1: ay + hd, z });
    flat(plate.area, active ? "--color-accent-soft" : "--color-paper-3", 0.9, 0);
    if (active) {
      // A thicker frame round the active plate, slightly outside its edge.
      const r = 0.012 * Math.max(hw, hd);
      const pts = [[-hw - r, -hd - r], [hw + r, -hd - r], [hw + r, hd + r], [-hw - r, hd + r], [-hw - r, -hd - r]]
        .map(([x, y]) => new THREE.Vector3(ax + x, ay + y, z + 0.005 / scale));
      for (let k = 0; k < 3; k++) {
        const o = (k - 1) * r * 0.35;
        const line = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(pts.map((p) => p.clone().add(new THREE.Vector3(Math.sign(p.x - ax) * o, Math.sign(p.y - ay) * o, 0)))),
          new THREE.LineBasicMaterial({ color: cssColor("--color-accent-deep") }),
        );
        line.renderOrder = 2;
        this.bed.add(line);
      }
    }
    plate.excluded.forEach((e) => flat(e, "--color-ink-2", 0.35, 0.01));
    if (plate.tower) {
      const g = towerGap;
      const t = plate.tower;
      flat({ x0: t.x0 - g, y0: t.y0 - g, x1: t.x1 + g, y1: t.y1 + g }, "--color-warn", 0.25, 0.02);
      flat(t, "--color-warn", 0.85, 0.03);
    }
  }

  /** The object under a point of the window, and its plate; or with no object there, the plate under it. */
  pickObject(clientX: number, clientY: number): { object: number | null; plate: number | null } {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.camera);
    const hit = this.mesh ? this.ray.intersectObject(this.mesh, false).find((h) => this.kept(h.point)) : undefined;
    const part = hit?.faceIndex != null ? this.cutParts.find((p) => hit.faceIndex! >= p.previewStart && hit.faceIndex! < p.previewEnd) : undefined;
    if (part) return { object: part.object, plate: part.plate };
    const z = this.plateRects[0]?.z ?? 0;
    const floor = this.ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 0, 1), -z), new THREE.Vector3());
    const plate = floor ? this.plateRects.findIndex((r) => floor.x >= r.x0 && floor.x <= r.x1 && floor.y >= r.y0 && floor.y <= r.y1) : -1;
    return { object: null, plate: plate >= 0 ? plate : null };
  }

  /** Lights up the faces of `object` (while its menu is open, say); null puts the colours back. */
  highlightObject(object: number | null) {
    if (!this.data) return;
    if (object === null) return this.setTriangleTint(null);
    const accent = cssColor("--color-accent");
    const rgb: Vec3 = [accent.r * 255, accent.g * 255, accent.b * 255].map(Math.round) as Vec3;
    const tint: (Vec3 | null)[] = new Array(this.data.offsets.length - 1).fill(null);
    for (const p of this.cutParts.filter((p) => p.object === object && p.previewEnd > p.previewStart)) {
      for (let t = this.triangleOf(p.previewStart), end = this.triangleOf(p.previewEnd - 1); t <= end; t++) tint[t] = rgb;
    }
    this.setTriangleTint(tint, 0.45);
  }

  /** Which plate is the active one. */
  setActivePlate(plate: number) {
    if (plate === this.activePlate) return;
    this.activePlate = plate;
    this.buildBed();
  }

  /** The shown mesh's box in preview units, or null before a model is loaded. */
  modelBox(): { min: Vec3; max: Vec3 } | null {
    const b = this.mesh?.geometry.boundingBox;
    return b ? { min: b.min.toArray() as Vec3, max: b.max.toArray() as Vec3 } : null;
  }

  private markerSize() {
    return (this.mesh?.geometry.boundingSphere?.radius ?? 50) * 0.012;
  }

  /** The second point as it would be placed: with Shift, on the first point's axis it moves most along. */
  private target(): Vec3 | null {
    const p = this.hover;
    const from = this.tapePoints.length === 1 ? this.tapePoints[0] : null;
    if (!p || !from || !this.shift) return p;
    const delta = p.map((v, i) => v - from[i]);
    const axis = [0, 1, 2].reduce((a, i) => (Math.abs(delta[i]) > Math.abs(delta[a]) ? i : a), 0);
    return from.map((v, i) => (i === axis ? p[i] : v)) as Vec3;
  }

  private setHover(p: Vec3 | null) {
    this.hover = p;
    const at = this.target();
    this.hoverDot.visible = at !== null;
    const r = this.markerSize();
    if (at) {
      this.hoverDot.position.set(...at);
      this.hoverDot.scale.setScalar(r);
    }
    // From the first point to the pointer while the second is still to come.
    const from = this.tapePoints.length === 1 ? this.tapePoints[0] : null;
    this.rubber.visible = at !== null && from !== null;
    if (at && from) {
      this.rubber.geometry.setFromPoints([new THREE.Vector3(...from), new THREE.Vector3(...at)]);
      const mat = this.rubber.material as THREE.LineDashedMaterial;
      const axis = axisOf(from, at);
      mat.color.copy(cssColor(axis === null ? "--color-accent-deep" : AXIS_COLOURS[axis]));
      mat.dashSize = r * 2;
      mat.gapSize = r * 1.2;
      this.rubber.computeLineDistances();
    }
    this.requestRender();
  }

  /** Puts the HTML labels where their 3D anchors land on screen. */
  private placeOverlay() {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const screen = (v: THREE.Vector3) => {
      const p = v.clone().project(this.camera);
      return p.z > 1 ? null : { x: ((p.x + 1) / 2) * w, y: ((1 - p.y) / 2) * h };
    };
    const put = (el: HTMLElement, at: { x: number; y: number } | null) => {
      el.hidden = at === null;
      if (at) el.style.transform = `translate(${at.x}px, ${at.y}px) translate(-50%, -50%)`;
    };
    // Plate numbers at each plate's front left corner; hidden while that corner is off screen.
    this.plateTags.forEach((tag, i) => {
      const r = this.plateRects[i];
      if (tag.hidden && !r) return;
      const at = r ? screen(new THREE.Vector3(r.x0, r.y0, r.z)) : null;
      const inside = at && at.x >= 0 && at.y >= 0 && at.x <= w && at.y <= h ? at : null;
      if (r && this.plateRects.length > 1) put(tag, inside); else tag.hidden = true;
    });
    const labelPoints = this.cutExtent && this.planeTool() && !this.sectionLine.active && !this.pickingPart
      ? [this.cutExtent.low, this.cutExtent.high].map((box) => box.isEmpty() ? null : screen(box.getCenter(new THREE.Vector3()))) : [null, null];
    if (labelPoints[0] && labelPoints[1] && Math.hypot(labelPoints[0].x - labelPoints[1].x, labelPoints[0].y - labelPoints[1].y) < 70) {
      labelPoints[0].x -= 38; labelPoints[1].x += 38;
    }
    this.halfLabels.forEach((button, i) => {
      button.setAttribute("aria-pressed", String(this.keepBoth || this.tool === "connect" || this.section?.flip === Boolean(i)));
      put(button, labelPoints[i]);
    });

    const pts = this.tapePoints;
    const target = this.target();
    const pair = pts.length === 2 ? [pts[0], pts[1]] : pts.length === 1 && target ? [pts[0], target] : null;
    if (pair) {
      const [a, b] = pair.map((p) => new THREE.Vector3(...p));
      const axis = axisOf(pair[0], pair[1]);
      this.tapeLabel.textContent = this.handlers.distance(pair[0], pair[1], axis ?? "free");
      this.tapeLabel.className = `tape-label${pts.length === 1 ? " is-live" : ""}${axis === null ? "" : ` is-${"xyz"[axis]}`}`;
      put(this.tapeLabel, screen(a.add(b).multiplyScalar(0.5)));
    } else put(this.tapeLabel, null);

    if (this.wallAt) {
      const [a, b] = this.wallAt.map((p) => new THREE.Vector3(...p));
      put(this.wallLabel, screen(a.add(b).multiplyScalar(0.5)));
    } else put(this.wallLabel, null);

    // Nothing measured yet: the height, on the vertical edge nearest the camera.
    const mbox = this.mesh?.geometry.boundingBox;
    const showHeight = this.tool === "measure" && pts.length === 0 && mbox !== null && mbox !== undefined;
    this.heightLine.visible = showHeight;
    if (showHeight) {
      const cam = this.camera.position;
      const c = mbox.getCenter(new THREE.Vector3());
      const x = cam.x < c.x ? mbox.min.x : mbox.max.x;
      const y = cam.y < c.y ? mbox.min.y : mbox.max.y;
      const lo: Vec3 = [x, y, mbox.min.z];
      const hi: Vec3 = [x, y, mbox.max.z];
      this.heightLine.geometry.setFromPoints([new THREE.Vector3(...lo), new THREE.Vector3(...hi)]);
      this.heightLabel.textContent = this.handlers.distance(lo, hi, "height");
      put(this.heightLabel, screen(new THREE.Vector3(x, y, c.z)));
    } else put(this.heightLabel, null);

    // What a move, a turn or the cut reads while it is shown.
    this.placeHandles();
    const place = this.placeReading();
    if (place) {
      this.placeLabel.textContent = place.text;
      this.placeLabel.className = `tape-label ${place.cls}`;
    }
    put(this.placeLabel, place && screen(place.at));

    const box = this.liveBox();
    if (this.tool !== "size" || !box || !this.sizeValues) {
      this.sizeChips.forEach((chip) => put(chip, null));
      return;
    }
    if (!this.drag) this.placeGrips();
    // Each handle sits on the edge of its axis nearest the camera.
    const cam = this.camera.position;
    const near = (axis: number) =>
      (Math.abs(cam.getComponent(axis) - box.min.getComponent(axis)) < Math.abs(cam.getComponent(axis) - box.max.getComponent(axis)) ? box.min : box.max).getComponent(axis);
    const c = box.getCenter(new THREE.Vector3());
    const edges = [
      new THREE.Vector3(c.x, near(1), box.min.z),
      new THREE.Vector3(near(0), c.y, box.min.z),
      new THREE.Vector3(near(0), near(1), c.z),
    ];
    this.sizeChips.forEach((chip, i) => put(chip, screen(edges[i])));
  }

  /** Diagnostic markers in preview units, drawn over the model. With `values`, each point is
   *  coloured against `threshold` (a thickness map); without, the view pans to the findings. */
  setFindings(points: Vec3[], values?: (number | null)[], threshold = 0) {
    for (const child of this.findings.children) {
      if (child instanceof THREE.Points) { child.geometry.dispose(); (child.material as THREE.Material).dispose(); }
    }
    this.findings.clear();
    if (points.length) {
      const geometry = new THREE.BufferGeometry().setFromPoints(points.map(p => new THREE.Vector3(...p)));
      const tone = (v: number | null | undefined) => v === undefined ? FINDING : v === null ? UNMEASURED : v < threshold ? FINDING : ENOUGH;
      geometry.setAttribute("color", new THREE.Float32BufferAttribute(points.flatMap((_, i) => tone(values ? values[i] : undefined)), 3));
      const markers = new THREE.Points(geometry, new THREE.PointsMaterial({ size: 9, sizeAttenuation: false, vertexColors: true, depthTest: false, transparent: true }));
      markers.renderOrder = 30;
      this.findings.add(markers);
      if (!values) {
        // Pan, keeping the angle and distance the user chose.
        geometry.computeBoundingBox();
        const center = geometry.boundingBox!.getCenter(new THREE.Vector3());
        this.camera.position.add(center.clone().sub(this.controls.target));
        this.controls.target.copy(center);
        this.controls.update();
      }
    }
    this.requestRender();
  }

  // ---- mesh helpers: wireframe and wall thickness ----------------------------------

  /** Draws the mesh's edges over it (preview units), or with null takes them away. */
  setWire(wire: { positions: Float32Array; ends: Uint32Array } | null) {
    if (this.wire) {
      this.scene.remove(this.wire);
      this.wire.geometry.dispose();
      (this.wire.material as THREE.Material).dispose();
      this.wire = null;
    }
    if (wire) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(wire.positions, 3));
      geo.setIndex(new THREE.BufferAttribute(wire.ends, 1));
      const mat = new THREE.LineBasicMaterial({ color: cssColor("--color-ink"), transparent: true, opacity: 0.45, depthWrite: false });
      this.wire = new THREE.LineSegments(geo, mat);
      this.wire.renderOrder = 6;
      this.scene.add(this.wire);
      this.applySection();
    }
    this.requestRender();
  }

  /** Marks a measured wall: from where it was measured to the surface across, with `label`. Null clears. */
  setWall(at: [Vec3, Vec3] | null, label = "") {
    this.wall.clear();
    this.wallAt = at;
    this.wallLabel.textContent = label;
    if (at) {
      const r = this.markerSize();
      const mat = (name: string) => new THREE.MeshBasicMaterial({ color: cssColor(name), depthTest: false, transparent: true });
      for (const p of at) {
        const dot = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), mat("--color-accent-deep"));
        dot.position.set(...p);
        dot.renderOrder = 27;
        this.wall.add(dot);
      }
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(at.map((p) => new THREE.Vector3(...p))),
        new THREE.LineBasicMaterial({ color: cssColor("--color-accent-deep"), depthTest: false, transparent: true }),
      );
      line.renderOrder = 26;
      this.wall.add(line);
    }
    this.requestRender();
  }

  // ---- analysis views ---------------------------------------------------------

  /** Paints the model with an analysis, or with "none" its colours again. Nothing is measured here
   *  but the faces' slope: thickness and edges come from the printability report. */
  setAnalysis(mode: Analysis, data: AnalysisData | null) {
    this.analysis = mode;
    this.analysisData = data;
    this.buildAnalysis();
    this.recolorAll();
  }

  getAnalysis(): Analysis {
    return this.analysis;
  }

  /** Colours per leaf and edge lines for the current analysis and mesh. */
  private buildAnalysis() {
    for (const child of this.edgeLines.children) {
      const line = child as THREE.LineSegments;
      line.geometry.dispose();
      (line.material as THREE.Material).dispose();
    }
    this.edgeLines.clear();
    this.analysisRgb = null;
    const d = this.analysisData;
    if (this.analysis === "none" || !d || !this.data) return;
    const p = this.data.positions;
    const leaves = this.data.labels.length;
    const rgb = new Uint8Array(leaves * 3);
    const put = (l: number, c: [number, number, number]) => rgb.set(c, l * 3);
    if (this.analysis === "overhang") {
      let floor = Infinity;
      for (let i = 2; i < p.length; i += 3) floor = Math.min(floor, p[i]);
      const limit = THREE.MathUtils.clamp(d.overhangDeg, 0, 89.9);
      for (let l = 0; l < leaves; l++) {
        const i = l * 9;
        const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2];
        const vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz);
        const onPlate = p[i + 2] <= floor + d.plateTol && p[i + 5] <= floor + d.plateTol && p[i + 8] <= floor + d.plateTol;
        // How far past the limit the face looks down, as the analysis measures it: asin(-nz).
        const angle = len > 0 && nz < 0 ? THREE.MathUtils.radToDeg(Math.asin(Math.min(1, -nz / len))) : -1;
        put(l, onPlate || angle <= limit ? NEUTRAL : ramp(0.66 * (1 - (angle - limit) / (90 - limit))));
      }
    } else if (this.analysis === "thickness" && d.thickness) {
      const { points, mm, threshold } = d.thickness;
      const nearest = nearestIndex(points);
      for (let l = 0; l < leaves; l++) {
        const i = l * 9;
        const at: Vec3 = [(p[i] + p[i + 3] + p[i + 6]) / 3, (p[i + 1] + p[i + 4] + p[i + 7]) / 3, (p[i + 2] + p[i + 5] + p[i + 8]) / 3];
        const k = nearest(at);
        const v = k < 0 ? null : mm[k];
        // Red under the minimum, through amber and yellow up to green at twice it.
        put(l, v === null ? UNKNOWN : v < threshold ? RAMP[0] : ramp(0.33 + 0.67 * Math.min(1, (v - threshold) / threshold)));
      }
    } else {
      for (let l = 0; l < leaves; l++) put(l, NEUTRAL);
      const lines = (segments: [Vec3, Vec3][], colour: string) => {
        if (!segments.length) return;
        const geo = new THREE.BufferGeometry().setFromPoints(segments.flatMap(([a, b]) => [new THREE.Vector3(...a), new THREE.Vector3(...b)]));
        const mat = new THREE.LineBasicMaterial({ color: cssColor(colour), depthTest: false, transparent: true });
        const seg = new THREE.LineSegments(geo, mat);
        seg.renderOrder = 25;
        this.edgeLines.add(seg);
      };
      lines(d.edges?.open ?? [], "--color-error");
      lines(d.edges?.bad ?? [], "--color-warn");
    }
    this.analysisRgb = rgb;
  }

  /** Brings `points` (preview units) into view: the camera keeps its angle and comes close enough to see them. */
  frameOn(points: Vec3[]) {
    if (!points.length) return;
    const box = new THREE.Box3().setFromPoints(points.map((q) => new THREE.Vector3(...q)));
    const centre = box.getCenter(new THREE.Vector3());
    const model = this.mesh?.geometry.boundingSphere?.radius ?? 1;
    // Never closer than a fifth of the model, so the zone is seen in its place.
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, model * 0.2);
    const dist = (radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2))) * 1.2;
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.controls.target.copy(centre);
    this.camera.position.copy(centre).addScaledVector(dir, dist);
    this.camera.near = Math.min(this.camera.near, dist / 100);
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.requestRender();
  }

  /**
   * Tints the faces that would rest on the plate if the model were turned so
   * `down` (preview axes, as the model stands now) faced it: the lowest along
   * `down`, facing it. Null clears. Returns how many leaf triangles it tinted.
   */
  setResting(down: Vec3 | null): number {
    if (this.resting) {
      this.scene.remove(this.resting);
      this.resting.geometry.dispose();
      (this.resting.material as THREE.Material).dispose();
      this.resting = null;
    }
    const box = this.mesh?.geometry.boundingBox;
    if (!down || !this.data || !box) {
      this.requestRender();
      return 0;
    }
    const p = this.data.positions;
    const d = new THREE.Vector3(...down).normalize();
    const along = (i: number) => p[i] * d.x + p[i + 1] * d.y + p[i + 2] * d.z;
    let base = -Infinity;
    for (let i = 0; i < p.length; i += 3) base = Math.max(base, along(i));
    // The same tolerance the backend takes for touching the plate.
    const tol = box.getSize(new THREE.Vector3()).length() * 1e-3;
    const picked: number[] = [];
    const [a, b, c] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    for (let i = 0; i < p.length; i += 9) {
      if (along(i) < base - tol || along(i + 3) < base - tol || along(i + 6) < base - tol) continue;
      a.fromArray(p, i);
      b.fromArray(p, i + 3);
      c.fromArray(p, i + 6);
      if (b.clone().sub(a).cross(c.clone().sub(a)).dot(d) <= 0) continue;
      for (let k = 0; k < 9; k++) picked.push(p[i + k]);
    }
    if (picked.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(picked, 3));
      const mat = new THREE.MeshBasicMaterial({
        color: cssColor("--color-rest"), transparent: true, opacity: 0.75, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, depthWrite: false,
      });
      this.resting = new THREE.Mesh(geo, mat);
      this.resting.renderOrder = 5;
      this.scene.add(this.resting);
    }
    this.requestRender();
    return picked.length / 9;
  }

  /** Shows the measured points (preview units) and the line between them. */
  setMeasure(points: Vec3[]) {
    this.tapePoints = points;
    this.tape.clear();
    const r = this.markerSize();
    const mat = (name: string) => new THREE.MeshBasicMaterial({ color: cssColor(name), depthTest: false, transparent: true });
    const dot = new THREE.SphereGeometry(r, 16, 12);
    const ring = new THREE.SphereGeometry(r * 1.45, 16, 12);
    for (const p of points) {
      const outer = new THREE.Mesh(ring, mat("--glint"));
      const inner = new THREE.Mesh(dot, mat("--color-ink"));
      outer.position.set(...p);
      inner.position.set(...p);
      outer.renderOrder = 20;
      inner.renderOrder = 21;
      this.tape.add(outer, inner);
    }
    if (points.length === 2) {
      const geo = new THREE.BufferGeometry().setFromPoints(points.map((p) => new THREE.Vector3(...p)));
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: cssColor("--color-ink"), depthTest: false, transparent: true }));
      line.renderOrder = 22;
      this.tape.add(line);
    }
    this.setHover(this.tool === "measure" ? this.hover : null);
  }

  private onDown(e: PointerEvent) {
    if ((this.tool === "measure" || this.tool === "bucket" || this.tool === "thickness" || this.tool === "separate" || this.tool === "connect" || (this.tool === "region" && this.regionPicking)) && e.button === 0) {
      this.down = { x: e.clientX, y: e.clientY };
    }
    if (this.drag || this.moveDrag || this.turnDrag || this.planeDrag) return;
    if (!this.brushes() || e.button !== 0 || !this.mesh) return;
    this.painting = true;
    this.canvas.setPointerCapture(e.pointerId);
    this.pending = false;
    void this.onMove(e);
  }

  private onUp(e: PointerEvent) {
    if (this.drag) return void this.release();
    if (this.moveDrag) return void this.releaseSlide();
    if (this.turnDrag) return void this.releaseTurn();
    if (this.planeDrag) return this.releasePlaneSlide();
    // A click, not a drag to orbit, places a measuring point.
    const d = this.down;
    this.down = null;
    if (this.tool === "thickness" && d && this.mesh && e.target === this.canvas && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) {
      const [o, dir] = this.rayFrom(e);
      // Through the section: the wall is measured where the cut shows it.
      const from = this.clipRay(o, dir);
      if (from) this.handlers.thickness?.(from, dir);
    }
    if (this.tool === "section" && this.pickingPart && d && this.mesh && e.button === 0) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) {
        this.rayFrom(e);
        const hit = this.ray.intersectObject(this.mesh, false)[0];
        const part = hit && this.cutParts.findIndex((p) => hit.faceIndex != null && hit.faceIndex >= p.previewStart && hit.faceIndex < p.previewEnd);
        if (part != null && part >= 0 && this.section) {
          const selected = e.ctrlKey || e.metaKey ? [...this.section.selected] : [];
          const index = selected.indexOf(part);
          if (index >= 0) selected.splice(index, 1); else selected.push(part);
          this.setSection({ ...this.section, selected });
          this.handlers.section(this.section!);
          if (!e.ctrlKey && !e.metaKey) this.pickCutPart(false);
        }
      }
      if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
      return;
    }
    if (this.tool === "connect" && d && this.section && e.target === this.canvas && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) {
      this.rayFrom(e);
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3(...sectionNormal(this.section)), new THREE.Vector3(...this.section.point));
      const hit = this.ray.ray.intersectPlane(plane, new THREE.Vector3());
      this.handlers.planeClick?.(hit ? (hit.toArray() as Vec3) : null);
    }
    const picks = this.tool === "separate" || (this.tool === "region" && this.regionPicking);
    if (picks && d && this.mesh && this.data && e.target === this.canvas && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) {
      this.rayFrom(e);
      const hit = this.ray.intersectObject(this.mesh, false)[0];
      this.handlers.toolClick?.(this.tool, hit?.faceIndex != null ? this.triangleOf(hit.faceIndex) : null, e.ctrlKey || e.metaKey || e.shiftKey);
    }
    if (this.tool === "bucket" && d && this.mesh && e.target === this.canvas && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) {
      const [o, dir] = this.rayFrom(e);
      this.handlers.bucket(o, dir);
    }
    if (this.tool === "measure" && d && this.mesh && e.target === this.canvas && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) {
      this.shift = e.shiftKey;
      // With Shift the point is where the tape shows it, on the axis; otherwise on the model.
      const placed = this.shift && this.tapePoints.length === 1 ? this.target() : null;
      if (placed) this.handlers.measure(placed);
      else {
        const [o, dir] = this.rayFrom(e);
        void this.pick(o, dir).then((hit) => hit && this.handlers.measure(hit.point));
      }
    }
    if (!this.painting) return;
    this.painting = false;
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    if (this.tool === "region") this.handlers.endSelect?.();
    else this.handlers.endStroke();
  }
}

/** Nearest of `points` to a query, through a uniform grid; -1 with no points. */
function nearestIndex(points: Vec3[]): (q: Vec3) => number {
  if (!points.length) return () => -1;
  const lo = [0, 1, 2].map((k) => Math.min(...points.map((q) => q[k])));
  const hi = [0, 1, 2].map((k) => Math.max(...points.map((q) => q[k])));
  const span = Math.max(...hi.map((v, k) => v - lo[k]), 1e-6);
  // About two points per cell along the longest side.
  const n = Math.max(1, Math.min(64, Math.round(Math.cbrt(points.length) / 1.3)));
  const size = span / n;
  const dims = hi.map((v, k) => Math.max(1, Math.ceil((v - lo[k]) / size) + 1));
  const cell = (q: Vec3) => q.map((v, k) => Math.min(dims[k] - 1, Math.max(0, Math.floor((v - lo[k]) / size))));
  const grid = new Map<number, number[]>();
  const key = (c: number[]) => (c[0] * dims[1] + c[1]) * dims[2] + c[2];
  points.forEach((q, i) => {
    const k = key(cell(q));
    const list = grid.get(k);
    if (list) list.push(i);
    else grid.set(k, [i]);
  });
  const reach = Math.max(...dims);
  return (q) => {
    const c = cell(q);
    let best = -1;
    let bestD = Infinity;
    // Rings of cells outwards until no closer point can be further out.
    for (let r = 0; r <= reach; r++) {
      if (best >= 0 && (r - 1) * size > Math.sqrt(bestD)) break;
      for (let x = c[0] - r; x <= c[0] + r; x++) {
        if (x < 0 || x >= dims[0]) continue;
        for (let y = c[1] - r; y <= c[1] + r; y++) {
          if (y < 0 || y >= dims[1]) continue;
          for (let z = c[2] - r; z <= c[2] + r; z++) {
            if (z < 0 || z >= dims[2]) continue;
            if (Math.max(Math.abs(x - c[0]), Math.abs(y - c[1]), Math.abs(z - c[2])) !== r) continue;
            for (const i of grid.get(key([x, y, z])) ?? []) {
              const d = (points[i][0] - q[0]) ** 2 + (points[i][1] - q[1]) ** 2 + (points[i][2] - q[2]) ** 2;
              if (d < bestD) {
                bestD = d;
                best = i;
              }
            }
          }
        }
      }
    }
    return best;
  };
}
