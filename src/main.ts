// Wires the window: file in (drop or dialog), settings out to Rust, the
// summary back into the panels, and the preview in sync with the painting.
// Every word the user reads comes from the catalogues in ./i18n.
import "@fontsource/schibsted-grotesk/700.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import "@fontsource/dm-mono/400.css";
import "@fontsource/dm-mono/500.css";
import "./styles/app.css";
import { spectrumPanel } from "./spectrum";
import "./styles/section-line.css";

import * as THREE from "three";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import {
  api,
  isAppError,
  type BucketPick,
  type Filament,
  type Filaments,
  type KitContents,
  type KitMethod,
  type KitPins,
  type KitOptions,
  type KitPreview,
  type KitProgress,
  type KitResult,
  type PlatePrefs,
  type PrinterProfile,
  type Printers,
  type Prefs,
  type Progress,
  type Issues,
  type MeshFix,
  type OrientationPlan,
  type PrintabilityReport,
  type Summary,
  type TurnResult,
  type Vec3,
  type WastePrefs,
  type Cloned,
} from "./api";
import { applyStatic, currentLang, inputValue, LANGS, length, list, mass, num, onLangChange, setLang, t, tKey, volume, type Key, type Lang } from "./i18n";
import { menubar } from "./menubar";
import { Picker, type PickerItem, type PickerTexts } from "./picker";
import { companionsDrop, gatherCompanions } from "./companions";
import { currentVersion, findUpdate, installUpdate, type Update } from "./updater";
import { setupPrintability, wallTarget } from "./printability";
import { Viewer, sectionNormal, type Analysis, type AnalysisData, type Axis, type ThumbAngle, type Section, type Tool, type View } from "./viewer";
import { CutPanel } from "./cut-panel";
import { CutReview } from "./cut-review";
import { SeparatePanel } from "./separate-panel";
import { ConnectPanel } from "./connect-panel";
import { SplitPanel } from "./split-panel";
import { RegionPanel } from "./region-panel";

type State = "empty" | "converting" | "error" | "ready";

// Containers without a scrollbar never stay scrolled (see app.css): a focus
// that scrolled one anyway is undone at once, so the app never shifts out of place.
const FIXED = "html, body, .app, .work, .stage, .stage__view, .stage__foot";
document.addEventListener("scroll", (e) => {
  const el = e.target === document ? document.documentElement : e.target;
  if (el instanceof Element && el.matches(FIXED) && getComputedStyle(el).overflowY !== "auto" && (el.scrollTop || el.scrollLeft)) {
    el.scrollTop = 0;
    el.scrollLeft = 0;
  }
}, true);

const app = document.querySelector<HTMLElement>("[data-app]")!;
const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const live = $<HTMLParagraphElement>("#live");
const nf = (n: number, d = 0) => num(n, d);
/** Millimetres as a printer spec reads them: 0,4, 0,25, 256. */
const mm = (n: number) => num(n, 2, false);
const dims = (v: number[], d = 1) => `${v.map((x) => nf(x, d)).join(" × ")} mm`;
/** What Blender can import for us; `bp_blend::INPUT_EXTENSIONS` is the same list. */
const MODEL_EXTENSIONS = ["blend", "obj", "fbx", "gltf", "glb", "ply"];
const MODEL_EXT = new RegExp(`\\.(${MODEL_EXTENSIONS.join("|")})$`, "i");
const PROJECT_EXT = /\.bpproj$/i;

let summary: Summary | null = null;
/** Where the open document was last saved or opened as a project, and whether it changed since. */
let projectPath: string | null = null;
let dirty = false;
let printers: Printers | null = null;
let prefs: Prefs | null = null;
/** Swaps before the last change, to show what a setting did. */
let previousSwaps: number | null = null;
let brushSlot = 0;
let state: State = "empty";
/** The error shown in the tray, kept to word it again in another language. */
let shownError: unknown = null;
let step: Progress = { key: "blender", name: "" };

function bind(key: string, text: string) {
  document.querySelectorAll(`[data-bind="${key}"]`).forEach((el) => (el.textContent = text));
}

/** A backend error in the user's language. */
/** The line of a Blender log that says what went wrong: the exception at the
 *  end of a Python traceback, else the last line with "error", else the last line. */
function blenderCause(log: string): string {
  const lines = log.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const exc = [...lines].reverse().find((l) => /^[A-Z]\w*(Error|Exception)\b/.test(l));
  return exc ?? [...lines].reverse().find((l) => /error/i.test(l)) ?? lines[lines.length - 1] ?? "";
}

function errText(e: unknown): string {
  if (isAppError(e)) {
    const params = { ...e.params };
    // A whole Python traceback helps no one in the panel: its cause does. The full log stays in the tooltip.
    if (e.key === "error.blenderFailed" && typeof params.detail === "string") params.detail = blenderCause(params.detail);
    for (const [k, v] of Object.entries(params)) if (typeof v === "number") params[k] = mm(v);
    return tKey(e.key, params, t("error.unknown", { detail: String(e.params?.detail ?? e.key) }));
  }
  return String(e);
}

function setState(s: State, error?: unknown) {
  state = s;
  app.dataset.state = s;
  if (s === "error") shownError = error ?? shownError;
  bind("error", s === "error" ? errText(shownError) : "");
  const full = isAppError(shownError) && typeof shownError.params?.detail === "string" ? shownError.params.detail : "";
  $(".tray__error .label__msg").title = s === "error" ? full : "";
  bind("step", tKey(`progress.${step.key}`, { name: step.name }, step.name));
  $<HTMLButtonElement>("#choose").disabled = s === "converting";
  for (const id of ["#export", "#open-zip"]) $<HTMLButtonElement>(id).setAttribute("aria-disabled", String(s !== "ready"));
  live.textContent = t(`state.${s}` as Key);
}

// ---- toast ------------------------------------------------------------------------

const toastEl = $<HTMLDivElement>("#toast");
const toastAction = $<HTMLButtonElement>("#toast-action");
let toastTimer = 0;
let onToastAction: (() => void) | null = null;

/** Hides the notice. */
const hideToast = () => toastEl.matches(":popover-open") && toastEl.hidePopover();

/** Where the notice lives when no dialog is open. */
const toastHome = toastEl.parentElement!;

/** Shows the notice in the window's corner. It is a popover, so it lands above
 *  any open dialog; it moves into that dialog, since a modal dialog makes
 *  everything outside it inert and a click on the notice would reach the
 *  dialog's backdrop instead. */
function raiseToast() {
  hideToast();
  const host = document.querySelector<HTMLDialogElement>("dialog[open]") ?? toastHome;
  if (toastEl.parentElement !== host) host.append(toastEl);
  toastEl.showPopover();
}

/** A visible notice on the stage. Errors stay until closed; the rest fade after 8 s. */
function toast(message: string, kind: "ok" | "error" = "ok", action?: { label: string; run: () => void }, sticky = false) {
  window.clearTimeout(toastTimer);
  bind("toast", message);
  toastEl.dataset.kind = kind;
  toastEl.setAttribute("role", kind === "error" ? "alert" : "status");
  raiseToast();
  onToastAction = action?.run ?? null;
  toastAction.hidden = !action;
  if (action) toastAction.textContent = action.label;
  if (kind !== "error" && !sticky) toastTimer = window.setTimeout(hideToast, 8000);
}
$("#toast-close").addEventListener("click", hideToast);
toastAction.addEventListener("click", () => {
  hideToast();
  onToastAction?.();
});

/** Runs a backend change with the stage marked as working; errors become a toast. */
async function work<T>(fn: () => Promise<T>): Promise<T | undefined> {
  app.classList.add("is-working");
  try {
    return await fn();
  } catch (e) {
    toast(errText(e), "error");
    return undefined;
  } finally {
    app.classList.remove("is-working");
  }
}

/** A change that repaints: apply, render, refresh the mesh. */
const apply = (call: () => Promise<Summary | null>, done?: () => void) =>
  work(async () => {
    previousSwaps = summary?.estimate.swaps ?? null;
    const s = await call();
    if (s) {
      dirty = true;
      render(s);
      await reloadMesh();
    }
    done?.();
  });

// ---- viewer ------------------------------------------------------------------------

/** Measured points without the per-axis stretch, so they stay on the model when it is resized. */
let measured: Vec3[] = [];

const viewer = new Viewer($<HTMLCanvasElement>("#viewport"), {
  contextMenu: (at, object, plate) => openContextMenu(at, object, plate),
  plateClick: (plate) => setActivePlate(plate),
  pick: (o, d) => api.pick(o, d),
  paint: async (o, d) => {
    if (!summary) return null;
    const r = await api.paint(o, d, radiusMm(), brushSlot);
    if (r) viewer.applyPaint(r.tris, brushSlot);
    return r;
  },
  endStroke: () => {
    previousSwaps = summary?.estimate.swaps ?? null;
    dirty = true;
    void api.endStroke().then(render);
  },
  bucket: (o, d) => {
    bucketRay = [o, d];
    void probeBucket();
  },
  measure: (p) => {
    const st = summary?.size.stretch ?? [1, 1, 1];
    if (measured.length >= 2) measured = [];
    measured.push(p.map((v, i) => v / st[i]) as Vec3);
    syncMeasure();
  },
  distance: (a, b, kind) => {
    const d = nf(Math.hypot(...a.map((v, i) => v - b[i])) * (summary?.size.previewScale ?? 1), 2);
    return kind === "free" ? t("measure.short", { d }) : kind === "height" ? t("measure.height", { d }) : t("measure.axis", { axis: "XYZ"[kind], d });
  },
  resize: async (f) => {
    if (!summary) return false;
    const next = summary.size.targetMm.map((v, i) => Math.round(v * f[i] * 10) / 10);
    if (!next.every((v) => v >= SIZE_MIN && v <= SIZE_MAX)) {
      toast(t("error.sizeRange", { min: nf(SIZE_MIN), max: nf(SIZE_MAX) }), "error");
      return false;
    }
    return (await apply(() => api.setSize(next as Vec3))) !== undefined;
  },
  // Moving changes no geometry: the plate is checked again, the mesh stays.
  move: async (mm) => {
    previousSwaps = summary?.estimate.swaps ?? null;
    const s = summary ? await work(() => api.setOffset(mm)) : undefined;
    if (s) {
      dirty = true;
      render(s);
    }
    return s !== undefined;
  },
  rotate: async (axis, degrees) => (summary ? turn(() => api.rotate(axis, degrees)) : false),
  // Malla's section slides the same plane as the cut; the cut's panel only follows its own.
  section: (s) => (clipOn ? syncClip() : syncSection(s)),
  thickness: (o, d) => void measureWall(o, d),
  thicknessHover: (o, d) => hoverWallAt(o, d),
  sectionLine: (active, error) => {
    cutDrawing = active;
    syncCutDrawing();
    queueCutReview();
    if (error) toast(t(error === "tooShort" ? "cut.lineTooShort" : "cut.lineMisses"), "error");
  },
  cutChoice: (both) => {
    keepOther.checked = both;
    syncCutChoice();
  },
  cutPicking: (active) => {
    cutPicking = active;
    $("#cut-pick-part").setAttribute("aria-pressed", String(active));
    setHint(t(active ? "cut.pickPartHelp" : "hint.section"));
  },
  cutDimensions: (low, high) => {
    cutDimensions = [low, high];
    showCutDimensions();
  },
  toolClick: (tool, triangle, additive) => {
    if (tool === "separate") separatePanel.click(triangle, additive);
    if (tool === "region") void regionPanel.click(triangle, additive);
  },
  planeClick: (point) => connectPanel.click(point),
  halfPicked: (b) => connectPanel.half(b),
  select: (o, d) => (summary ? regionPanel.stroke(o, d) : Promise.resolve(null)),
  endSelect: () => regionPanel.endStroke(),
});

/** Points in preview units for the current size. */
const measuredInPreview = () => {
  const st = summary?.size.stretch ?? [1, 1, 1];
  return measured.map((p) => p.map((v, i) => v * st[i]) as Vec3);
};

function syncMeasure() {
  const pts = measuredInPreview();
  viewer.setMeasure(pts);
  $<HTMLButtonElement>("#measure-clear").hidden = pts.length === 0;
  if (pts.length === 2 && summary) {
    const k = summary.size.previewScale;
    const d = pts[1].map((v, i) => Math.abs(v - pts[0][i]) * k);
    bind("measure", t("measure.distance", { d: nf(Math.hypot(...d), 2), x: nf(d[0], 2), y: nf(d[1], 2), z: nf(d[2], 2) }));
  } else {
    bind("measure", pts.length === 1 ? t("measure.second") : app.dataset.tool === "measure" ? t("measure.first") : "");
  }
}
$("#measure-clear").addEventListener("click", () => {
  measured = [];
  syncMeasure();
});

// ---- placing on the plate, turning and the section cut -----------------------------

function renderPlace(s: Summary) {
  const [x, y] = s.plate.offsetMm;
  bind("placeOffset", t("place.offset", { x: nf(x, 1), y: nf(y, 1) }));
  $<HTMLButtonElement>("#place-centre").disabled = x === 0 && y === 0;
  $<HTMLButtonElement>("#rotate-reset").disabled = !s.plate.rotated;
  $<HTMLButtonElement>("#cut-undo").disabled = !s.plate.canUndoCut;
  const objects = s.plate.objects;
  bind("cutCount", objects > 1 ? String(objects) : "");
  bind("cutObjects", objects > 1 ? t("cut.objects", { n: objects }) : "");
}
$("#place-centre").addEventListener("click", () => void work(() => api.setOffset([0, 0])).then((s) => {
  if (!s) return;
  dirty = true;
  render(s);
}));

/**
 * A turn. When the whole model turned as it is, the preview is moved where it
 * stands rather than fetched again. The measured points belong to the old orientation.
 */
async function turn(call: () => Promise<TurnResult>): Promise<boolean> {
  measured = [];
  previousSwaps = summary?.estimate.swaps ?? null;
  const done = await work(async () => {
    const r = await call();
    dirty = true;
    render(r.summary);
    if (r.rigid) {
      viewer.moveMesh(r.rigid.matrix, r.rigid.shift);
      syncBrush();
      syncMeasure();
      wall = null;
      syncWall();
      if (wireOn) void refreshWire();
    } else {
      await reloadMesh();
    }
    return true;
  });
  return done === true;
}
document.querySelectorAll<HTMLButtonElement>("button[data-turn]").forEach((b) => b.addEventListener("click", () => void turn(() => api.rotate(Number(b.dataset.turn), 90))));
$("#rotate-reset").addEventListener("click", () => void turn(() => api.resetRotation()));
const turnStep = $<HTMLSelectElement>("#turn-step");
turnStep.addEventListener("change", () => {
  viewer.setTurnStep(Number(turnStep.value));
  if (app.dataset.tool === "rotate") setHint(t("hint.rotate", { step: num(Number(turnStep.value)) }));
});
viewer.setTurnStep(Number(turnStep.value));

let cutDrawing = false;
let cutPicking = false;
let cutValidated = false;
let cutDimensions: [Vec3 | null, Vec3 | null] = [null, null];
const cutReview = new CutReview<{ section: Section; both: boolean; lay: boolean }>({
  run: ({ section: s, both, lay }) => api.previewCut(s.point, sectionNormal(s), !s.flip, both, lay, s.selected),
  pending: () => {
    cutValidated = false;
    $<HTMLButtonElement>("#cut-apply").disabled = true;
    $("#cut-status").textContent = t("cut.checking");
    $("#cut-status").dataset.state = "pending";
  },
  result: (objects, error) => {
    cutValidated = objects !== null;
    $<HTMLButtonElement>("#cut-apply").disabled = !cutValidated;
    $("#cut-status").textContent = objects !== null ? t("cut.validated", { n: objects }) : errText(error);
    $("#cut-status").dataset.state = objects !== null ? "valid" : "error";
  },
});
function queueCutReview() {
  const section = viewer.getSection();
  const available = summary && section && app.dataset.tool === "section";
  cutReview.schedule(available && !cutDrawing ? { section, both: keepOther.checked, lay: $<HTMLInputElement>("#cut-lay").checked } : null);
  if (!available || cutDrawing) {
    cutValidated = false;
    $<HTMLButtonElement>("#cut-apply").disabled = true;
    $("#cut-status").textContent = cutDrawing ? t("cut.adjusting") : "";
  }
}
function showCutDimensions() {
  const size = (value: Vec3 | null) => value ? value.map((v) => nf(v * (summary?.size.previewScale ?? 1), 1)).join(" × ") + " mm" : "—";
  $("#cut-extents").textContent = `A: ${size(cutDimensions[0])} · B: ${size(cutDimensions[1])}`;
  document.querySelectorAll<HTMLButtonElement>(".cut-half").forEach((button, i) => {
    button.setAttribute("aria-label", t("cut.chooseHalf", { side: i ? "B" : "A" }));
    button.title = t("cut.chooseHalf", { side: i ? "B" : "A" });
  });
}
const cutPanel = new CutPanel({
  current: () => currentCut(),
  set: (s) => setSection(s),
  reset: () => viewer.defaultSection(),
  range: (s) => viewer.sectionRange(s),
  snap: (degrees) => viewer.setCutSnap(degrees),
});
const cutDraw = document.createElement("div");
cutDraw.className = "cut-draw";
const cutDrawButton = Object.assign(document.createElement("button"), { type: "button", className: "btn btn--quiet btn--sm" });
const cutDrawHelp = document.createElement("p");
cutDrawHelp.id = "cut-draw-help";
cutDrawHelp.setAttribute("role", "status");
cutDrawButton.setAttribute("aria-describedby", cutDrawHelp.id);
cutDraw.append(cutDrawButton, cutDrawHelp);
$(".stage__view").append(cutDraw);
cutDrawButton.addEventListener("click", () => viewer.drawSectionLine());
function syncCutDrawing() {
  cutDraw.dataset.drawing = String(cutDrawing);
  cutDrawButton.textContent = t(cutDrawing ? "cut.cancelLine" : "cut.drawLine");
  cutDrawButton.setAttribute("aria-pressed", String(cutDrawing));
  cutDrawHelp.textContent = t(cutDrawing ? "cut.lineHelp" : "cut.lineReady");
  $("#cut-controls").inert = cutDrawing;
  $(".cut-guides").inert = cutDrawing;
  $(".cut-kept").inert = cutDrawing;
  $<HTMLButtonElement>("#cut-apply").disabled = cutDrawing || !cutValidated;
  if (app.dataset.tool === "section") setHint(t(cutDrawing ? "cut.lineHelp" : "hint.section"));
}
syncCutDrawing();
/** The cut's controls under the view, and the mark on its tool while it is on. */
function syncSection(s: Section | null) {
  $<HTMLButtonElement>('button[data-tool="section"]').dataset.on = String(s !== null);
  connectPanel.planeChanged();
  cutPanel.sync(s);
  if (keepOther.checked) $("#cut-side").textContent = t("cut.bothChoice");
  queueCutReview();
}
function setSection(s: Section | null) {
  viewer.cancelSectionLine();
  viewer.setSection(s);
  syncSection(s);
}
const currentCut = (): Section => viewer.getSection() ?? viewer.defaultSection();
$("#cut-off").addEventListener("click", () => {
  setSection(null);
  setTool("orbit");
  selectTab("model");
});
// Cutting for real keeps the side the view shows.
const keepOther = $<HTMLInputElement>("#cut-keep-other");
function syncCutChoice() {
  viewer.setCutBoth(keepOther.checked);
  $("#cut-both").setAttribute("aria-pressed", String(keepOther.checked));
  syncSection(viewer.getSection());
}
keepOther.addEventListener("change", syncCutChoice);
$("#cut-both").addEventListener("click", () => { keepOther.checked = !keepOther.checked; syncCutChoice(); });
$("#cut-lay").addEventListener("change", queueCutReview);
$("#cut-pick-part").addEventListener("click", () => viewer.pickCutPart(!cutPicking));
$("#cut-apply").addEventListener("click", () => {
  const s = viewer.getSection();
  if (!s || !summary || cutDrawing || !cutValidated) return;
  const both = keepOther.checked;
  measured = [];
  void apply(() => api.cutModel(s.point, sectionNormal(s), !s.flip, both, $<HTMLInputElement>("#cut-lay").checked, s.selected), () => {
    setSection(null);
    toast(t(both ? "cut.doneBoth" : "cut.doneKept"), "ok", { label: t("cut.undo"), run: undoCut });
  });
});
function undoCut() {
  measured = [];
  void apply(() => api.undoCut(), () => toast(t("cut.undone")));
}
$("#cut-undo").addEventListener("click", undoCut);

// ---- cutting with connectors ----------------------------------------------------------

const connectPanel = new ConnectPanel({
  summary: () => summary,
  section: () => viewer.getSection(),
  cut: async (at, spec, lay, selected) => {
    const s = viewer.getSection();
    if (!s) return false;
    measured = [];
    let done = false;
    await apply(() => api.cutConnected(s.point, sectionNormal(s), lay, selected, { ...spec, at }, t("con.dowelName")), () => {
      done = true;
      setSection(null);
      setTool("orbit");
      toast(t("con.done", { count: summary?.plate.objects ?? 0, n: summary?.plate.objects ?? 0 }), "ok", { label: t("cut.undo"), run: () => void undo() });
    });
    return done;
  },
  close: () => {
    setSection(null);
    setTool("orbit");
  },
  redraw: () => viewer.requestRender(),
  error: errText,
  colours: (() => {
    const css = (name: string) => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "gray";
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return new THREE.Color(r / 255, g / 255, b / 255);
    };
    return { ok: css("--color-accent"), bad: css("--color-error"), glass: css("--color-ink-2") };
  })(),
});
viewer.addOverlay(connectPanel.preview.group);

// ---- splitting to fit the printer -------------------------------------------------------

const splitPanel = new SplitPanel({
  summary: () => summary,
  box: () => viewer.modelBox(),
  split: async (plan) => {
    measured = [];
    let done = false;
    await apply(() => api.splitForPrinter(plan, t("con.dowelName")), () => {
      done = true;
      setTool("orbit");
      setBed(true);
      viewer.frameAll();
      const plates = Math.max(1, summary?.plate.plates.length ?? 1);
      toast(t("spl.done", { count: summary?.plate.objects ?? 0, n: summary?.plate.objects ?? 0, plates }), "ok", { label: t("cut.undo"), run: () => void undo() });
    });
    return done;
  },
  // Shrinking is the user's call, never the split's.
  shrink: () => void apply(() => api.fitToPlate(), () => toast(t("spl.shrunk"))),
  resize: async (size) => {
    if (!size.every((v) => v >= SIZE_MIN && v <= SIZE_MAX)) {
      toast(t("error.sizeRange", { min: nf(SIZE_MIN), max: nf(SIZE_MAX) }), "error");
      return false;
    }
    return (await apply(() => api.setSize(size), () => toast(t("spl.resized", { size: dims(size, 1) })))) !== undefined;
  },
  close: () => setTool("orbit"),
  redraw: () => viewer.requestRender(),
  error: errText,
  colours: (() => {
    const css = (name: string) => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "gray";
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return new THREE.Color(r / 255, g / 255, b / 255);
    };
    return [css("--axis-x"), css("--axis-y"), css("--axis-z")];
  })(),
});
viewer.addOverlay(splitPanel.planes.group);

// ---- separating pieces -----------------------------------------------------------------

const separatePanel = new SeparatePanel({
  summary: () => summary,
  tint: (colors) => viewer.setTriangleTint(colors),
  separate: async (weldMm, groups, layFlat) => {
    measured = [];
    let done = false;
    await apply(() => api.separatePieces(weldMm, groups, layFlat), () => {
      done = true;
      toast(t("sep.done", { count: summary?.plate.objects ?? 0, n: summary?.plate.objects ?? 0 }), "ok", { label: t("cut.undo"), run: () => void undo() });
    });
    return done;
  },
  // A proposal is only a plane: the Section tool shows it, and cuts once the user confirms.
  review: (p) => {
    const rotation: Vec3 = p.axis === 0 ? [0, 90, 0] : p.axis === 1 ? [-90, 0, 0] : [0, 0, 0];
    setTool("section");
    setSection({ point: p.point, rotation, flip: false, selected: (summary?.parts.length ?? 0) > 1 ? [p.part] : [] });
    setHint(t("sep.reviewHint"));
  },
  close: () => setTool("orbit"),
  error: errText,
});

// ---- cutting a selected region out ---------------------------------------------------

const regionPanel = new RegionPanel({
  summary: () => summary,
  radiusMm: () => radiusMm(),
  tint: (colors, mix) => viewer.setTriangleTint(colors, mix),
  overlay: (preview, pull) => viewer.setRegionPreview(preview, pull),
  apply: async (closure, action) => {
    measured = [];
    let done = false;
    await apply(() => api.applyRegion(closure, action), () => {
      done = true;
      const n = summary?.plate.objects ?? 0;
      toast(action.kind === "remove" ? t("reg.removed") : t("reg.extracted", { count: n, n }), "ok", { label: t("cut.undo"), run: () => void undo() });
    });
    return done;
  },
  cursor: () => syncBrush(),
  picking: (on) => {
    app.dataset.regionPick = on ? "colour" : "brush";
    viewer.setRegionPicking(on);
    if (app.dataset.tool === "region") setHint(t(on ? "hint.regionColour" : "hint.region"));
  },
  refine: async () => {
    const before = summary?.triangles ?? 0;
    await apply(() => api.refineToPaint(), () =>
      toast(t("reg.refined", { count: (summary?.triangles ?? 0) - before, n: nf((summary?.triangles ?? 0) - before) }), "ok", { label: t("cut.undo"), run: () => void undo() }));
  },
  close: () => setTool("orbit"),
  error: errText,
});

// ---- bucket by original colour ---------------------------------------------------------

/** The last bucket click and what it would fill; applied with the brush's slot. */
let bucketRay: [Vec3, Vec3] | null = null;
let bucketFound: BucketPick | null = null;
let bucketRegion = true;
const bucketAdd = $<HTMLInputElement>("#bucket-add");

function syncBucket() {
  document.querySelectorAll<HTMLButtonElement>("button[data-bucket-mode]").forEach((b) =>
    b.setAttribute("aria-pressed", String((b.dataset.bucketMode === "region") === bucketRegion)));
  const p = bucketFound;
  $<HTMLButtonElement>("#bucket-apply").disabled = !p || !p.tris.length;
  $<HTMLButtonElement>("#bucket-cancel").disabled = !p;
  const out = document.querySelector<HTMLElement>('[data-bind="bucketPick"]')!;
  if (!p) {
    out.textContent = app.dataset.tool === "bucket" ? t("bucket.empty") : "";
    return;
  }
  const swatch = Object.assign(document.createElement("span"), { className: "swatch" });
  swatch.style.setProperty("--t", p.added ? p.sampleHex : p.targetHex);
  const source = p.added || p.slot === null
    ? t("bucket.sourceNew", { hex: p.sampleHex })
    : t("bucket.source", { hex: p.targetHex, slot: p.slot + 1 });
  const text = t("bucket.pick", { source, tris: t("bucket.tris", { count: p.tris.length, n: nf(p.tris.length) }), slot: brushSlot + 1 });
  // Far from every target: the palette folded this shade into another.
  const far = !p.added && p.deltaE > 12 ? ` ${t("bucket.far", { de: nf(p.deltaE) })}` : "";
  out.replaceChildren(swatch, text + far);
}

/** Asks what the last click would fill, and tints it with the brush's colour. */
async function probeBucket() {
  if (!bucketRay || !summary) return;
  const found = await work(() => api.bucketPick(bucketRay![0], bucketRay![1], bucketRegion, bucketAdd.checked));
  bucketFound = found ?? null;
  viewer.setHighlight(bucketFound?.tris ?? null, summary.slots[brushSlot]?.hex);
  syncBucket();
}

function clearBucket() {
  bucketRay = null;
  bucketFound = null;
  viewer.setHighlight(null);
  syncBucket();
}

document.querySelectorAll<HTMLButtonElement>("button[data-bucket-mode]").forEach((b) => b.addEventListener("click", () => {
  bucketRegion = b.dataset.bucketMode === "region";
  syncBucket();
  void probeBucket();
}));
bucketAdd.addEventListener("change", () => void probeBucket());
$("#bucket-cancel").addEventListener("click", clearBucket);
$("#bucket-apply").addEventListener("click", () => {
  const ray = bucketRay;
  if (!ray || !bucketFound) return;
  const [region, add, slot] = [bucketRegion, bucketAdd.checked, brushSlot];
  clearBucket();
  void apply(() => api.bucket(ray[0], ray[1], slot, region, add), () =>
    toast(t("bucket.done"), "ok", { label: t("undo.label"), run: () => void undo() }));
});

const radiusInput = $<HTMLInputElement>("#radius");
const radiusMm = () => Number(radiusInput.value);
function syncBrush() {
  bind("radiusOut", `${nf(radiusMm(), 1)} mm`);
  const scale = summary && viewer.modelHeight() > 0 ? summary.sizeMm[2] / viewer.modelHeight() : 1;
  viewer.brushRadius = radiusMm() / scale;
  // The region brush selects rather than paints: its footprint has the selection's colour.
  const hex = app.dataset.tool === "region" ? regionPanel.cursorColour() : summary?.slots[brushSlot]?.hex;
  if (hex) {
    app.style.setProperty("--brush", hex);
    viewer.setBrushColor(hex);
  }
  bind("brushSlot", t("slot.name", { n: brushSlot + 1 }));
}
radiusInput.addEventListener("input", syncBrush);

async function reloadMesh(frame = false) {
  viewer.load(await api.previewMesh(), frame);
  // The triangles may have changed: a pending bucket pick no longer fits them.
  if (bucketRay) clearBucket();
  syncBrush();
  syncMeasure();
  wall = null;
  syncWall();
  if (wireOn) void refreshWire();
  separatePanel.meshChanged();
  splitPanel.meshChanged();
  regionPanel.meshChanged();
}

// ---- Malla's view helpers: the section, the wireframe and the wall thickness ----------

/** The section in Malla: the cut's plane, hiding what lies in front, without cutting anything. */
let clipOn = false;
/** Where each mode left the plane: Malla's section, and the cut's while Malla shows its own. */
let meshClip: Section | null = null;
let cutPlane: Section | null = null;
function syncClip() {
  const s = clipOn ? viewer.getSection() : null;
  $<HTMLButtonElement>('button[data-tool="clip"]').dataset.on = String(clipOn);
  const n = s ? sectionNormal(s) : null;
  document.querySelectorAll<HTMLButtonElement>("button[data-clip-axis]").forEach((b) => b.setAttribute("aria-pressed", String(!!n && Math.abs(n[Number(b.dataset.clipAxis)]) > 1 - 1e-6)));
  $<HTMLButtonElement>("#clip-flip").setAttribute("aria-pressed", String(s?.flip ?? false));
}
function clipStart() {
  if (clipOn) return;
  cutPlane = viewer.getSection();
  clipOn = true;
  viewer.setSection(meshClip ?? viewer.defaultSection());
  syncClip();
}
/** Takes the section away and gives the cut its plane back. */
function clipEnd() {
  if (!clipOn) return;
  meshClip = viewer.getSection();
  clipOn = false;
  viewer.setSection(cutPlane);
  syncSection(cutPlane);
  syncClip();
}
document.querySelectorAll<HTMLButtonElement>("button[data-clip-axis]").forEach((b) => b.addEventListener("click", () => {
  const s = viewer.getSection();
  if (clipOn && s) viewer.setSection({ ...viewer.defaultSection(Number(b.dataset.clipAxis) as Axis), point: s.point, flip: s.flip });
  syncClip();
}));
$("#clip-flip").addEventListener("click", () => {
  const s = viewer.getSection();
  if (clipOn && s) viewer.setSection({ ...s, flip: !s.flip });
  syncClip();
});
$("#clip-off").addEventListener("click", () => {
  clipEnd();
  setTool("orbit");
});

/** The wireframe: the mesh's edges over its faces, fetched again whenever the mesh changes. */
let wireOn = false;
let wireToken = 0;
async function refreshWire() {
  const mine = ++wireToken;
  if (!wireOn || !summary) return viewer.setWire(null);
  const wire = await api.wireMesh().catch(() => null);
  if (mine === wireToken && wireOn) viewer.setWire(wire);
}
function setWire(on: boolean) {
  if (on && app.dataset.tab !== "mesh") selectTab("mesh");
  wireOn = on && !!summary;
  $("#toggle-wire").setAttribute("aria-pressed", String(wireOn));
  void refreshWire();
}
$("#toggle-wire").addEventListener("click", () => setWire(!wireOn));

/** The wall measured with the thickness tool, kept on the model until the mesh changes. */
let wall: { at: [Vec3, Vec3]; mm: number | null } | null = null;
/** The wall under the pointer while it rests on the model, shown before the click pins it. */
let hoverWall: { at: [Vec3, Vec3]; mm: number | null } | null = null;
let hoverBusy = false;
let hoverNext: [Vec3, Vec3] | null | undefined;
async function hoverWallAt(origin: Vec3 | null, dir: Vec3 | null) {
  if (app.dataset.tool !== "thickness" || !summary) return;
  const ray: [Vec3, Vec3] | null = origin && dir ? [origin, dir] : null;
  // One measurement at a time: the latest position waits for the one in flight.
  if (hoverBusy) {
    hoverNext = ray;
    return;
  }
  hoverBusy = true;
  try {
    if (!ray) hoverWall = null;
    else {
      const tolerance = Number(document.querySelector<HTMLInputElement>("#pa-toleranceMm")?.value) || 0.001;
      const w = await api.measureThickness(ray[0], ray[1], tolerance).catch(() => null);
      hoverWall = w ? { at: [w.point, w.across], mm: w.mm } : null;
    }
  } finally {
    hoverBusy = false;
  }
  syncWall();
  if (hoverNext !== undefined) {
    const next = hoverNext;
    hoverNext = undefined;
    void hoverWallAt(next?.[0] ?? null, next?.[1] ?? null);
  }
}
function syncWall() {
  if (app.dataset.tool !== "thickness") hoverWall = null;
  const shown = hoverWall ?? wall;
  const pinned = shown === wall;
  const text = !shown ? (app.dataset.tool === "thickness" ? t("thickness.first") : "")
    : shown.mm === null ? t("thickness.open")
    : pinned ? t("thickness.value", { mm: nf(shown.mm, 2) }) : t("thickness.hover", { mm: nf(shown.mm, 2) });
  bind("thicknessOut", text);
  viewer.setWall(shown && shown.mm !== null ? shown.at : null, shown?.mm != null ? `${nf(shown.mm, 2)} mm` : "");
}
async function measureWall(origin: Vec3, dir: Vec3) {
  if (!summary) return;
  const tolerance = Number(document.querySelector<HTMLInputElement>("#pa-toleranceMm")?.value) || 0.001;
  try {
    const w = await api.measureThickness(origin, dir, tolerance);
    wall = w ? { at: [w.point, w.across], mm: w.mm } : null;
  } catch (e) {
    toast(errText(e), "error");
  }
  syncWall();
}

// ---- rendering the summary ------------------------------------------------------------

/** Why the model does not fit, the first problem first; null when it fits. */
function fitProblem(s: Summary): string | null {
  // Split across plates, the first plate that does not fit speaks, with its number.
  const bad = s.plate.plates.findIndex((g) => !g.fits || !g.fitsHeight);
  if (bad >= 0) {
    const g = s.plate.plates[bad];
    const one = fitProblem({ ...s, sizeMm: g.sizeMm, fitsHeight: g.fitsHeight, plate: { ...s.plate, ...g, plates: [] } });
    return one && t("fit.onPlate", { n: bad + 1, problem: one });
  }
  const [x, y, z] = s.sizeMm;
  const p = s.plate;
  const plate = dims([p.area.x1 - p.area.x0, p.area.y1 - p.area.y0], 0);
  if (!s.fitsHeight) return t("fit.tooTall", { z: nf(z), max: nf(s.maxHeightMm) });
  if (p.offPlate) return t("fit.offPlate", { size: dims([x, y], 0), plate });
  if (p.onExcluded) return t("fit.excluded");
  if (p.onTower) return t("fit.tower", { gap: mm(p.prefs.towerGapMm) });
  if (p.inMargin) return t("fit.margin", { margin: mm(p.prefs.marginMm) });
  return null;
}

/** Notices that inform rather than warn: shown as a plain line under the warnings. */
const IMPORT_INFO = new Set(["units", "blendTextures"]);

/** Import notices grouped by kind, a few names each; units are information, not a warning. */
function renderImportWarnings(s: Summary) {
  const box = $("#import-warnings");
  const info = s.importWarnings.filter((w) => IMPORT_INFO.has(w.code));
  const groups = new Map<string, string[]>();
  for (const w of s.importWarnings) if (!IMPORT_INFO.has(w.code)) groups.set(w.code, [...(groups.get(w.code) ?? []), w.detail]);
  const nodes: HTMLElement[] = [];
  const total = [...groups.values()].reduce((n, d) => n + d.length, 0);
  if (total) {
    const head = document.createElement("p");
    head.className = "import-warnings__head";
    head.textContent = t("import.warnings", { count: total });
    nodes.push(head);
    for (const [code, details] of groups) {
      const group = document.createElement("div");
      group.className = "import-warnings__group";
      const title = document.createElement("strong");
      title.textContent = tKey(`import.${code}`, {}, code);
      const names = document.createElement("ul");
      const SHOWN = 3;
      for (const detail of details.slice(0, SHOWN)) {
        const li = document.createElement("li");
        // Paths read best by file name; the whole path stays one hover away.
        li.textContent = detail.split(/[\\/]/).pop() || detail;
        li.title = detail;
        names.append(li);
      }
      if (details.length > SHOWN) {
        const li = document.createElement("li");
        li.className = "import-warnings__more";
        li.textContent = t("import.more", { count: details.length - SHOWN });
        li.title = details.slice(SHOWN).join("\n");
        names.append(li);
      }
      const help = document.createElement("p");
      help.className = "help";
      help.textContent = tKey(`import.${code}Help`);
      group.append(title, names, help);
      nodes.push(group);
    }
  }
  box.hidden = !total;
  box.replaceChildren(...nodes);
  const unitNote = $("#import-units");
  unitNote.hidden = !info.length;
  unitNote.textContent = info.map((w) => tKey(`import.${w.code}`, { detail: w.detail }, w.detail)).join(" ");
}

function render(s: Summary) {
  summary = s;
  spectrum.reset();
  // The pieces on show were cut from the model as it was.
  closeKitView();
  viewer.setCutParts(s.parts);
  cutPanel.update(s);
  queueCutReview();
  printability.update(s);
  bind("fileName", s.fileName);
  bind("fileMeta", t("file.meta", { mb: nf(s.fileSize / 1048576, 1), count: s.materials.length, n: s.materials.length }));

  renderSize(s);
  renderPlate(s);
  renderPlace(s);

  // Settings.
  const st = s.settings;
  setIfIdle("#keep", String(Math.round(st.keepRatio * 100)));
  setIfIdle("#flatten", String(st.flattenMm));
  setIfIdle("#piece", String(st.minPieceMm));
  setIfIdle("#detail", String(st.borderDetail));
  setIfIdle("#island", String(st.minIslandMm2));
  setIfIdle("#reduce-to", String(Math.max(1, s.slots.length - 1)));
  $<HTMLInputElement>("#repair").checked = st.repair;
  renderPrinterPick(st.printer, st.nozzleMm);
  syncOutputs();

  // Colour patches the nozzle cannot draw.
  const fixTo = Math.ceil(s.minDetailMm2);
  bind("detailNote", t("colour.smallIslands", { count: s.smallIslands, n: nf(s.smallIslands), area: mm(s.minDetailMm2), nozzle: mm(st.nozzleMm) }));
  bind("detailFix", t("colour.fixIslands", { area: nf(fixTo) }));
  document.querySelectorAll<HTMLInputElement>("#count input").forEach((i) => (i.checked = Number(i.value) === s.slots.length));

  // Mesh.
  bind("triangles", s.triangles === s.sourceTriangles
    ? t("mesh.triangles", { n: nf(s.triangles), split: nf(s.splitTriangles) })
    : st.keepRatio < 0.999
      ? t("mesh.trianglesDeviation", { n: nf(s.triangles), of: nf(s.sourceTriangles), mm: nf(s.deviationMm, 2) })
      : t("mesh.trianglesOf", { n: nf(s.triangles), of: nf(s.sourceTriangles) }));
  $<HTMLInputElement>("#protect-colors").checked = st.protectColors;
  $<HTMLInputElement>("#protect-detail").checked = st.protectDetail;
  bind("contact", st.flattenMm > 0
    ? t("mesh.contactFlat", { mm: nf(st.flattenMm, 1), area: nf(s.contactMm2) })
    : t("mesh.contact", { area: nf(s.contactMm2) }));
  const r = s.repair;
  const fixes = [
    r.weldedVertices && t("mesh.welded", { count: r.weldedVertices, n: nf(r.weldedVertices) }),
    r.degenerateTriangles && t("mesh.degenerate", { count: r.degenerateTriangles, n: nf(r.degenerateTriangles) }),
    r.duplicateTriangles && t("mesh.duplicate", { count: r.duplicateTriangles, n: nf(r.duplicateTriangles) }),
    r.loosePieces && t("mesh.loosePieces", { count: r.loosePieces, n: nf(r.loosePieces), tris: nf(r.looseTriangles) }),
    r.hiddenPieces && t("mesh.hiddenPieces", { count: r.hiddenPieces, n: nf(r.hiddenPieces), tris: nf(r.hiddenTriangles) }),
  ].filter((x): x is string => Boolean(x));
  bind("repairOut", !st.repair && !r.loosePieces ? t("mesh.notRepaired") : fixes.length ? t("mesh.fixed", { list: fixes.join(", ") }) : t("mesh.clean"));
  bind("meshSum", t("mesh.sum", { n: nf(s.triangles) }));
  bind("baseSum", st.flattenMm > 0 ? `${nf(st.flattenMm, 1)} mm` : "");
  // The mesh tab says when something there changes the model.
  $("#mesh-dot").hidden = !(st.keepRatio < 1 || st.flattenMm > 0 || st.minPieceMm > 0 || st.subdivide > 0 || st.smooth > 0 || st.hollowMm > 0 || st.thickenMm > 0 || REPAIRS.some((op) => op !== "removeHidden" && st[op]));
  renderRepairs(s);
  syncSmoothForm(s);
  syncHollowForm(s);
  renderThicken(s);
  void refreshIssues();
  void refreshPlan();
  bind("colorSum", t("colour.sum", { count: s.slots.length, n: s.slots.length }));

  // Filament changes, with what the last change did.
  bind("swaps", nf(s.estimate.swaps));
  bind("swapsWord", t("swaps.word", { count: s.estimate.swaps }));
  const delta = previousSwaps === null ? 0 : s.estimate.swaps - previousSwaps;
  const deltaEl = document.querySelector<HTMLElement>('[data-bind="swapsDelta"]')!;
  deltaEl.textContent = delta === 0 ? "" : t("swaps.delta", { sign: delta < 0 ? "−" : "+", n: nf(Math.abs(delta)) });
  deltaEl.classList.toggle("is-better", delta < 0);
  bind("swapsDetail", t("swaps.detail", { multi: nf(s.estimate.multicolorLayers), layers: nf(s.estimate.layers), layer: mm(st.layerMm) }));

  renderWaste(s);
  renderSlots(s);
  renderImportWarnings(s);
  const mats = $<HTMLDListElement>("#materials");
  mats.replaceChildren(...s.materials.flatMap((m) => {
    const dt = document.createElement("dt");
    dt.textContent = m.name;
    const dd = document.createElement("dd");
    dd.textContent = `${tKey(`material.${m.kind}`, { detail: m.detail }, m.detail)}, ${t("material.faces", { count: m.faces, n: nf(m.faces) })}`;
    return [dt, dd];
  }));

  const undoBtn = $<HTMLButtonElement>("#undo");
  undoBtn.disabled = !s.canUndo;
  undoBtn.title = s.undoLabel ? t("undo.title", { what: t(`undo.${s.undoLabel}`) }) : t("undo.nothing");
  bind("exportLabel", t("export.label"));
  for (const id of ["#export", "#open-zip"]) $(id).setAttribute("aria-disabled", String(s.parts.length === 0));
  viewer.setPalette(s.slots.map((x) => x.hex));
  syncBrush();
  if (wasteDialog.open) fillFlushTable(s);
}

/** Only overwrite a field the user is not editing. */
function setIfIdle(sel: string, value: string) {
  const el = $<HTMLInputElement>(sel);
  if (document.activeElement !== el) el.value = value;
}

function syncOutputs() {
  bind("keepOut", `${$<HTMLInputElement>("#keep").value} %`);
  const d = Number($<HTMLInputElement>("#detail").value);
  bind("detailOut", d === 0 ? t("colour.detailOff") : t("colour.detailLevel", { n: d }));
  const i = Number($<HTMLInputElement>("#island").value);
  bind("islandOut", i === 0 ? t("colour.islandsOff") : `${i} mm²`);
  // The warning stays until islands are cleaned at the recommended size or more.
  $<HTMLDivElement>("#detail-note").classList.toggle("is-gone", !summary || summary.smallIslands === 0 || i >= Math.ceil(summary.minDetailMm2));
}

// ---- size ------------------------------------------------------------------------------

const axisInputs = [0, 1, 2].map((i) => $<HTMLInputElement>(`#size-${"xyz"[i]}`));
const lockBtn = $<HTMLButtonElement>("#lock");
const scaleInput = $<HTMLInputElement>("#scale-pct");
const SIZE_MIN = 1;
const SIZE_MAX = 1000;
let locked = true;

// Sizes are kept to hundredths of a millimetre, so equal factors can differ by that much.
const uniform = (k: number[]) => k.every((v) => Math.abs(v - k[0]) < 5e-4 * k[0]);

/** The tool's shortcuts under the view; the whole line also as a tooltip, for when it is cut. */
function setHint(text: string) {
  bind("hint", text);
  $(".stage__hint").title = text;
}

function syncLock() {
  lockBtn.setAttribute("aria-pressed", String(locked));
  viewer.proportional = locked;
  bind("lockLabel", locked ? t("size.locked") : t("size.unlocked"));
}

function renderSize(s: Summary) {
  const z = s.size;
  axisInputs.forEach((el, i) => setIfIdle(`#${el.id}`, inputValue(z.targetMm[i])));
  const even = uniform(z.axisScale);
  setIfIdle("#scale-pct", even ? inputValue(z.axisScale[0] * 100, 2) : "");
  scaleInput.placeholder = even ? "" : "—";
  bind("scaleHelp", even
    ? t("size.scaleHelp")
    : t("size.stretched", { x: nf(z.axisScale[0] * 100, 1), y: nf(z.axisScale[1] * 100, 1), z: nf(z.axisScale[2] * 100, 1) }));
  viewer.setSizeValues(z.targetMm, (n) => nf(n, 1));
  viewer.setPlate(s.plate, z.previewScale);
  bind("sizeOriginal", dims(z.originalMm, 2));
  bind("sizeResult", dims(s.sizeMm, 2));
  bind("dims", dims(s.sizeMm, 1));
  $<HTMLButtonElement>("#size-undo").disabled = !z.canUndo;
  const reset = z.targetMm.every((v, i) => Math.abs(v - z.originalMm[i]) < 1e-4);
  $<HTMLButtonElement>("#size-reset").disabled = reset;

  const problem = fitProblem(s);
  bind("bedFit", problem ?? (s.plate.plates.length > 1
    ? t("fit.okPlates", { count: s.plate.plates.length, n: s.plate.plates.length })
    : t("fit.ok", { plate: dims([s.bedMm[0], s.bedMm[1]], 0), max: nf(s.maxHeightMm) })));
  bind("fitBanner", problem ?? "");
  $<HTMLDivElement>("#fit-banner").hidden = problem === null;
  app.classList.toggle("is-oversize", problem !== null);
}

/** Sends a new size after checking every axis is in range. */
function requestSize(next: number[], field?: HTMLInputElement) {
  const ok = next.every((v) => Number.isFinite(v) && v >= SIZE_MIN && v <= SIZE_MAX);
  field?.setAttribute("aria-invalid", String(!ok));
  if (!ok) return toast(t("error.sizeRange", { min: nf(SIZE_MIN), max: nf(SIZE_MAX) }), "error");
  void apply(() => api.setSize(next.map((v) => Math.round(v * 100) / 100) as Vec3));
}

/** One axis typed in the panel or on the view; locked, the other two follow. */
function resizeAxis(axis: number, v: number, field?: HTMLInputElement) {
  if (!summary) return;
  const now = summary.size.targetMm;
  if (!(v > 0)) return requestSize([NaN, NaN, NaN], field);
  requestSize(locked ? now.map((x) => (x * v) / now[axis]) : now.map((x, i) => (i === axis ? v : x)), field);
}
axisInputs.forEach((el, axis) => el.addEventListener("change", () => resizeAxis(axis, Number(el.value), el)));

function toggleLock() {
  locked = !locked;
  syncLock();
  if (app.dataset.tool === "size") setHint(t("hint.size", { lock: locked ? t("size.locked") : t("size.unlocked") }));
}
lockBtn.addEventListener("click", toggleLock);

/** A uniform scale against the original: it brings back the original proportions. */
function scaleTo(pct: number) {
  if (!summary) return;
  if (!(pct > 0)) return requestSize([NaN, NaN, NaN], scaleInput);
  requestSize(summary.size.originalMm.map((v) => (v * pct) / 100), scaleInput);
}
scaleInput.addEventListener("change", () => scaleTo(Number(scaleInput.value)));
const nudge = (by: number) => {
  if (!summary) return;
  const k = summary.size.axisScale;
  scaleTo(Math.round((uniform(k) ? k[0] : k[2]) * 100 + by));
};
$("#scale-down").addEventListener("click", () => nudge(-1));
$("#scale-up").addEventListener("click", () => nudge(1));

const fit = () => {
  if (!summary) return;
  void apply(() => api.fitToPlate(), () => toast(t("size.fitted", { size: dims(summary!.size.targetMm, 1) })));
};
$("#fit").addEventListener("click", fit);
$("#fit-side").addEventListener("click", fit);
$("#size-reset").addEventListener("click", () => void apply(() => api.resetSize()));
$("#size-undo").addEventListener("click", () => void apply(() => api.undoSize()));

// ---- plate and tower --------------------------------------------------------------------

const plateSvg = $<SVGSVGElement & HTMLElement>("#plate-view");
let activePlate = 0;

const plateName = (index: number) => t("plates.name", { n: nf(index + 1) });
const plateCount = (s: Summary) => Math.max(1, s.plate.plates.length);
/** Objects on each plate, by the parts they are made of. */
function plateObjects(s: Summary): Map<number, number>[] {
  const out = Array.from({ length: plateCount(s) }, () => new Map<number, number>());
  s.parts.forEach((p) => out[p.plate]?.set(p.object, (out[p.plate].get(p.object) ?? 0) + 1));
  return out;
}
const plateObjectName = (s: Summary, object: number) => s.parts.find((p) => p.object === object)?.name ?? t("plates.unnamedObject", { n: nf(object + 1) });

/** The plate the side panel shows and the view frames brighter. */
function setActivePlate(plate: number) {
  activePlate = plate;
  viewer.setActivePlate(plate);
  if (summary) renderPlate(summary);
}
function renderPlateControls(s: Summary) {
  const count = plateCount(s);
  activePlate = Math.min(activePlate, count - 1);
  viewer.setActivePlate(activePlate);
  bind("activePlate", count > 1 ? t("plates.active", { n: nf(activePlate + 1), of: nf(count) }) : plateName(0));
}

// ---- right click on the view: clone, move between plates, make plates ---------------

const ctxMenu = $<HTMLElement>("#ctx-menu");
const ctxItems = [...ctxMenu.querySelectorAll<HTMLButtonElement>("[data-ctx]")];
/** What the open menu acts on: an object (null on an empty spot) and a plate. */
let ctxFor: { object: number | null; plate: number } | null = null;

function openContextMenu(at: { x: number; y: number }, object: number | null, plate: number | null) {
  const s = summary;
  if (!s || app.dataset.state !== "ready") return;
  const count = plateCount(s);
  const on = plate ?? activePlate;
  ctxFor = { object, plate: on };
  if (on !== activePlate) setActivePlate(on);
  viewer.highlightObject(object);
  const objects = plateObjects(s);
  const enable: Record<string, boolean> = {
    clone: object !== null,
    move: object !== null && count > 1,
    moveNew: object !== null,
    addPlate: true,
    arrange: s.parts.length > 0,
    clear: (objects[on]?.size ?? 0) > 0,
  };
  for (const item of ctxItems) {
    const kind = item.dataset.ctx!;
    item.disabled = !enable[kind];
    item.hidden = object === null && (kind === "clone" || kind === "move" || kind === "moveNew");
    item.title = kind === "move" && object !== null && count < 2 ? t("ctx.moveOnlyOne") : "";
  }
  ctxMenu.querySelector<HTMLElement>(".ctx__sep")!.hidden = object === null;
  $("#ctx-title").textContent = object !== null ? `${plateObjectName(s, object)} · ${plateName(on)}` : plateName(on);
  ctxMenu.showPopover();
  // Inside the window, beside the pointer.
  const r = ctxMenu.getBoundingClientRect();
  ctxMenu.style.left = `${Math.max(4, Math.min(at.x, innerWidth - r.width - 4))}px`;
  ctxMenu.style.top = `${Math.max(4, Math.min(at.y, innerHeight - r.height - 4))}px`;
  ctxItems.find((i) => !i.disabled && !i.hidden)?.focus({ preventScroll: true });
}
function closeContextMenu(keepFor = false) {
  if (ctxMenu.matches(":popover-open")) ctxMenu.hidePopover();
  viewer.highlightObject(null);
  if (!keepFor) ctxFor = null;
}
document.addEventListener("pointerdown", (e) => {
  if (ctxMenu.matches(":popover-open") && !ctxMenu.contains(e.target as Node)) closeContextMenu();
}, true);
ctxMenu.addEventListener("keydown", (e) => {
  const items = ctxItems.filter((i) => !i.disabled && !i.hidden);
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeContextMenu(); }
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus({ preventScroll: true });
  }
});
window.addEventListener("blur", () => closeContextMenu());

const ARRANGE_GAP_MM = 5;
for (const item of ctxItems) item.addEventListener("click", () => {
  const target = ctxFor;
  closeContextMenu();
  const s = summary;
  if (!target || !s) return;
  const { object, plate } = target;
  switch (item.dataset.ctx) {
    case "clone": if (object !== null) void cloneDialog(object); break;
    case "move": if (object !== null) void moveDialog(object, plate); break;
    case "moveNew":
      if (object !== null) {
        const fresh = plateCount(s);
        void apply(() => api.moveToPlate(object, fresh), () => setActivePlate(fresh));
      }
      break;
    case "addPlate": {
      const fresh = plateCount(s);
      void apply(() => api.addPlate(), () => {
        setActivePlate(fresh);
        toast(t("plates.added", { plate: plateName(fresh) }));
      });
      break;
    }
    case "arrange": void apply(() => api.arrangePlates(ARRANGE_GAP_MM), () => viewer.frameAll()); break;
    case "clear":
      void ask(t("plates.confirmClear", { plate: plateName(plate) }), { title: t("plates.clear"), kind: "warning" })
        .then((ok) => { if (ok) void apply(() => api.clearPlate(plate)); });
      break;
  }
});

/** Opens a dialog and resolves with the button it was closed with. */
function dialogResult(d: HTMLDialogElement): Promise<string> {
  return new Promise((resolve) => {
    d.addEventListener("close", () => resolve(d.returnValue), { once: true });
    d.returnValue = "";
    d.showModal();
  });
}

async function cloneDialog(object: number) {
  const s = summary;
  if (!s) return;
  const d = $<HTMLDialogElement>("#clone-dialog");
  const count = $<HTMLInputElement>("#clone-count");
  const gap = $<HTMLInputElement>("#clone-gap");
  bind("cloneWhat", t("clone.what", { name: plateObjectName(s, object), plate: plateName(s.parts.find((p) => p.object === object)?.plate ?? 0) }));
  count.value = "1";
  requestAnimationFrame(() => count.select());
  if ((await dialogResult(d)) !== "ok") return;
  const n = Math.round(count.valueAsNumber);
  const g = gap.valueAsNumber;
  if (!(n >= 1 && n <= 500)) return toast(t("error.cloneCount", { max: nf(500) }), "error");
  if (!(g >= 0 && g <= 50)) return toast(t("error.splitGap", { min: nf(0), max: nf(50) }), "error");
  let made: Cloned | null = null;
  await apply(async () => {
    made = await api.cloneCopies(object, n, t("plates.copy"), g);
    return made.summary;
  }, () => {
    const r = made as Cloned | null;
    if (!r) return;
    viewer.frameAll();
    const parts = [t("clone.onPlate", { count: r.onPlate, n: nf(r.onPlate), plate: plateName(r.plate) })];
    if (r.newPlate !== null && r.onNewPlate) parts.push(t("clone.onNew", { count: r.onNewPlate, n: nf(r.onNewPlate), plate: plateName(r.newPlate) }));
    if (r.dropped) {
      toast(t("clone.dropped", { made: parts.join(t("clone.and")), count: r.dropped, n: nf(r.dropped) }), "error");
    } else {
      toast(t("clone.done", { made: parts.join(t("clone.and")) }));
    }
  });
}

async function moveDialog(object: number, from: number) {
  const s = summary;
  if (!s) return;
  const d = $<HTMLDialogElement>("#move-dialog");
  const box = $<HTMLFieldSetElement>("#move-plates");
  const objects = plateObjects(s);
  const count = plateCount(s);
  bind("moveWhat", t("move.what", { name: plateObjectName(s, object), plate: plateName(from) }));
  box.querySelectorAll("label").forEach((l) => l.remove());
  const choices = [...Array.from({ length: count }, (_, i) => i).filter((i) => i !== from), count];
  choices.forEach((i, k) => {
    const label = document.createElement("label");
    label.className = "move-plate";
    const input = Object.assign(document.createElement("input"), { type: "radio", name: "move-plate", value: String(i), checked: k === 0 });
    const n = objects[i]?.size ?? 0;
    const text = i === count ? t("move.newPlate") : `${plateName(i)} · ${t("move.objects", { count: n, n: nf(n) })}`;
    label.append(input, Object.assign(document.createElement("span"), { textContent: text }));
    box.append(label);
  });
  if ((await dialogResult(d)) !== "ok") return;
  const to = Number(box.querySelector<HTMLInputElement>("input:checked")?.value ?? NaN);
  if (!Number.isInteger(to)) return;
  await apply(() => api.moveToPlate(object, to), () => setActivePlate(to));
}

function renderPlate(s: Summary) {
  renderPlateControls(s);
  const p = { ...s.plate, ...s.plate.plates[activePlate] };
  const a = p.area;
  const pad = Math.max(a.x1 - a.x0, a.y1 - a.y0) * 0.03;
  const [w, h] = [a.x1 - a.x0, a.y1 - a.y0];
  plateSvg.setAttribute("viewBox", `${a.x0 - pad} ${-a.y1 - pad} ${w + 2 * pad} ${h + 2 * pad}`);
  // Plate Y grows to the back; the SVG draws it upwards.
  const rect = (r: { x0: number; y0: number; x1: number; y1: number }, cls: string) =>
    `<rect class="${cls}" x="${r.x0}" y="${-r.y1}" width="${Math.max(0, r.x1 - r.x0)}" height="${Math.max(0, r.y1 - r.y0)}"/>`;
  const gap = p.prefs.towerGapMm;
  const tower = p.tower;
  plateSvg.innerHTML = [
    rect(a, "plate__area"),
    rect(p.usable, "plate__usable"),
    ...p.excluded.map((e) => rect(e, "plate__excl")),
    tower ? rect({ x0: tower.x0 - gap, y0: tower.y0 - gap, x1: tower.x1 + gap, y1: tower.y1 + gap }, "plate__keep") : "",
    tower ? rect(tower, "plate__tower") : "",
    rect(p.model, `plate__model${p.fits ? "" : " is-bad"}`),
  ].join("");

  const issues: string[] = [];
  if (p.offPlate) issues.push(t("plate.issueOff"));
  else if (p.inMargin) issues.push(t("plate.issueMargin", { margin: mm(p.prefs.marginMm) }));
  if (p.onExcluded) issues.push(t("plate.issueExcluded"));
  if (p.onTower) issues.push(t("plate.issueTower"));
  if (p.towerOffPlate) issues.push(t("plate.issueTowerOff"));
  if (p.prefs.tower && p.needsTower && p.fitFactor < 1 && p.fits === false) {
    issues.push(t("plate.issueFit", { pct: nf(p.fitFactor * 100) }));
  }
  $("#plate-issues").replaceChildren(...issues.map((text) => Object.assign(document.createElement("li"), { textContent: text })));
  bind("plateSum", p.fits ? t("plate.sumOk") : t("plate.sumBad", { count: issues.length, n: issues.length }));
  bind("plateDesc", [
    t("plate.desc", { plate: dims([w, h], 0), model: dims([p.model.x1 - p.model.x0, p.model.y1 - p.model.y0], 0) }),
    tower ? t("plate.descTower", { size: dims(p.towerMm, 0) }) : "",
    ...issues,
  ].join(" "));

  $<HTMLInputElement>("#tower-on").checked = p.prefs.tower;
  setIfIdle("#tower-depth", p.prefs.towerDepthMm === null ? "" : inputValue(p.prefs.towerDepthMm, 1));
  $<HTMLInputElement>("#tower-depth").placeholder = nf(p.towerMm[1] - 6, 0);
  setIfIdle("#tower-gap", inputValue(p.prefs.towerGapMm, 1));
  setIfIdle("#margin", inputValue(p.prefs.marginMm, 1));
  bind("towerDepthHelp", p.towerEstimated
    ? t("plate.depthEstimated", { depth: nf(p.towerMm[1] - 6) })
    : t("plate.depthSet"));
  bind("towerNote", !p.needsTower
    ? t("plate.noTower")
    : tower
      ? t("plate.towerNote", { x: nf(tower.x0), y: nf(tower.y0), size: dims(p.towerMm, 0) })
      : t("plate.towerOff"));
}

/** The plate form as settings; null with the offending field marked. */
function readPlate(): PlatePrefs | null {
  const depthEl = $<HTMLInputElement>("#tower-depth");
  const fields: [HTMLInputElement, number, number][] = [
    [$<HTMLInputElement>("#tower-gap"), 0, 50],
    [$<HTMLInputElement>("#margin"), 0, 50],
  ];
  const depth = depthEl.value.trim() === "" ? null : Number(depthEl.value);
  for (const [el, lo, hi] of [...fields, ...(depth === null ? [] : [[depthEl, 5, 250] as [HTMLInputElement, number, number]])]) {
    const v = Number(el.value);
    const ok = el.value.trim() !== "" && v >= lo && v <= hi;
    el.setAttribute("aria-invalid", String(!ok));
    if (!ok) {
      toast(t("error.rangeField", { field: document.querySelector(`label[for="${el.id}"]`)?.textContent ?? "", min: nf(lo), max: nf(hi) }), "error");
      return null;
    }
  }
  return { tower: $<HTMLInputElement>("#tower-on").checked, towerDepthMm: depth, towerGapMm: Number(fields[0][0].value), marginMm: Number(fields[1][0].value) };
}

async function savePlate(next: PlatePrefs | null) {
  if (!next) return;
  await apply(async () => {
    const s = await api.setPlate(next);
    if (prefs) prefs.plate = next;
    return s;
  });
}
["#tower-on", "#tower-depth", "#tower-gap", "#margin"].forEach((sel) => $(sel).addEventListener("change", () => void savePlate(readPlate())));
$("#plate-reset").addEventListener("click", () => {
  if (prefs) void savePlate(prefs.plateDefaults);
});

// ---- waste ----------------------------------------------------------------------------

function renderWaste(s: Summary) {
  const w = s.waste;
  const g = (mm3: number) => mass((mm3 * w.prefs.densityGCm3) / 1000);
  bind("wasteTotal", mass(w.totalG));
  bind("wasteTotalDetail", t("waste.totalDetail", { length: length(w.totalM), volume: volume(w.totalMm3) }));
  const rows: [string, string, string?][] = [
    [t("waste.flush"), g(w.flushMm3), t("waste.flushNote", { count: w.swaps, n: nf(w.swaps) })],
    [t("waste.start"), g(w.startMm3)],
    [t("waste.tower"), g(w.towerMm3), w.towerMm3 > 0 ? t("waste.towerNote", { h: w.towerHeightMm < 1000 ? `${nf(w.towerHeightMm, 1)} mm` : length(w.towerHeightMm / 1000) }) : t("waste.noTower")],
  ];
  if (w.reusedMm3 > 0) rows.push([t("waste.reused"), g(w.reusedMm3), t("waste.reusedNote")]);
  $("#waste-breakdown").replaceChildren(...rows.flatMap(([label, value, note]) => {
    const dt = Object.assign(document.createElement("dt"), { textContent: label });
    const dd = document.createElement("dd");
    dd.append(Object.assign(document.createElement("span"), { className: "num", textContent: value }));
    if (note) dd.append(Object.assign(document.createElement("small"), { textContent: note }));
    return [dt, dd];
  }));
  bind("wasteAssumes", [
    fitProblem(s) ? t("waste.oversize") : "",
    t("waste.assumes", {
      layer: mm(w.layerMm),
      nozzle: mm(w.nozzleMm),
      diameter: mm(w.prefs.filamentDiameterMm),
      density: mm(w.prefs.densityGCm3),
      k: mm(w.prefs.flushMultiplier),
    }),
    w.purgeChute ? t("waste.chute") : t("waste.intoTower"),
    t("waste.limits"),
  ].filter(Boolean).join(" "));
}

const wasteDialog = $<HTMLDialogElement>("#waste-dialog");
const wasteForm = $<HTMLFormElement>("#waste-form");
const wasteError = $<HTMLParagraphElement>("#waste-error");
const wf = {
  layer: $<HTMLInputElement>("#w-layer"),
  material: $<HTMLSelectElement>("#w-material"),
  density: $<HTMLInputElement>("#w-density"),
  diameter: $<HTMLInputElement>("#w-diameter"),
  multiplier: $<HTMLInputElement>("#w-multiplier"),
  start: $<HTMLInputElement>("#w-start"),
  prime: $<HTMLInputElement>("#w-prime"),
  reuse: $<HTMLInputElement>("#w-reuse"),
};
/** Typical densities, g/cm³. */
const MATERIALS: [string, number][] = [["PLA", 1.24], ["PETG", 1.27], ["ABS", 1.04], ["ASA", 1.07], ["TPU", 1.21], ["PLA-CF", 1.3]];

function fillMaterials() {
  wf.material.replaceChildren(
    ...MATERIALS.map(([name, d]) => new Option(`${name} (${mm(d)} g/cm³)`, String(d))),
    new Option(t("wasteForm.other"), ""),
  );
  syncMaterial();
}
function syncMaterial() {
  const d = Number(wf.density.value);
  wf.material.value = MATERIALS.find(([, v]) => Math.abs(v - d) < 1e-6)?.[1].toString() ?? "";
}
wf.material.addEventListener("change", () => {
  if (wf.material.value) wf.density.value = wf.material.value;
});
wf.density.addEventListener("input", syncMaterial);

function fillWasteForm(p: WastePrefs) {
  wf.layer.value = p.layerMm === null ? "" : inputValue(p.layerMm, 3);
  wf.density.value = inputValue(p.densityGCm3, 3);
  wf.diameter.value = inputValue(p.filamentDiameterMm, 2);
  wf.multiplier.value = inputValue(p.flushMultiplier, 2);
  wf.start.value = inputValue(p.startPurgeMm3, 0);
  wf.prime.value = inputValue(p.primeMm3, 0);
  wf.reuse.value = inputValue(p.flushReuse * 100, 0);
  for (const el of Object.values(wf)) el.removeAttribute("aria-invalid");
  wasteError.hidden = true;
  syncMaterial();
  const nozzle = summary?.waste.nozzleMm ?? printers?.nozzleMm ?? 0.4;
  wf.layer.max = String(Math.round(nozzle * 80) / 100);
  bind("wasteNozzle", `${mm(nozzle)} mm`);
  bind("layerHelp", t("wasteForm.layerHelp", { max: mm(Number(wf.layer.max)) }));
}

function readWasteForm(): WastePrefs {
  return {
    layerMm: wf.layer.value.trim() === "" ? null : Number(wf.layer.value),
    densityGCm3: Number(wf.density.value),
    filamentDiameterMm: Number(wf.diameter.value),
    flushMultiplier: Number(wf.multiplier.value),
    startPurgeMm3: Number(wf.start.value),
    primeMm3: Number(wf.prime.value),
    flushReuse: Number(wf.reuse.value) / 100,
  };
}

/** Which field each range error points at. */
const WASTE_FIELDS: Record<string, HTMLInputElement> = {
  "error.layerRange": wf.layer,
  "error.densityRange": wf.density,
  "error.filamentRange": wf.diameter,
  "error.multiplierRange": wf.multiplier,
  "error.startPurgeRange": wf.start,
  "error.primeRange": wf.prime,
  "error.reuseRange": wf.reuse,
};

async function saveWaste(next: WastePrefs, done: string) {
  for (const el of Object.values(wf)) el.removeAttribute("aria-invalid");
  wasteError.hidden = true;
  try {
    previousSwaps = summary?.estimate.swaps ?? null;
    const s = await api.setWaste(next);
    if (prefs) prefs.waste = next;
    if (s) {
      render(s);
      await reloadMesh();
    }
    toast(done);
  } catch (e) {
    wasteError.textContent = isAppError(e) && e.key === "error.reuseRange" ? t("error.reusePct") : errText(e);
    wasteError.hidden = false;
    const field = isAppError(e) ? WASTE_FIELDS[e.key] : undefined;
    field?.setAttribute("aria-invalid", "true");
    field?.focus();
  }
}

wasteForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void saveWaste(readWasteForm(), t("wasteForm.saved"));
});
$("#waste-defaults").addEventListener("click", () => {
  if (!prefs) return;
  fillWasteForm(prefs.wasteDefaults);
  void saveWaste(prefs.wasteDefaults, t("wasteForm.reset"));
});
$("#waste-close").addEventListener("click", () => wasteDialog.close());
$("#open-waste").addEventListener("click", async () => {
  if (app.dataset.state !== "ready" || !summary) return;
  prefs = await api.prefs();
  fillMaterials();
  fillWasteForm(prefs.waste);
  fillFlushTable(summary);
  wasteDialog.showModal();
});

/** The flush from each slot (rows) to each other slot (columns). */
function fillFlushTable(s: Summary) {
  const n = s.slots.length;
  const w = s.waste;
  bind("flushHelp", n < 2 ? t("wasteForm.flushOne") : t("wasteForm.flushHelp", { k: mm(w.prefs.flushMultiplier) }));
  $<HTMLButtonElement>("#flush-reset").hidden = !w.flushSet.some(Boolean);
  const table = document.createElement("table");
  if (n >= 2) {
    const swatch = (i: number) => `<span class="flush__slot" style="--t:${s.slots[i].hex}">${i + 1}</span>`;
    table.innerHTML = `<caption class="visually-hidden">${t("wasteForm.flushCaption")}</caption>
      <thead><tr><th scope="col"><span class="visually-hidden">${t("wasteForm.flushFromTo")}</span></th>${s.slots.map((_, j) => `<th scope="col" title="${t("slot.name", { n: j + 1 })}">${swatch(j)}</th>`).join("")}</tr></thead>
      <tbody>${s.slots.map((_, i) => `<tr><th scope="row" title="${t("slot.name", { n: i + 1 })}">${swatch(i)}</th>${s.slots.map((_, j) => (i === j
        ? `<td class="flush__self" aria-hidden="true">—</td>`
        : `<td><input class="input flush__cell${w.flushSet[i * n + j] ? " is-set" : ""}" type="number" inputmode="numeric" min="0" max="2000" step="10"
            style="--heat:${Math.min(1, Math.max(0, w.flushMm3Matrix[i * n + j] / 900)).toFixed(2)}"
            data-from="${i}" data-to="${j}" value="${Math.round(w.flushMm3Matrix[i * n + j])}"
            aria-label="${t("wasteForm.flushCell", { from: i + 1, to: j + 1 })}"></td>`)).join("")}</tr>`).join("")}</tbody>`;
  }
  $("#flush-table").replaceChildren(table);
  table.querySelectorAll<HTMLInputElement>("input").forEach((el) => el.addEventListener("change", () => {
    const v = el.value.trim() === "" ? null : Number(el.value);
    const ok = v === null || (v >= 0 && v <= 2000);
    el.setAttribute("aria-invalid", String(!ok));
    if (!ok) return toast(t("error.flushRange", { min: "0", max: nf(2000) }), "error");
    void apply(() => api.setFlush(Number(el.dataset.from), Number(el.dataset.to), v));
  }));
}
$("#flush-reset").addEventListener("click", () => void apply(() => api.setFlush(null, null, null)));

const CLOSE_DELTA_E = 15;

function renderSlots(s: Summary) {
  if (brushSlot >= s.slots.length) brushSlot = 0;
  const list = $<HTMLOListElement>("#slots");
  list.replaceChildren(...s.slots.map((slot, i) => {
    const li = document.createElement("li");
    li.className = "slot";
    li.style.setProperty("--t", slot.hex);
    const near = slot.nearest;
    const close = near !== null && near[1] < CLOSE_DELTA_E;
    const n = i + 1;
    li.innerHTML = `
      <label class="slot__edit" title="${t("slot.changeColour", { n })}"><span class="visually-hidden">${t("slot.colourOf", { n })}</span><input type="color" value="${slot.hex.toLowerCase()}"></label>
      <button class="slot__pick" type="button" aria-pressed="${i === brushSlot}" title="${t("slot.paintWith", { n })}">
        <span class="slot__no"><span>${t("slot.name", { n })}</span><span class="slot__brush">${i === brushSlot ? t("slot.brush") : t("slot.useBrush")}</span></span>
        <strong class="mono">${slot.hex}</strong>
        <span class="slot__count">${t("slot.triangles", { count: slot.triangles, n: nf(slot.triangles) })}</span>
        <span class="slot__near${close ? " is-close" : ""}">${near ? t("slot.near", { n: near[0] + 1, de: nf(near[1]) }) : t("slot.only")}</span>
        <span class="slot__filament"></span>
      </button>
      <div class="slot__actions">
        <button class="btn btn--quiet btn--sm slot__spool" type="button">${t("filaments.pick")}</button>${s.slots.length < 2 ? "" : `
        ${close ? `<button class="btn btn--quiet btn--sm slot__join" type="button">${t("slot.joinWith", { n: near![0] + 1 })}</button>` : ""}
        <label class="visually-hidden" for="merge-${i}">${t("slot.mergeLabel", { n })}</label>
        <select class="slot__merge" id="merge-${i}">
          <option value="">${t("slot.mergeInto")}</option>
          ${s.slots.map((_, j) => (j === i ? "" : `<option value="${j}">${t("slot.name", { n: j + 1 })}</option>`)).join("")}
        </select>`}
      </div>`;

    const input = li.querySelector<HTMLInputElement>('input[type="color"]')!;
    input.addEventListener("input", () => li.style.setProperty("--t", input.value));
    input.addEventListener("change", () => {
      // The colours found in the model decide what each slot paints; filaments only change how it prints.
      const colors = s.slots.map((x, j) => (j === i ? input.value : x.detectedHex));
      void apply(() => api.setPalette(colors));
    });
    // From the inventory, a slot's colour is a spool's: picked, not typed.
    input.disabled = inventoryActive();
    if (input.disabled) input.parentElement!.title = t("filaments.inventoryLocked");
    const spool = li.querySelector<HTMLElement>(".slot__filament")!;
    if (slot.filament) {
      const f = slot.filament;
      const words = { brand: f.brand, kind: f.kind, name: filamentName(f) };
      const far = (slot.filamentDeltaE ?? 0) > CLOSE_DELTA_E;
      spool.classList.toggle("is-far", far);
      spool.textContent = far ? t("filaments.far", { ...words, de: nf(slot.filamentDeltaE ?? 0) }) : t("filaments.onSlot", words);
    } else {
      spool.textContent = t("filaments.noneOnSlot");
    }
    li.querySelector(".slot__spool")!.addEventListener("click", () => void openSlotFilament(i));
    li.querySelector(".slot__pick")!.addEventListener("click", () => {
      brushSlot = i;
      list.querySelectorAll(".slot__pick").forEach((b, j) => {
        b.setAttribute("aria-pressed", String(j === i));
        b.querySelector(".slot__brush")!.textContent = j === i ? t("slot.brush") : t("slot.useBrush");
      });
      if (app.dataset.tool === "bucket") {
        syncBrush();
        if (bucketFound) viewer.setHighlight(bucketFound.tris, s.slots[i].hex);
        syncBucket();
      } else {
        setTool("brush");
        syncBrush();
      }
    });
    const merge = (into: number) =>
      void apply(() => api.mergeSlots(i, into), () =>
        toast(t("slot.merged", { from: i + 1, into: into + 1 }), "ok", { label: t("undo.label"), run: () => void undo() }));
    li.querySelector(".slot__join")?.addEventListener("click", () => merge(near![0]));
    li.querySelector<HTMLSelectElement>(".slot__merge")?.addEventListener("change", (e) => {
      const v = (e.target as HTMLSelectElement).value;
      if (v !== "") merge(Number(v));
    });
    return li;
  }));
}

// ---- filaments ---------------------------------------------------------------------------

let filaments: Filaments | null = null;
/** Suggested colours come only from the owned spools: asked for, and there are some. */
const inventoryActive = () => Boolean(filaments?.inventoryOnly && filaments.owned.length);
const filamentName = (f: Filament) => (currentLang() === "es" ? f.nameEs : f.nameEn) || f.nameEn || f.nameEs;

const filamentsDialog = $<HTMLDialogElement>("#filaments-dialog");
const filamentSearch = $<HTMLInputElement>("#filament-search");
const inventoryOnly = $<HTMLInputElement>("#inventory-only");

/** Lower case, no accents: "maté" finds "Matte". */
const folded = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Every filament by line, the user's own first, filtered by the search; each with "I have it". */
function renderFilaments() {
  if (!filaments) return;
  const f = filaments;
  inventoryOnly.checked = f.inventoryOnly;
  bind("ownedCount", t("filaments.owned", { count: f.owned.length }));
  const q = folded(filamentSearch.value.trim());
  const shown = f.filaments.filter((x) => !q || folded(`${x.brand} ${x.kind} ${x.nameEs} ${x.nameEn} ${x.hex}`).includes(q));
  const groups = new Map<string, Filament[]>();
  for (const x of shown) {
    const key = x.custom ? t("filaments.mine") : x.kind;
    groups.set(key, [...(groups.get(key) ?? []), x]);
  }
  const owned = new Set(f.owned);
  const sections = [...groups].sort(([a], [b]) => (a === t("filaments.mine") ? -1 : b === t("filaments.mine") ? 1 : 0)).map(([kind, list]) => {
    const section = Object.assign(document.createElement("section"), { className: "filaments__group" });
    const ul = Object.assign(document.createElement("ul"), { className: "filaments__list" });
    ul.append(...list.map((x) => {
      const li = Object.assign(document.createElement("li"), { className: "filaments__item" });
      const label = document.createElement("label");
      const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: owned.has(x.id) });
      box.setAttribute("aria-label", t("filaments.have", { name: `${x.brand} ${x.kind} ${filamentName(x)}` }));
      box.addEventListener("change", () => void updateFilaments(() => api.setFilamentOwned(x.id, box.checked)));
      const dot = Object.assign(document.createElement("i"), { className: "swatch-dot" });
      dot.style.setProperty("--t", x.hex);
      const name = Object.assign(document.createElement("span"), { className: "name", textContent: x.custom ? `${x.brand} ${x.kind} ${filamentName(x)}`.trim() : filamentName(x), title: x.hex });
      label.append(box, dot, name);
      li.append(label);
      if (x.custom) {
        const del = Object.assign(document.createElement("button"), { className: "link", type: "button", textContent: t("filaments.delete") });
        del.addEventListener("click", () => void updateFilaments(() => api.deleteFilament(x.id)));
        li.append(del);
      }
      return li;
    }));
    section.append(Object.assign(document.createElement("h3"), { textContent: kind }), ul);
    return section;
  });
  const list = $("#filament-list");
  if (!sections.length) list.replaceChildren(Object.assign(document.createElement("p"), { className: "help", textContent: t("filaments.none", { q: filamentSearch.value.trim() }) }));
  else list.replaceChildren(...sections);
  $("#ff-kinds").replaceChildren(...[...new Set(f.filaments.map((x) => x.kind))].map((k) => new Option(k)));
}

/** Runs a change to the user's filaments, then shows them again. */
async function updateFilaments(call: () => Promise<Filaments>) {
  try {
    filaments = await call();
    renderFilaments();
    if (summary) render(summary);
  } catch (e) {
    toast(errText(e), "error");
  }
}

async function openFilaments() {
  if (document.querySelector("dialog[open]")) return;
  filaments = await api.filaments();
  filamentSearch.value = "";
  $("#filament-error").hidden = true;
  renderFilaments();
  filamentsDialog.showModal();
  filamentSearch.focus();
}
filamentSearch.addEventListener("input", renderFilaments);
inventoryOnly.addEventListener("change", () => void updateFilaments(() => api.setInventoryOnly(inventoryOnly.checked)));
$("#filaments-close").addEventListener("click", () => filamentsDialog.close());
$("#filament-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = (id: string) => $<HTMLInputElement>(id).value.trim();
  const draft: Filament = { id: "", brand: v("#ff-brand"), kind: v("#ff-kind"), nameEs: v("#ff-name"), nameEn: "", hex: v("#ff-hex"), custom: true };
  void (async () => {
    try {
      filaments = await api.saveFilament(draft);
      $("#filament-error").hidden = true;
      ["#ff-name"].forEach((id) => ($<HTMLInputElement>(id).value = ""));
      renderFilaments();
    } catch (err) {
      const box = $("#filament-error");
      box.textContent = errText(err);
      box.hidden = false;
    }
  })();
});

// Picking the filament for one slot: the owned ones when colours come from the inventory.
const slotDialog = $<HTMLDialogElement>("#slot-filament-dialog");
let slotEditing = 0;
const slotPickerTexts = (): PickerTexts => ({
  label: t("filaments.picker"),
  placeholder: t("filaments.search"),
  searchLabel: t("filaments.search"),
  none: t("filaments.pickerNone"),
  empty: (q) => t("filaments.none", { q }),
});
const slotPicker = new Picker($("#slot-filament-picker"), {
  ...slotPickerTexts(),
  onPick: (id) => {
    slotDialog.close();
    void apply(() => api.setSlotFilament(slotEditing, id));
  },
});

async function openSlotFilament(slot: number) {
  if (!summary) return;
  filaments = await api.filaments();
  slotEditing = slot;
  const owned = new Set(filaments.owned);
  const pool = inventoryActive() ? filaments.filaments.filter((f) => owned.has(f.id)) : filaments.filaments;
  // What the user has first, then the rest by line.
  const sorted = [...pool.filter((f) => owned.has(f.id)), ...pool.filter((f) => !owned.has(f.id))];
  slotPicker.setItems(sorted.map((f) => ({
    value: f.id,
    label: filamentName(f),
    group: f.custom ? t("filaments.mine") : f.kind,
    detail: `${f.brand} · ${f.hex}`,
    keywords: `${f.brand} ${f.kind} ${f.nameEs} ${f.nameEn} ${f.hex}`,
    full: `${f.brand} ${f.kind} ${filamentName(f)}`,
    swatch: f.hex,
  })));
  slotPicker.setValue(summary.slots[slot]?.filament?.id ?? "");
  bind("slotFilamentTitle", t("filaments.slotTitle", { n: slot + 1 }));
  bind("slotFilamentHelp", inventoryActive() ? `${t("filaments.slotHelp")} ${t("filaments.slotHelpOwned")}` : t("filaments.slotHelp"));
  $<HTMLButtonElement>("#slot-filament-clear").disabled = !summary.slots[slot]?.filament;
  slotDialog.showModal();
  slotPicker.button.focus();
}
$("#slot-filament-clear").addEventListener("click", () => {
  slotDialog.close();
  void apply(() => api.setSlotFilament(slotEditing, null));
});
$("#slot-filament-close").addEventListener("click", () => slotDialog.close());

// ---- opening files ---------------------------------------------------------------------

let unlistenProgress: (() => void) | null = null;

/** Whether the open document may be replaced: unsaved changes are confirmed first. */
async function mayDiscard(): Promise<boolean> {
  if (!dirty || !summary || state !== "ready") return true;
  return ask(t("project.unsaved", { name: projectName() }), {
    title: t("project.unsavedTitle"),
    kind: "warning",
    okLabel: t("project.discard"),
    cancelLabel: t("common.cancel"),
  });
}

/** `extras`: files dropped with the model, offered for what it references. */
async function openFile(path: string, extras: string[] = []) {
  if (!(await mayDiscard())) return;
  if (PROJECT_EXT.test(path)) return openProject(path);
  const lower = path.toLowerCase();
  const name = path.split(/[\\/]/).pop() ?? path;
  if (/\.blend\d+$/.test(lower)) return setState("error", { key: "error.backupFile", params: { name } });
  if (!MODEL_EXT.test(lower)) return setState("error", { key: "error.notBlend", params: { name } });
  const added = await gatherCompanions(path, extras);
  if (added === null) return;
  step = { key: "blender", name: "" };
  setState("converting");
  hideToast();
  unlistenProgress?.();
  unlistenProgress = await listen<Progress>("progress", (e) => {
    step = e.payload;
    bind("step", tKey(`progress.${step.key}`, { name: step.name }, step.name));
  });
  try {
    previousSwaps = null;
    measured = [];
    const opened = await api.openBlend(path, added);
    render(opened);
    projectPath = null;
    dirty = false;
    setSection(null);
    await reloadMesh(true);
    setState("ready");
    // Restoring the file's own size is one click away in the size panel.
    if (opened.fittedOnImport) toast(t("size.fittedOnImport", { size: dims(opened.size.targetMm, 1) }), "ok");
    // Start both panels at the top once layout has settled.
    requestAnimationFrame(() => setTimeout(() => document.querySelectorAll<HTMLElement>(".side, .ams").forEach((el) => el.scrollTo({ top: 0 })), 60));
  } catch (e) {
    $<HTMLButtonElement>("#find-blender").hidden = !(isAppError(e) && e.key.startsWith("error.blender"));
    setState("error", e);
  } finally {
    unlistenProgress?.();
    unlistenProgress = null;
  }
}

$("#choose").addEventListener("click", async () => {
  const path = await open({
    multiple: false,
    directory: false,
    filters: [{ name: t("import.formats"), extensions: [...MODEL_EXTENSIONS, "bpproj"] }, { name: t("project.filter"), extensions: ["bpproj"] }],
  });
  if (typeof path === "string") await openFile(path);
});

// ---- projects ------------------------------------------------------------------------------

/** The project's name as the user knows it: its file, or the model's before it is saved. */
const projectName = () => (projectPath ?? summary?.fileName ?? "").split(/[\\/]/).pop() ?? "";

/** Opens a saved project; Blender is not needed. A failure keeps what is open. */
async function openProject(path: string) {
  const was = state;
  step = { key: "project", name: "" };
  setState("converting");
  hideToast();
  try {
    previousSwaps = null;
    measured = [];
    render(await api.openProject(path));
    projectPath = path;
    dirty = false;
    remember(path);
    setSection(null);
    await reloadMesh(true);
    setState("ready");
  } catch (e) {
    if (summary && was === "ready") {
      setState("ready");
      toast(errText(e), "error");
    } else {
      setState("error", e);
    }
  }
}

/** Saves the project where it was, or asks where with `as` or the first time. */
async function saveProject(as = false) {
  if (!summary || state !== "ready") return;
  let path = as ? null : projectPath;
  if (!path) {
    path = await save({
      defaultPath: projectPath ?? summary.fileName.replace(MODEL_EXT, ".bpproj"),
      filters: [{ name: t("project.filter"), extensions: ["bpproj"] }],
    });
    if (!path) return;
  }
  const target = path;
  const ok = await work(async () => {
    await api.saveProject(target);
    return true;
  });
  if (!ok) return;
  projectPath = target;
  dirty = false;
  remember(target);
  toast(t("project.saved", { path: target }));
}

// Recent projects, newest first, in the File menu.
const RECENT_KEY = "blendparser.recent";
const RECENT_MAX = 6;
function recents(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}
function remember(path: string) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([path, ...recents().filter((p) => p !== path)].slice(0, RECENT_MAX)));
  } catch {
    // Not remembered.
  }
  renderRecents();
}
function renderRecents() {
  const sep = $("#recent-sep");
  sep.parentElement!.querySelectorAll("[data-recent]").forEach((li) => li.remove());
  const list = recents();
  sep.hidden = list.length === 0;
  sep.after(...list.map((path, i) => {
    const li = Object.assign(document.createElement("li"), { role: "none" });
    li.dataset.recent = "";
    const item = Object.assign(document.createElement("button"), { className: "menu__item", type: "button", title: path });
    item.setAttribute("role", "menuitem");
    item.dataset.cmd = `recent:${i}`;
    item.textContent = t("menu.recent", { name: path.split(/[\\/]/).pop() ?? path });
    li.append(item);
    return li;
  }));
}

// Closing the window with unsaved changes asks first.
void getCurrentWindow().onCloseRequested(async (e) => {
  if (!(await mayDiscard())) e.preventDefault();
});

$("#find-blender").addEventListener("click", async () => {
  const path = await open({ multiple: false, directory: false, title: t("tray.findBlenderTitle") });
  if (typeof path !== "string") return;
  try {
    await api.setBlenderPath(path);
    $<HTMLButtonElement>("#find-blender").hidden = true;
    setState("empty");
    toast(t("tray.blenderSet", { path }));
  } catch (e) {
    setState("error", e);
  }
});

void getCurrentWebview().onDragDropEvent((e) => {
  const p = e.payload;
  const over = p.type === "enter" || p.type === "over";
  // The model files dialog takes what is dropped while it is open.
  const into = companionsDrop.active;
  if (into) {
    $("#files-dialog").classList.toggle("is-dropping", over);
    if (p.type === "drop" && p.paths.length) into(p.paths);
    return;
  }
  if (over) app.classList.add("is-dragging");
  else app.classList.remove("is-dragging");
  if (p.type === "drop" && p.paths.length && app.dataset.state !== "converting") {
    // A model dropped with its .mtl, .bin or textures: the rest go along with it.
    const model = p.paths.find((f) => MODEL_EXT.test(f) || PROJECT_EXT.test(f) || /\.blend\d+$/i.test(f)) ?? p.paths[0];
    void openFile(model, p.paths.filter((f) => f !== model));
  }
});

// ---- export ------------------------------------------------------------------------------

async function confirmOversize(): Promise<boolean> {
  const why = summary && fitProblem(summary);
  if (!why) return true;
  return ask(t("export.confirmOversize", { why }), {
    title: t("export.oversizeTitle"),
    kind: "warning",
    okLabel: t("export.anyway"),
    cancelLabel: t("common.cancel"),
  });
}

/** The name a printed object has in the 3MF: the model's, or the model's with its piece number. */
function objectName(id: number): string {
  const model = summary?.fileName.replace(MODEL_EXT, "") ?? "";
  return id === 0 ? model : t("export.pieceName", { model, n: id + 1 });
}

// Where the 3MF's thumbnail is drawn from, remembered between sessions.
const thumbSelect = $<HTMLSelectElement>("#thumb-angle");
const THUMB_KEY = "blendparser.thumbAngle";
try {
  const saved = localStorage.getItem(THUMB_KEY);
  if (saved === "iso" || saved === "front" || saved === "current") thumbSelect.value = saved;
} catch {
  // Storage blocked: three-quarter view.
}
thumbSelect.addEventListener("change", () => {
  try {
    localStorage.setItem(THUMB_KEY, thumbSelect.value);
  } catch {
    // Not remembered; it still applies now.
  }
});
const thumbAngle = () => thumbSelect.value as ThumbAngle;

/** Saves the 3MF with `objects` (all when null). */
const spectrum = spectrumPanel(openFilaments, (e) => toast(errText(e), "error"), async (plan, valid) => {
  if (!summary?.parts.length || app.dataset.state !== "ready" || !(await confirmOversize())) return;
  const path = await save({ defaultPath: summary.fileName.replace(MODEL_EXT, "") + "-spectrum.3mf",
    filters: [{ name: "3MF", extensions: ["3mf"] }] });
  if (!path || !valid()) return;
  await api.exportSpectrum(path, currentLang(), 12, plan);
  toast(t("export.saved", { path }));
});

async function export3mf(objects: number[] | null) {
  const btn = $<HTMLButtonElement>("#export");
  if (app.dataset.state !== "ready" || !summary?.parts.length || btn.getAttribute("aria-busy") === "true") return;
  if (!(await confirmOversize())) return;
  const path = await save({ defaultPath: summary.fileName.replace(MODEL_EXT, ".3mf"), filters: [{ name: "3MF", extensions: ["3mf"] }] });
  if (!path) return;
  btn.setAttribute("aria-busy", "true");
  btn.setAttribute("aria-disabled", "true");
  bind("exportLabel", t("export.busy"));
  try {
    // Without pictures the file still goes out; Bambu Studio draws its own.
    const pngs = await viewer.snapshot([512, 128], thumbAngle()).catch(() => null);
    await api.export3mf(path, currentLang(), objects, pngs && [pngs[0], pngs[1]]);
    const n = objects?.length ?? summary.plate.objectIds.length;
    toast(n > 1 ? t("export.piecesSaved", { count: n, path }) : t("export.saved", { path }));
  } catch (e) {
    toast(errText(e), "error");
  } finally {
    btn.removeAttribute("aria-busy");
    btn.setAttribute("aria-disabled", "false");
    bind("exportLabel", t("export.label"));
  }
}

// With pieces cut off the model, the user picks which go in; all are ticked.
const piecesDialog = $<HTMLDialogElement>("#pieces-dialog");
const piecesList = $<HTMLFieldSetElement>("#pieces-list");
function fillPieces(ids: number[]) {
  piecesList.replaceChildren(...ids.map((id) => {
    const label = Object.assign(document.createElement("label"), { className: "check" });
    const input = Object.assign(document.createElement("input"), { type: "checkbox", checked: true, value: String(id) });
    label.append(input, " ", Object.assign(document.createElement("span"), { textContent: objectName(id) }));
    return label;
  }));
  $("#pieces-error").hidden = true;
}
$("#export").addEventListener("click", () => {
  if (app.dataset.state !== "ready" || !summary) return;
  if (spectrum.active()) return void spectrum.exportPlan();
  const ids = summary.plate.objectIds;
  if (ids.length < 2) return void export3mf(null);
  fillPieces(ids);
  piecesDialog.showModal();
});
$("#export-pieces").addEventListener("click", () => {
  const picked = [...piecesList.querySelectorAll<HTMLInputElement>("input:checked")].map((i) => Number(i.value));
  if (!picked.length) {
    $("#pieces-error").hidden = false;
    return;
  }
  piecesDialog.close();
  void export3mf(picked.length === summary?.plate.objectIds.length ? null : picked);
});

const zipDialog = $<HTMLDialogElement>("#zip-dialog");

/** The core's colour only matters when colours stop short of the centre. */
const kitMethod = (): KitMethod => ($<HTMLSelectElement>("#kit-method").value === "voxel" ? "voxel" : "assemble");
const syncCore = () => {
  // Inlays always sit in a body of one colour; voxels only have a core when colours stop short of the middle.
  const assemble = kitMethod() === "assemble";
  $<HTMLElement>("#core-field").hidden = !(assemble || Number($<HTMLInputElement>("#depth").value) > 0);
  $<HTMLElement>("#voxel-field").hidden = assemble;
  $<HTMLElement>("#kit-gap-field").hidden = !assemble;
  $<HTMLElement>("#kit-exact-field").hidden = !assemble;
  $("#depth-help").textContent = t(assemble ? "zip.depthHelpAssemble" : "zip.depthHelp");
};
$("#depth").addEventListener("input", syncCore);
$("#kit-method").addEventListener("change", syncCore);
const syncPins = () => {
  $<HTMLElement>("#pin-sizes").hidden = !$<HTMLInputElement>("#zip-pins").checked;
};
$("#zip-pins").addEventListener("change", syncPins);
/** The pins asked for, `null` for none, or `undefined` when a size is out of range (that field marked). */
const pinOptions = (): KitPins | null | undefined => {
  if (!$<HTMLInputElement>("#zip-pins").checked) return null;
  const fields = [
    ["#pin-diameter", 2, 20],
    ["#pin-depth", 1, 20],
    ["#pin-clearance", 0, 1],
  ] as const;
  const values: number[] = [];
  for (const [id, min, max] of fields) {
    const input = $<HTMLInputElement>(id);
    const v = Number(input.value);
    const ok = input.value !== "" && v >= min && v <= max;
    input.setAttribute("aria-invalid", String(!ok));
    if (!ok) {
      input.focus();
      return undefined;
    }
    values.push(v);
  }
  return { diameterMm: values[0], depthMm: values[1], clearanceMm: values[2] };
};

/** The last kit this session wrote: what a new one is estimated from. */
let lastKit: { pieces: number; bytes: number; quality: KitContents["quality"] } | null = null;
/** Picture weight against medium quality, and per piece at medium (pictures of its card and step). */
const QUALITY_WEIGHT = { low: 0.6, medium: 1, high: 1.5 } as const;
const PICTURES_PER_PIECE = 20_000;
const size = (bytes: number) => (bytes >= 1e6 ? `${num(bytes / 1e6, 1)} MB` : `${num(Math.max(1, bytes / 1e3))} KB`);

const zipContents = (): KitContents => ({
  threeMf: $<HTMLInputElement>("#zip-3mf").checked,
  stl: $<HTMLSelectElement>("#zip-stl").value as KitContents["stl"],
  guide: $<HTMLInputElement>("#zip-guide").checked,
  text: $<HTMLInputElement>("#zip-text").checked,
  quality: $<HTMLSelectElement>("#zip-quality").value as KitContents["quality"],
});
/** Pictures only matter with the guide; the estimate follows the last kit when there is one. */
const syncZipContents = () => {
  const c = zipContents();
  $<HTMLElement>("#zip-quality-field").hidden = !c.guide;
  const nothing = !(c.threeMf || c.guide || c.text || c.stl !== "none");
  $<HTMLElement>("#zip-error").hidden = !nothing;
  const w = QUALITY_WEIGHT[c.quality];
  $("#zip-estimate").textContent = lastKit
    ? t("zip.estimateLast", { size: size((lastKit.bytes * w) / QUALITY_WEIGHT[lastKit.quality]), n: lastKit.pieces, count: lastKit.pieces })
    : t("zip.estimate", { size: size(PICTURES_PER_PIECE * w) });
};
for (const id of ["#zip-3mf", "#zip-guide", "#zip-text", "#zip-stl", "#zip-quality"]) $(id).addEventListener("change", syncZipContents);

$("#open-zip").addEventListener("click", () => {
  if (app.dataset.state !== "ready" || !summary?.parts.length) return;
  const core = $<HTMLSelectElement>("#core");
  const keep = core.value;
  core.replaceChildren(
    new Option(t("zip.coreMost"), ""),
    ...summary.slots.map((s, i) => new Option(`${t("slot.name", { n: i + 1 })} · ${s.hex}`, String(i))),
  );
  // The document remembers how its kit was last cut, project files included.
  const last = summary.kit;
  if (last) {
    $<HTMLSelectElement>("#kit-method").value = last.method ?? "assemble";
    $<HTMLInputElement>("#kit-gap").value = String(last.clearanceMm ?? 0.15);
    $<HTMLInputElement>("#kit-exact").checked = last.exactPaint ?? false;
    $<HTMLSelectElement>("#voxel").value = String(last.voxelMm);
    $<HTMLInputElement>("#depth").value = String(last.depthMm);
    $<HTMLInputElement>("#min-piece").value = String(last.minPieceMm3);
    $<HTMLInputElement>("#zip-mix").checked = last.mix ?? false;
    $<HTMLInputElement>("#zip-pins").checked = !!last.pins;
    if (last.pins) {
      $<HTMLInputElement>("#pin-diameter").value = String(last.pins.diameterMm);
      $<HTMLInputElement>("#pin-depth").value = String(last.pins.depthMm);
      $<HTMLInputElement>("#pin-clearance").value = String(last.pins.clearanceMm);
    }
    if (last.contents) {
      $<HTMLInputElement>("#zip-3mf").checked = last.contents.threeMf;
      $<HTMLSelectElement>("#zip-stl").value = last.contents.stl;
      $<HTMLInputElement>("#zip-guide").checked = last.contents.guide;
      $<HTMLInputElement>("#zip-text").checked = last.contents.text;
      $<HTMLSelectElement>("#zip-quality").value = last.contents.quality;
    }
  }
  const wanted = last ? (last.coreSlot === null ? "" : String(last.coreSlot)) : keep;
  core.value = [...core.options].some((o) => o.value === wanted) ? wanted : "";
  syncCore();
  syncPins();
  syncZipContents();
  zipDialog.showModal();
});

const kitProgress = $<HTMLDialogElement>("#kit-progress");
const meter = $<HTMLElement>("#kit-meter");
/** Shows how far the kit has got: a stage, and a bar when it can count. */
const showKitProgress = (p: KitProgress) => {
  const counted = p.total > 0;
  const pct = counted ? Math.round((100 * p.done) / p.total) : 0;
  $("#kit-stage").textContent = counted
    ? t(`zip.stage.${p.stage}Of` as Key, { done: p.done, total: p.total })
    : t(`zip.stage.${p.stage}` as Key, { count: p.done, n: p.done });
  meter.toggleAttribute("data-indeterminate", !counted);
  if (counted) meter.setAttribute("aria-valuenow", String(pct));
  else meter.removeAttribute("aria-valuenow");
  meter.querySelector("span")!.style.width = counted ? `${pct}%` : "";
};
$("#kit-cancel").addEventListener("click", () => {
  $<HTMLButtonElement>("#kit-cancel").disabled = true;
  $("#kit-stage").textContent = t("zip.cancelling");
  void api.cancelColorZip();
});
// Escape cancels the export, it does not just hide the dialog.
kitProgress.addEventListener("cancel", (e) => {
  e.preventDefault();
  $<HTMLButtonElement>("#kit-cancel").click();
});

/** The kit settings as the dialog has them; null, with the wrong field focused, when they cannot be used. */
function kitOptions(): KitOptions | null {
  const depth = $<HTMLInputElement>("#depth");
  const minPiece = $<HTMLInputElement>("#min-piece");
  const depthMm = Number(depth.value);
  const minPieceMm3 = Number(minPiece.value);
  const gap = $<HTMLInputElement>("#kit-gap");
  const clearanceMm = Number(gap.value);
  const method = kitMethod();
  const depthOk = depth.value !== "" && depthMm >= 0 && depthMm <= 50;
  const minOk = minPiece.value !== "" && minPieceMm3 >= 0 && minPieceMm3 <= 10000;
  const gapOk = method !== "assemble" || (gap.value !== "" && clearanceMm >= 0 && clearanceMm <= 1);
  depth.setAttribute("aria-invalid", String(!depthOk));
  minPiece.setAttribute("aria-invalid", String(!minOk));
  gap.setAttribute("aria-invalid", String(!gapOk));
  if (!depthOk || !minOk || !gapOk) {
    (!depthOk ? depth : !minOk ? minPiece : gap).focus();
    return null;
  }
  const pins = pinOptions();
  if (pins === undefined) return null;
  const contents = zipContents();
  if (!(contents.threeMf || contents.guide || contents.text || contents.stl !== "none")) {
    syncZipContents();
    $<HTMLInputElement>("#zip-3mf").focus();
    return null;
  }
  const core = $<HTMLSelectElement>("#core").value;
  return {
    voxelMm: Number($<HTMLSelectElement>("#voxel").value),
    depthMm,
    coreSlot: (method === "assemble" || depthMm > 0) && core !== "" ? Number(core) : null,
    minPieceMm3,
    mix: $<HTMLInputElement>("#zip-mix").checked,
    contents,
    pins,
    method,
    clearanceMm: method === "assemble" ? clearanceMm : 0.15,
    exactPaint: method === "assemble" && $<HTMLInputElement>("#kit-exact").checked,
  };
}

/** Runs a kit job behind the progress dialog, which can cancel it. */
async function withKitProgress<T>(preview: boolean, job: () => Promise<T>): Promise<T> {
  $("#h-kit-progress").textContent = t(preview ? "zip.previewProgressTitle" : "zip.progressTitle");
  $("#kit-progress-help").hidden = preview;
  const cancel = $<HTMLButtonElement>("#kit-cancel");
  cancel.textContent = t(preview ? "common.cancel" : "zip.cancel");
  cancel.disabled = false;
  showKitProgress({ stage: "split", done: 0, total: 0 });
  kitProgress.showModal();
  const unlisten = await listen<KitProgress>("kitProgress", (e) => showKitProgress(e.payload));
  app.classList.add("is-working");
  try {
    return await job();
  } finally {
    unlisten();
    app.classList.remove("is-working");
    kitProgress.close();
  }
}

/** What the split did with the paint, said whenever it is worth a look. */
const kitNotes = (r: KitPreview | KitResult, method: KitMethod | undefined) =>
  [
    r.dropped && method !== "assemble" ? t("zip.dropped", { count: r.dropped, n: r.dropped }) : "",
    // Paint no inlay could reach stays the body's colour; a few mm² of ragged border is not worth a word.
    r.lostMm2 >= 20 ? t("zip.lost", { area: Math.round(r.lostMm2) }) : "",
    r.solidifiedMm !== null ? t("zip.solidified", { mm: r.solidifiedMm.toFixed(2) }) : "",
  ].filter(Boolean);

async function exportKit(options: KitOptions) {
  if (!summary || !(await confirmOversize())) return;
  const suffix = currentLang() === "en" ? "_pieces.zip" : "_piezas.zip";
  const path = await save({ defaultPath: summary.fileName.replace(MODEL_EXT, suffix), filters: [{ name: "ZIP", extensions: ["zip"] }] });
  if (!path) return;
  try {
    const r = await withKitProgress(false, () => api.exportColorZip(path, options, currentLang()));
    lastKit = { pieces: r.pieces, bytes: r.bytes, quality: options.contents.quality };
    const done = [
      t("zip.saved", { count: r.pieces, n: r.pieces, plates: r.plates, path, size: size(r.bytes) }),
      r.planeCuts || r.inlays ? t("zip.assembled", { cuts: r.planeCuts, inlays: r.inlays }) : "",
      r.pins ? t("zip.pinsMade", { count: r.pins, n: r.pins }) : "",
      r.unpinned ? t("zip.unpinned", { count: r.unpinned, n: r.unpinned }) : "",
      // Mended as it is: worth knowing, nothing to look at.
      r.repaired && r.solidifiedMm === null ? t("zip.repaired") : "",
      r.glued ? t("zip.glued", { count: r.glued, n: r.glued }) : "",
    ]
      .filter(Boolean)
      .join(" ");
    // Anything to look at is said, never left for the user to find.
    const notes = [
      r.oversize ? t("zip.oversize", { count: r.oversize, n: r.oversize }) : "",
      r.review > r.oversize ? t("zip.review", { count: r.review, n: r.review }) : "",
      ...kitNotes(r, options.method),
    ].filter(Boolean);
    toast([done, ...notes].join(" "), notes.length ? "error" : "ok");
  } catch (e) {
    // Cancelling is the user's choice, not an error; nothing was written.
    if (isAppError(e) && e.key === "error.kitCancelled") toast(t("zip.cancelled"), "ok");
    else toast(errText(e), "error");
  }
}

$("#export-zip").addEventListener("click", async () => {
  if (!summary) return;
  const options = kitOptions();
  if (!options) return;
  zipDialog.close();
  await exportKit(options);
});

// ---------------------------------------------------------------- kit preview

const kitView = $<HTMLElement>("#kit-view");
/** The settings the pieces on show were cut with: exporting with them reuses the pieces. */
let kitShown: KitOptions | null = null;

/** Back to the model, when the pieces are on show. */
function closeKitView() {
  if (!kitShown) return;
  kitShown = null;
  kitView.hidden = true;
  viewer.setKitPieces(null);
}

$("#preview-zip").addEventListener("click", async () => {
  if (!summary) return;
  const options = kitOptions();
  if (!options) return;
  zipDialog.close();
  try {
    const r = await withKitProgress(true, () => api.previewColorKit(options));
    const pieces = await api.colorKitMesh();
    if (!summary) return;
    setTool("orbit");
    kitShown = options;
    viewer.setKitPieces(pieces, summary.size.previewScale);
    viewer.setKitPull(Number($<HTMLInputElement>("#kit-pull").value));
    const parts = [t("zip.previewPieces", { count: r.pieces, n: r.pieces })];
    if (r.planeCuts || r.inlays) parts.push(t("zip.assembled", { cuts: r.planeCuts, inlays: r.inlays }));
    if (r.pins) parts.push(t("zip.pinsMade", { count: r.pins, n: r.pins }));
    if (r.repaired && r.solidifiedMm === null) parts.push(t("zip.repaired"));
    if (r.glued) parts.push(t("zip.glued", { count: r.glued, n: r.glued }));
    $("#kit-view-sum").textContent = parts.join(" ");
    const notes = kitNotes(r, options.method);
    $("#kit-view-notes").replaceChildren(...notes.map((n) => Object.assign(document.createElement("li"), { textContent: n })));
    $("#kit-view-notes").hidden = !notes.length;
    // How many pieces of each colour.
    const bySlot = new Map<number, number>();
    for (const p of pieces) bySlot.set(p.slot, (bySlot.get(p.slot) ?? 0) + 1);
    $("#kit-view-keys").replaceChildren(
      ...[...bySlot].sort((a, b) => a[0] - b[0]).map(([slot, n]) => {
        const li = document.createElement("li");
        const sw = document.createElement("i");
        sw.style.background = summary?.slots[slot]?.hex ?? "#c8c8c8";
        li.append(sw, `${t("slot.name", { n: slot + 1 })} · ${t("zip.previewPieces", { count: n, n })}`);
        return li;
      }),
    );
    kitView.hidden = false;
    viewer.frameAll();
  } catch (e) {
    if (isAppError(e) && e.key === "error.kitCancelled") toast(t("zip.previewCancelled"), "ok");
    else toast(errText(e), "error");
  }
});
$("#kit-pull").addEventListener("input", (e) => viewer.setKitPull(Number((e.target as HTMLInputElement).value)));
$("#kit-view-close").addEventListener("click", closeKitView);
$("#kit-view-edit").addEventListener("click", () => {
  closeKitView();
  zipDialog.showModal();
});
$("#kit-view-export").addEventListener("click", async () => {
  const options = kitShown;
  if (!options) return;
  closeKitView();
  await exportKit(options);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && kitShown && !document.querySelector("dialog[open]")) closeKitView();
});

async function exportColourShells(format: "zip" | "3mf") {
  if (!summary) return;
  const shell = $<HTMLInputElement>("#shell");
  const thickness = Number(shell.value);
  const ok = thickness >= 0.2 && thickness <= 20;
  shell.setAttribute("aria-invalid", String(!ok));
  if (!ok) {
    shell.focus();
    return;
  }
  const mainSolid = $<HTMLInputElement>("#main-solid").checked;
  zipDialog.close();
  if (!(await confirmOversize())) return;
  const suffix = currentLang() === "en" ? "_colours" : "_colores";
  const path = await save({
    defaultPath: summary.fileName.replace(MODEL_EXT, `${suffix}.${format}`),
    filters: [{ name: format.toUpperCase(), extensions: [format] }],
  });
  if (!path) return;
  await work(async () => {
    const n = format === "3mf"
      ? await api.exportColorAssembly(path, thickness, mainSolid)
      : await api.exportColorShellsZip(path, thickness, mainSolid, currentLang());
    toast(t("zip.shellsSaved", { count: n, n, path }));
  });
}
$("#export-color-shells").addEventListener("click", () => void exportColourShells("zip"));
$("#export-color-assembly").addEventListener("click", () => void exportColourShells("3mf"));

// ---- settings ----------------------------------------------------------------------------

const form = $<HTMLFormElement>("#settings");
form.addEventListener("submit", (e) => e.preventDefault());
form.addEventListener("input", syncOutputs);

const meshOps = () => void apply(() => api.setMeshOps(
  Number($<HTMLInputElement>("#keep").value) / 100,
  Math.max(0, Number($<HTMLInputElement>("#flatten").value) || 0),
  $<HTMLInputElement>("#repair").checked,
  Math.max(0, Number($<HTMLInputElement>("#piece").value) || 0),
  $<HTMLInputElement>("#protect-colors").checked,
  $<HTMLInputElement>("#protect-detail").checked,
));
["#keep", "#repair", "#piece", "#protect-colors", "#protect-detail"].forEach((sel) => $(sel).addEventListener("change", meshOps));

// Flattening applies with its button or Enter, so the effect is never a surprise.
const flatten = () => {
  const el = $<HTMLInputElement>("#flatten");
  const v = Number(el.value);
  const ok = v >= 0 && v <= 50;
  el.setAttribute("aria-invalid", String(!ok));
  if (!ok) return toast(t("error.flattenRange"), "error");
  meshOps();
};
$("#flatten-apply").addEventListener("click", flatten);
$("#flatten").addEventListener("keydown", (e) => {
  if ((e as KeyboardEvent).key === "Enter") {
    e.preventDefault();
    flatten();
  }
});

// ---- advanced repairs ----------------------------------------------------------------

/** The repairs with a switch of their own in Malla; each is a `MeshFix` field and a setting. */
const REPAIRS = ["removeHidden", "fillHoles", "orient", "splitVertices", "dropFloating", "deepClean"] as const;
type RepairOp = (typeof REPAIRS)[number];
const repairGroup = $<HTMLDetailsElement>("#repair-group");
const repairBox = (op: RepairOp) => $<HTMLInputElement>(`#repair-ops input[data-op="${op}"]`);
/** What the repairs found, for the geometry `issuesFor` names; refetched when it changes. */
let issues: { before: Issues; after: Issues } | null = null;
let issuesFor = "";
let issuesToken = 0;
const geometryKey = (s: Summary) => JSON.stringify([s.fileName, s.sourceTriangles, s.triangles, s.sizeMm, s.settings.rotation,
  s.settings.keepRatio, s.settings.flattenMm, s.settings.repair, s.settings.minPieceMm, ...REPAIRS.map((op) => s.settings[op])]);

/** One repair's finding in words: none, or how many of what. */
function issueText(op: RepairOp, i: Issues): string {
  const n = (count: number) => ({ count, n: nf(count) });
  switch (op) {
    case "fillHoles": return i.holes ? t("repair.holes", { ...n(i.holes), edges: nf(i.openEdges) }) : t("repair.noHoles");
    case "orient": return i.flippedTriangles ? t("repair.flipped", n(i.flippedTriangles)) : t("repair.noFlipped");
    case "splitVertices": return i.sharedVertices ? t("repair.shared", n(i.sharedVertices)) : t("repair.noShared");
    case "dropFloating": return i.floatingPieces ? t("repair.floating", n(i.floatingPieces)) : t("repair.noFloating");
    case "deepClean": return i.strayTriangles ? t("repair.stray", n(i.strayTriangles)) : t("repair.noStray");
    case "removeHidden": return i.hiddenPieces ? t("repair.hidden", n(i.hiddenPieces)) : t("repair.noHidden");
  }
}
const issueCount = (op: RepairOp, i: Issues) =>
  ({ fillHoles: i.openEdges, orient: i.flippedTriangles, splitVertices: i.sharedVertices, dropFloating: i.floatingPieces, deepClean: i.strayTriangles, removeHidden: i.hiddenPieces })[op];

/** Each switch's line: what it finds, or with it on, what there was and what is left. */
function renderRepairs(s: Summary | null) {
  const pending = s !== null && issuesFor !== geometryKey(s);
  for (const op of REPAIRS) {
    const box = repairBox(op);
    box.checked = s?.settings[op] ?? false;
    box.disabled = !s;
    const line = $(`#repair-ops [data-count="${op}"]`);
    if (!s || !issues || pending) {
      line.textContent = s ? t("repair.counting") : "";
      line.dataset.tone = "";
      continue;
    }
    const { before, after } = issues;
    const on = s.settings[op];
    line.textContent = on ? t("repair.beforeAfter", { before: issueText(op, before), after: issueText(op, after) }) : issueText(op, after);
    line.dataset.tone = on && issueCount(op, before) > issueCount(op, after) ? "fixed" : issueCount(op, after) > 0 ? "found" : "";
  }
  const active = s ? REPAIRS.filter((op) => s.settings[op]).length : 0;
  bind("repairSum", active ? t("repair.sum", { count: active, n: active }) : "");
}

/** Counts again when the mesh changed and the switches are in view; a newer request wins. */
async function refreshIssues() {
  const s = summary;
  if (!s || app.dataset.tab !== "mesh" || !repairGroup.open) return;
  const key = geometryKey(s);
  if (key === issuesFor) return renderRepairs(s);
  const mine = ++issuesToken;
  renderRepairs(s);
  try {
    const found = await api.meshIssues();
    if (mine !== issuesToken) return;
    issues = found;
    issuesFor = key;
  } catch (e) {
    if (mine === issuesToken) toast(errText(e), "error");
  }
  renderRepairs(summary);
}
repairGroup.addEventListener("toggle", () => void refreshIssues());

for (const op of REPAIRS) {
  repairBox(op).addEventListener("change", async () => {
    const box = repairBox(op);
    const on = box.checked;
    // Rebuilding the mesh drops hand painting; Ctrl+Z brings it back.
    if (summary?.paintedTriangles && !(await ask(t("printability.fixPaint"), { title: t("repair.title"), kind: "warning" }))) {
      box.checked = !on;
      return;
    }
    const fix: MeshFix = { [op]: on };
    await apply(() => api.fixMesh(fix));
    if (summary) renderRepairs(summary);
  });
}

// ---- best orientation for printing -----------------------------------------------------

const orientGroup = $<HTMLDetailsElement>("#orient-group");
const orientAngle = $<HTMLInputElement>("#orient-angle");
const orientBest = $<HTMLButtonElement>("#orient-best");
/** The proposed turn for the geometry and angle `planFor` names. */
let plan: OrientationPlan | null = null;
let planFor = "";
let planToken = 0;
/** Typed by the user; until then the angle follows the printability panel's. */
let angleTyped = false;
const cm2 = (mm2: number) => nf(mm2 / 100, mm2 < 1000 ? 1 : 0);

/** The angle to search with: the typed one, or the printability panel's. */
function overhangAngle(): number | null {
  const pa = document.querySelector<HTMLInputElement>("#pa-overhangDeg");
  if (!angleTyped && pa && pa.value !== "" && Number(pa.value) !== Number(orientAngle.value)) orientAngle.value = pa.value;
  const v = Number(orientAngle.value);
  const ok = orientAngle.value.trim() !== "" && Number.isFinite(v) && v >= 0 && v <= 90;
  orientAngle.setAttribute("aria-invalid", String(!ok));
  return ok ? v : null;
}

/** The gain in words, the button and the face tinted in the view while the section is in sight. */
function renderPlan() {
  const showing = app.dataset.tab === "mesh" && orientGroup.open && plan !== null && plan.changes && summary !== null;
  viewer.setResting(showing ? plan!.down : null);
  $("#orient-legend").hidden = !showing;
  orientBest.disabled = !plan?.changes || !summary;
  $<HTMLButtonElement>("#orient-reset").disabled = !summary?.plate.rotated;
  if (!summary) return bind("orientGain", "");
  if (!plan || planFor === "") return bind("orientGain", t("orient.searching"));
  const [o0, o1] = plan.overhangMm2;
  const [c0, c1] = plan.contactMm2;
  bind("orientGain", plan.changes
    ? t("orient.gain", { from: cm2(o0), to: cm2(o1), base0: nf(c0), base1: nf(c1) })
    : t("orient.already", { overhang: cm2(o0), base: nf(c0) }));
  bind("orientSum", summary.plate.rotated ? t("orient.turned") : "");
}

/** Searches again when the model or the angle changed and the section is in sight. */
async function refreshPlan() {
  const s = summary;
  const deg = overhangAngle();
  if (!s || deg === null || app.dataset.tab !== "mesh" || !orientGroup.open) return renderPlan();
  const key = `${geometryKey(s)}|${deg}`;
  if (key === planFor) return renderPlan();
  const mine = ++planToken;
  planFor = "";
  renderPlan();
  try {
    const found = await api.planOrientation(deg);
    if (mine !== planToken) return;
    plan = found;
    planFor = key;
  } catch (e) {
    if (mine === planToken) toast(errText(e), "error");
  }
  renderPlan();
}
orientGroup.addEventListener("toggle", () => void refreshPlan());
orientAngle.addEventListener("change", () => {
  angleTyped = true;
  void refreshPlan();
});
orientBest.addEventListener("click", async () => {
  const p = plan;
  if (!p?.changes || !summary) return;
  const gain = t("orient.gain", { from: cm2(p.overhangMm2[0]), to: cm2(p.overhangMm2[1]), base0: nf(p.contactMm2[0]), base1: nf(p.contactMm2[1]) });
  measured = [];
  // Turning keeps the triangles and their paint; Ctrl+Z turns it back.
  await apply(() => api.setRotation(p.rotation), () => toast(t("orient.done", { gain }), "ok", { label: t("stage.undo"), run: () => void undo() }));
});
$("#orient-reset").addEventListener("click", () => void turn(() => api.resetRotation()));

// ---- analysis views: the printability problems painted on the model -------------------

/** The report the printability panel shows; the thickness and edge views paint from it. */
let paReport: PrintabilityReport | null = null;
const analysisButtons = [...document.querySelectorAll<HTMLButtonElement>("button[data-analysis]")];
const toPreview = (q: Vec3) => q.map((v) => v / (summary?.size.previewScale ?? 1)) as Vec3;
/** The thickness a wall needs: the printability check's own threshold. */
const wallMin = (r: PrintabilityReport) => Math.max(r.params.wallMm, r.params.extrusionMm * r.params.perimeters);
const overhangDeg = () => paReport?.params.overhangDeg ?? (Number(document.querySelector<HTMLInputElement>("#pa-overhangDeg")?.value) || 45);

function analysisData(): AnalysisData {
  const r = paReport;
  const k = summary?.size.previewScale ?? 1;
  return {
    overhangDeg: overhangDeg(),
    // The analysis's own tolerance for resting on the plate.
    plateTol: (r?.params.toleranceMm ?? 0.001) / k,
    thickness: r ? { points: r.thickness.map((x) => toPreview(x.point)), mm: r.thickness.map((x) => x.mm), threshold: wallMin(r) } : undefined,
    edges: r ? {
      open: r.edges.open.map(([a, b]) => [toPreview(a), toPreview(b)] as [Vec3, Vec3]),
      bad: [...r.edges.nonManifold, ...r.edges.winding].map(([a, b]) => [toPreview(a), toPreview(b)] as [Vec3, Vec3]),
    } : undefined,
  };
}

/** The legend: what each colour means, with the threshold that decides it. */
function renderLegend(mode: Analysis) {
  const legend = $("#analysis-legend");
  legend.hidden = mode === "none";
  if (mode === "none") return;
  const r = paReport;
  const keys: [string, string][] = mode === "overhang"
    ? [["#d63020", t("analysis.overhangSteep")], ["#e8d04a", t("analysis.overhangJust", { deg: nf(overhangDeg()) })], ["#c4c6c0", t("analysis.overhangOk")]]
    : mode === "thickness" && r
      ? [["#d63020", t("analysis.thin", { mm: mm(wallMin(r)), lines: r.params.perimeters, nozzle: mm(summary?.settings.nozzleMm ?? 0.4) })],
        ["#e8d04a", t("analysis.thicknessNear")], ["#60b26e", t("analysis.thick", { mm: mm(wallMin(r) * 2) })], ["#969896", t("analysis.unmeasured")]]
      : r ? [["var(--color-error)", t("analysis.open", { count: r.edges.open.length, n: nf(r.edges.open.length) })],
        ["var(--color-warn)", t("analysis.bad", { count: r.edges.nonManifold.length + r.edges.winding.length, n: nf(r.edges.nonManifold.length + r.edges.winding.length) })]] : [];
  bind("analysisTitle", t(`analysis.${mode}Title` as Key, { deg: nf(overhangDeg()) }));
  $("#analysis-keys").replaceChildren(...keys.map(([colour, label]) => {
    const li = document.createElement("li");
    const sw = document.createElement("i");
    sw.style.background = colour;
    li.append(sw, label);
    return li;
  }));
}

/** Paints the model with one analysis. Thickness and edges need a report: without one, it is made first. */
async function showAnalysis(mode: Analysis) {
  if (mode !== "none" && mode !== "overhang" && !paReport) {
    const group = $<HTMLDetailsElement>("#printability");
    group.open = true;
    await printability.run();
    if (!paReport) return;
  }
  if (mode === "thickness" && paReport && !paReport.thickness.length) {
    toast(t("analysis.noThickness"), "error");
    mode = "none";
  }
  analysisButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.analysis === mode)));
  viewer.setAnalysis(mode, mode === "none" ? null : analysisData());
  renderLegend(mode);
}
analysisButtons.forEach((b) => b.addEventListener("click", () => void showAnalysis(b.dataset.analysis as Analysis)));

/** Which view shows each printability check. */
const VIEW_OF: Record<string, Analysis> = {
  overhang: "overhang", thinWalls: "thickness", openEdges: "edges", nonManifoldEdges: "edges", winding: "edges",
};

// ---- subdivide and smooth ---------------------------------------------------------------

const smoothPasses = $<HTMLInputElement>("#smooth-passes");
const creaseDeg = $<HTMLInputElement>("#crease-deg");
const triCap = $<HTMLInputElement>("#tri-cap");
const CAP_KEY = "blendparser.triangleCap";
try {
  const saved = Number(localStorage.getItem(CAP_KEY));
  if (saved >= 1000 && saved <= 8_000_000) triCap.value = String(saved);
} catch {
  // The default cap.
}
const subdivideLevel = () => Number(document.querySelector<HTMLInputElement>('input[name="subdivide"]:checked')?.value ?? 0);
/** What the form asks for, or null with the offending field marked. */
function readSmooth(): { subdivide: number; smooth: number; crease: number; cap: number } | null {
  const fields: [HTMLInputElement, number, number][] = [[smoothPasses, 0, 20], [creaseDeg, 0, 180], [triCap, 1000, 8_000_000]];
  let ok = true;
  for (const [el, lo, hi] of fields) {
    const v = Number(el.value);
    const good = el.value.trim() !== "" && Number.isFinite(v) && v >= lo && v <= hi && (el !== smoothPasses || Number.isInteger(v));
    el.setAttribute("aria-invalid", String(!good));
    ok &&= good;
  }
  return ok ? { subdivide: subdivideLevel(), smooth: Number(smoothPasses.value), crease: Number(creaseDeg.value), cap: Number(triCap.value) } : null;
}
/** The triangles the choice would give, said before applying it; over the cap, it cannot be applied. */
function renderSmooth() {
  const s = summary;
  const apply = $<HTMLButtonElement>("#smooth-apply");
  const line = document.querySelector<HTMLElement>('[data-bind="smoothEstimate"]')!;
  const st = s?.settings;
  bind("smoothSum", st && (st.subdivide || st.smooth) ? t("smooth.sum", { levels: st.subdivide, passes: st.smooth }) : "");
  const want = readSmooth();
  if (!s || !st || !want) {
    apply.disabled = true;
    line.textContent = s && !want ? t("smooth.invalid") : "";
    line.dataset.tone = "";
    return;
  }
  const base = Math.round(s.triangles / 4 ** st.subdivide);
  const result = base * 4 ** want.subdivide;
  const same = want.subdivide === st.subdivide && want.smooth === st.smooth && want.crease === st.creaseDeg;
  const over = result > want.cap;
  line.dataset.tone = over ? "over" : "";
  line.textContent = over
    ? t("smooth.over", { n: nf(result), cap: nf(want.cap) })
    : t("smooth.estimate", { from: nf(s.triangles), to: nf(result) });
  apply.disabled = same || over;
}
/** The form shows what the model has, unless the user is changing it. */
function syncSmoothForm(s: Summary) {
  const st = s.settings;
  const radio = document.querySelector<HTMLInputElement>(`#subdiv-${st.subdivide}`);
  if (radio && !$("#smooth-group").contains(document.activeElement)) radio.checked = true;
  setIfIdle("#smooth-passes", String(st.smooth));
  setIfIdle("#crease-deg", String(st.creaseDeg));
  renderSmooth();
}
$("#smooth-group").addEventListener("input", renderSmooth);
$("#smooth-group").addEventListener("change", renderSmooth);
triCap.addEventListener("change", () => {
  try {
    if (readSmooth()) localStorage.setItem(CAP_KEY, triCap.value);
  } catch {
    // Not remembered.
  }
});
$("#smooth-apply").addEventListener("click", async () => {
  const want = readSmooth();
  if (!want || !summary) return;
  if (summary.paintedTriangles && !(await ask(t("printability.fixPaint"), { title: t("smooth.title"), kind: "warning" }))) return;
  await apply(() => api.smoothMesh(want.subdivide, want.smooth, want.crease, want.cap), () => toast(t("smooth.done"), "ok", { label: t("stage.undo"), run: () => void undo() }));
});

// ---- thickening thin details ----------------------------------------------------------

const thickenMm = $<HTMLInputElement>("#thicken-mm");
/** Typed by the user; until then the field follows what printability asks of a wall. */
let thickenTyped = false;
thickenMm.addEventListener("input", () => (thickenTyped = true));
/** What printability asks of a wall, from its parameters as the panel has them. */
function paramWallTarget(): number {
  const v = (id: string, d: number) => Number(document.querySelector<HTMLInputElement>(`#pa-${id}`)?.value) || d;
  const nozzle = summary?.settings.nozzleMm ?? 0.4;
  return wallTarget({ wallMm: v("wallMm", nozzle * 2.2), extrusionMm: v("extrusionMm", nozzle * 1.1), perimeters: v("perimeters", 2) } as Parameters<typeof wallTarget>[0]);
}
function readThicken(): number | null {
  const v = Number(thickenMm.value);
  const ok = thickenMm.value.trim() !== "" && v >= 0.1 && v <= 10;
  thickenMm.setAttribute("aria-invalid", String(!ok));
  return ok ? v : null;
}
/** How far thickening went and over how much surface. */
function renderThicken(s: Summary | null) {
  const st = s?.settings;
  if (document.activeElement !== thickenMm && (st?.thickenMm || !thickenTyped)) thickenMm.value = String(st?.thickenMm || paramWallTarget());
  const r = s?.thicken;
  bind("thickenResult", !st?.thickenMm || !r ? "" : r.movedVertices
    ? t("thicken.result", { area: nf(r.areaMm2 / 100, 2), mm: nf(r.maxOffsetMm, 2), count: r.movedVertices, n: nf(r.movedVertices) })
    : t("thicken.nothing", { mm: mm(st.thickenMm) }));
  bind("thickenSum", st?.thickenMm ? t("thicken.sum", { mm: mm(st.thickenMm) }) : "");
  const want = readThicken();
  $<HTMLButtonElement>("#thicken-apply").disabled = !s || want === null || want === st?.thickenMm;
  $<HTMLButtonElement>("#thicken-off").disabled = !st?.thickenMm;
}
$("#thicken-group").addEventListener("input", () => renderThicken(summary));
async function thickenTo(v: number) {
  if (!summary) return;
  await apply(() => api.fixMesh({ thickenMm: v }), () => {
    if (v > 0) toast(t("thicken.done"), "ok", { label: t("stage.undo"), run: () => void undo() });
  });
}
$("#thicken-apply").addEventListener("click", () => {
  const v = readThicken();
  if (v !== null) void thickenTo(v);
});
$("#thicken-off").addEventListener("click", () => void thickenTo(0));
// The thin zones as the thickness view paints them: what thickening would change.
$("#thicken-show").addEventListener("click", () => void showAnalysis("thickness"));

// ---- hollowing -------------------------------------------------------------------------

const hollowWall = $<HTMLInputElement>("#hollow-wall");
const drainMm = $<HTMLInputElement>("#drain-mm");
/** Two lines of the nozzle: the thinnest wall that prints. */
const minWall = () => 2 * (summary?.settings.nozzleMm ?? 0.4);
const drainCount = () => Number(document.querySelector<HTMLInputElement>('input[name="drains"]:checked')?.value ?? 0);
function readHollow(): { wall: number; drains: number; drain: number } | null {
  const wall = Number(hollowWall.value);
  const drain = Number(drainMm.value);
  const wallOk = hollowWall.value.trim() !== "" && wall >= minWall() - 1e-6 && wall <= 50;
  const drainOk = drainMm.value.trim() !== "" && drain >= 1 && drain <= 20;
  hollowWall.setAttribute("aria-invalid", String(!wallOk));
  drainMm.setAttribute("aria-invalid", String(!drainOk));
  return wallOk && drainOk ? { wall, drains: drainCount(), drain } : null;
}
/** What hollowing saves, or why it did nothing. */
function renderHollow(s: Summary | null) {
  const st = s?.settings;
  const line = document.querySelector<HTMLElement>('[data-bind="hollowResult"]')!;
  bind("hollowWallHelp", t("hollow.wallHelp", { min: mm(minWall()), nozzle: mm(st?.nozzleMm ?? 0.4) }));
  const h = s?.hollow;
  line.dataset.tone = "";
  if (!s || !st || !h) {
    line.textContent = "";
    bind("hollowSum", "");
  } else if (h.refused) {
    line.dataset.tone = "warn";
    line.textContent = t(h.refused === "open" ? "hollow.open" : "hollow.noRoom");
    bind("hollowSum", "");
  } else {
    const saved = h.solidMm3 - h.volumeMm3;
    const grams = (saved / 1000) * (s.waste.prefs.densityGCm3 ?? 1.24);
    const parts = [t("hollow.saved", { pct: nf((saved / h.solidMm3) * 100), g: nf(grams) })];
    if (h.drainsWanted) parts.push(t("hollow.drainsMade", { count: h.drains, n: h.drains, of: h.drainsWanted }));
    if (h.drains < h.drainsWanted) parts.push(t("hollow.drainsHint"));
    parts.push(t("hollow.accuracy", { mm: mm(h.cellMm) }));
    line.textContent = parts.join(" ");
    if (h.drains < h.drainsWanted) line.dataset.tone = "warn";
    bind("hollowSum", t("hollow.sum", { mm: mm(st.hollowMm) }));
  }
  const want = readHollow();
  const same = !!st && !!want && st.hollowMm === want.wall && st.drains === want.drains && st.drainMm === want.drain;
  $<HTMLButtonElement>("#hollow-apply").disabled = !s || !want || same;
  $<HTMLButtonElement>("#hollow-off").disabled = !st || st.hollowMm === 0;
}
function syncHollowForm(s: Summary) {
  const st = s.settings;
  if (st.hollowMm > 0) {
    setIfIdle("#hollow-wall", String(st.hollowMm));
    setIfIdle("#drain-mm", String(st.drainMm));
    const radio = document.querySelector<HTMLInputElement>(`#drains-${st.drains}`);
    if (radio && !$("#hollow-group").contains(document.activeElement)) radio.checked = true;
  }
  renderHollow(s);
}
$("#hollow-group").addEventListener("input", () => renderHollow(summary));
$("#hollow-group").addEventListener("change", () => renderHollow(summary));
async function hollowTo(wall: number, drains: number, drain: number) {
  if (!summary) return;
  if (summary.paintedTriangles && !(await ask(t("printability.fixPaint"), { title: t("hollow.title"), kind: "warning" }))) return;
  await apply(() => api.hollowMesh(wall, drains, drain), () => {
    const h = summary?.hollow;
    if (wall > 0 && h && !h.refused) toast(t("hollow.done"), "ok", { label: t("stage.undo"), run: () => void undo() });
  });
}
$("#hollow-apply").addEventListener("click", () => {
  const want = readHollow();
  if (want) void hollowTo(want.wall, want.drains, want.drain);
});
$("#hollow-off").addEventListener("click", () => {
  const st = summary?.settings;
  if (st) void hollowTo(0, st.drains, st.drainMm);
});

const colorOps = () => void apply(() => api.setColorOps(Number($<HTMLInputElement>("#detail").value), Number($<HTMLInputElement>("#island").value)));
$("#detail").addEventListener("change", colorOps);
$("#island").addEventListener("change", colorOps);

/** Re-detecting colours throws away hand painting: ask first. */
async function confirmRepaint(): Promise<boolean> {
  if (!summary?.paintedTriangles) return true;
  return ask(t("colour.confirmRepaint", { count: summary.paintedTriangles, n: nf(summary.paintedTriangles) }), {
    title: t("colour.repaintTitle"),
    kind: "warning",
    okLabel: t("colour.repaintOk"),
    cancelLabel: t("common.cancel"),
  });
}

$("#count").addEventListener("change", async (e) => {
  const n = Number((e.target as HTMLInputElement).value);
  if (!(await confirmRepaint())) {
    if (summary) render(summary);
    return;
  }
  void apply(() => api.suggestPalette(n));
});
$("#suggest").addEventListener("click", async () => {
  if (!summary || !(await confirmRepaint())) return;
  const n = summary.slots.length;
  void apply(() => api.suggestPalette(n));
});

$("#reduce").addEventListener("click", () => {
  const input = $<HTMLInputElement>("#reduce-to");
  const n = Math.round(Number(input.value));
  const max = (summary?.slots.length ?? 1) - 1;
  const ok = summary !== null && n >= 1 && n <= max;
  input.setAttribute("aria-invalid", String(!ok));
  if (!ok) {
    toast(max < 1 ? t("colour.onlyOne") : t("colour.reduceRange", { max, now: max + 1 }), "error");
    input.focus();
    return;
  }
  void apply(() => api.reducePalette(n), () =>
    toast(t("colour.reduced", { count: n, n }), "ok", { label: t("undo.label"), run: () => void undo() }));
});

$("#detail-fix").addEventListener("click", () => {
  if (!summary) return;
  const island = $<HTMLInputElement>("#island");
  island.value = String(Math.ceil(summary.minDetailMm2));
  syncOutputs();
  colorOps();
});

// ---- printers ------------------------------------------------------------------------------

const nozzleSelect = $<HTMLSelectElement>("#nozzle");
const profileOf = (id: string) => printers?.profiles.find((p) => p.id === id);
const closest = (list: number[], n: number) => list.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a), list[0]);
const volumeText = (p: PrinterProfile) => `${mm(p.volumeMm[0])} × ${mm(p.volumeMm[1])} × ${mm(p.volumeMm[2])} mm`;
/** "Bambu Lab A1" reads as "A1" under its Bambu Lab heading. */
const shortName = (p: PrinterProfile) => (p.vendor && p.name.startsWith(`${p.vendor} `) ? p.name.slice(p.vendor.length + 1) : p.name);
const nozzleList = (ns: number[]) => `${list(ns.map(mm))} mm`;

/** Every printer as a picker item: the user's first, then by brand as the catalogue orders them. */
function printerItems(): PickerItem[] {
  const all = printers?.profiles ?? [];
  return [...all.filter((p) => p.custom), ...all.filter((p) => !p.custom)].map((p) => ({
    value: p.id,
    label: shortName(p),
    group: p.custom ? t("printers.mine") : p.vendor,
    detail: t("printers.detail", { volume: volumeText(p), nozzles: nozzleList(p.nozzles) }),
    keywords: p.name,
    full: p.name,
  }));
}

const printerTexts = (): PickerTexts => ({
  label: t("printers.picker"),
  placeholder: t("printers.search"),
  searchLabel: t("printers.searchLabel"),
  none: t("printers.none"),
  empty: (q) => t("printers.noMatch", { q }),
  emptyAction: { label: t("printers.createOwn"), run: (q) => openPrinterDialog(q) },
});

const printerPicker = new Picker($("#printer-picker"), {
  ...printerTexts(),
  onPick: (id) => void choosePrinter(id, Number(nozzleSelect.value)),
});

/** The bar's printer and nozzle pickers. */
function renderPrinterPick(id: string, nozzle: number) {
  if (!printers) return;
  printers.selected = id;
  printers.nozzleMm = nozzle;
  printerPicker.setItems(printerItems());
  printerPicker.setValue(id);
  const profile = profileOf(id);
  nozzleSelect.replaceChildren(...(profile?.nozzles ?? [nozzle]).map((n) => new Option(`${mm(n)} mm`, String(n))));
  nozzleSelect.value = String(nozzle);
  nozzleSelect.disabled = (profile?.nozzles.length ?? 1) < 2;
}

/** Picks a printer; the open model is prepared again for its nozzle. */
async function choosePrinter(id: string, nozzle: number) {
  const profile = profileOf(id);
  if (!profile) return;
  const n = profile.nozzles.includes(nozzle) ? nozzle : closest(profile.nozzles, nozzle);
  await work(async () => {
    previousSwaps = summary?.estimate.swaps ?? null;
    const s = await api.setPrinter(id, n);
    renderPrinterPick(id, n);
    if (s) {
      dirty = true;
      render(s);
      await reloadMesh();
    }
  });
}

nozzleSelect.addEventListener("change", () => void choosePrinter(printerPicker.value, Number(nozzleSelect.value)));

// The custom printer dialog: a list of the user's printers and one form to add or edit.
const printerDialog = $<HTMLDialogElement>("#printer-dialog");
const printerForm = $<HTMLFormElement>("#printer-form");
const printerError = $<HTMLParagraphElement>("#printer-error");
const pf = {
  name: $<HTMLInputElement>("#pf-name"),
  w: $<HTMLInputElement>("#pf-w"),
  d: $<HTMLInputElement>("#pf-d"),
  h: $<HTMLInputElement>("#pf-h"),
};
let editing = "";

const baseTexts = (): PickerTexts => ({
  label: t("printers.base"),
  placeholder: t("printers.search"),
  searchLabel: t("printers.baseSearchLabel"),
  none: t("printers.none"),
  empty: (q) => t("printers.baseNoMatch", { q }),
});

// The Bambu Studio profile a custom printer borrows; picking one fills in its volume when still empty.
const basePicker = new Picker($("#pf-base"), {
  ...baseTexts(),
  onPick: (id) => {
    const base = profileOf(id);
    if (!base) return;
    [pf.w, pf.d, pf.h].forEach((el, i) => {
      if (!el.value) el.value = String(base.volumeMm[i]);
    });
  },
});

basePicker.button.setAttribute("aria-describedby", "pf-base-help");

function baseItems(): PickerItem[] {
  const generic: PickerItem = { value: "", label: t("printers.generic"), group: "", detail: t("printers.genericDetail") };
  return [generic, ...printerItems().filter((i) => i.group !== t("printers.mine"))];
}

function renderPrinterList() {
  if (!printers) return;
  const mine = printers.profiles.filter((p) => p.custom);
  $<HTMLParagraphElement>("#printer-empty").hidden = mine.length > 0;
  const list = $<HTMLUListElement>("#printer-list");
  list.hidden = mine.length === 0;
  list.replaceChildren(...mine.map((p) => {
    const li = document.createElement("li");
    li.className = "printers__row";
    li.toggleAttribute("aria-current", p.id === editing);
    const base = p.base ? profileOf(p.base)?.name : undefined;
    li.innerHTML = `
      <div class="printers__text">
        <strong></strong>
        <span class="help"></span>
      </div>
      <button class="btn btn--quiet btn--sm" type="button" data-act="edit">${t("printers.edit")}</button>
      <button class="btn btn--quiet btn--sm" type="button" data-act="delete">${t("printers.delete")}</button>`;
    li.querySelector("strong")!.textContent = p.name;
    li.querySelector(".help")!.textContent = `${t("printers.detail", { volume: volumeText(p), nozzles: nozzleList(p.nozzles) })}. ${base ? t("printers.profileOf", { base }) : t("printers.genericShort")}`;
    li.querySelector('[data-act="edit"]')!.addEventListener("click", () => fillPrinterForm(p));
    li.querySelector('[data-act="delete"]')!.addEventListener("click", () => void deletePrinter(p));
    return li;
  }));
}

function printerFormTitle() {
  const p = printers?.profiles.find((x) => x.id === editing);
  $("#h-printer-form").textContent = p ? t("printers.editTitle", { name: p.name }) : t("printers.newTitle");
}

function fillPrinterForm(p: PrinterProfile | null) {
  editing = p?.id ?? "";
  printerFormTitle();
  $<HTMLButtonElement>("#printer-new").hidden = !p;
  pf.name.value = p?.name ?? "";
  [pf.w.value, pf.d.value, pf.h.value] = (p?.volumeMm ?? ["", "", ""]).map(String);
  basePicker.setValue(p?.base ?? "");
  const nozzles = p?.nozzles ?? [0.4];
  document.querySelectorAll<HTMLInputElement>("#pf-nozzles input").forEach((i) => (i.checked = nozzles.includes(Number(i.value))));
  for (const el of [pf.name, pf.w, pf.d, pf.h]) el.removeAttribute("aria-invalid");
  printerError.hidden = true;
  renderPrinterList();
}

/** Opens the custom printer dialog, the name filled in when it comes from a search. */
function openPrinterDialog(name = "") {
  if (!printers) return;
  basePicker.setItems(baseItems());
  $("#pf-nozzles").replaceChildren(
    Object.assign(document.createElement("legend"), { textContent: t("printers.nozzles") }),
    ...printers.nozzles.flatMap((n) => {
      const input = Object.assign(document.createElement("input"), { type: "checkbox", id: `pf-n${n}`, value: String(n), name: "pf-nozzle" });
      const label = Object.assign(document.createElement("label"), { htmlFor: input.id, textContent: mm(n) });
      return [input, label];
    }),
  );
  fillPrinterForm(null);
  pf.name.value = name;
  printerDialog.showModal();
  pf.name.focus();
}

function printerFormError(message: string, field?: HTMLElement) {
  printerError.textContent = message;
  printerError.hidden = false;
  field?.setAttribute("aria-invalid", "true");
  field?.focus();
}

printerForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const saveBtn = $<HTMLButtonElement>("#printer-save");
  if (saveBtn.getAttribute("aria-busy") === "true") return;
  for (const el of [pf.name, pf.w, pf.d, pf.h]) el.removeAttribute("aria-invalid");
  printerError.hidden = true;
  const name = pf.name.value.trim();
  if (!name) return printerFormError(t("printers.needName"), pf.name);
  const volume = [pf.w, pf.d, pf.h].map((el) => Number(el.value));
  const bad = [pf.w, pf.d, pf.h].find((el, i) => !el.value || !(volume[i] >= 20 && volume[i] <= 2000));
  if (bad) return printerFormError(t("error.printerVolume"), bad);
  const nozzles = [...document.querySelectorAll<HTMLInputElement>("#pf-nozzles input:checked")].map((i) => Number(i.value));
  if (!nozzles.length) return printerFormError(t("printers.needNozzle"), document.querySelector<HTMLInputElement>("#pf-nozzles input") ?? undefined);
  const profile: PrinterProfile = { id: editing, name, volumeMm: volume as [number, number, number], nozzles, base: basePicker.value || null, vendor: "", custom: true };
  saveBtn.setAttribute("aria-busy", "true");
  saveBtn.textContent = t("printers.saving");
  try {
    const nozzle = closest(nozzles, printers?.nozzleMm ?? 0.4);
    printers = await api.savePrinter(profile, nozzle);
    previousSwaps = summary?.estimate.swaps ?? null;
    if (summary) {
      // The open model now follows the saved printer.
      const s = await api.setPrinter(printers.selected, printers.nozzleMm);
      if (s) {
        render(s);
        await reloadMesh();
      }
    }
    renderPrinterPick(printers.selected, printers.nozzleMm);
    const saved = printers.profiles.find((p) => p.id === printers!.selected) ?? null;
    fillPrinterForm(saved);
    toast(t("printers.saved", { name }));
  } catch (err) {
    printerFormError(errText(err));
  } finally {
    saveBtn.removeAttribute("aria-busy");
    saveBtn.textContent = t("printers.save");
  }
});

async function deletePrinter(p: PrinterProfile) {
  const ok = await ask(t("printers.confirmDelete", { name: p.name }), {
    title: t("printers.deleteTitle"),
    kind: "warning",
    okLabel: t("printers.delete"),
    cancelLabel: t("common.cancel"),
  });
  if (!ok) return;
  try {
    const wasSelected = printers?.selected === p.id;
    printers = await api.deletePrinter(p.id);
    if (wasSelected && summary) {
      const s = await api.setPrinter(printers.selected, printers.nozzleMm);
      if (s) {
        render(s);
        await reloadMesh();
      }
    }
    renderPrinterPick(printers.selected, printers.nozzleMm);
    if (editing === p.id) fillPrinterForm(null);
    else renderPrinterList();
    toast(t("printers.deleted", { name: p.name }));
  } catch (err) {
    printerFormError(errText(err));
  }
}

$("#printer-new").addEventListener("click", () => {
  fillPrinterForm(null);
  pf.name.focus();
});
$("#printer-close").addEventListener("click", () => printerDialog.close());

// Shortcuts from the filament-change summary to the controls that lower it.
function reveal(groupSel: string, focusSel: string) {
  const group = $<HTMLDetailsElement>(groupSel);
  const panel = group.closest<HTMLElement>("[role=tabpanel]");
  if (panel) selectTab(panel.id.replace("panel-", "") as Tab);
  group.open = true;
  const el = $<HTMLElement>(focusSel);
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.focus({ preventScroll: true });
}
$("#go-reduce").addEventListener("click", () => reveal("#color-group", "#reduce-to"));
$("#go-islands").addEventListener("click", () => reveal("#color-group", "#island"));

// ---- tabs: model, mesh, cuts -----------------------------------------------------------

type Tab = "model" | "mesh" | "cut";
/** The modes whose view shows `tool`, from its button's data-modes; the first opens when the tool is picked elsewhere. */
function toolModes(tool: Tool): Tab[] {
  const b = document.querySelector<HTMLElement>(`.toolbar__btn[data-tool="${tool}"]`);
  return (b?.dataset.modes?.split(" ") as Tab[] | undefined) ?? ["model", "mesh", "cut"];
}
const TAB_KEY = "blendparser.tab";
const tabButtons = [...document.querySelectorAll<HTMLButtonElement>("[role=tab][data-tab]")];
/** Shows one panel. The cut panel drives the cut tool: opening it turns the cut
 *  on in the view, and leaving it hands the view back to orbiting (the plane stays). */
function selectTab(tab: Tab, focus = false) {
  if (app.dataset.tab === tab) return;
  app.dataset.tab = tab;
  for (const b of tabButtons) {
    const on = b.dataset.tab === tab;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    $(`#${b.getAttribute("aria-controls")}`).hidden = !on;
    if (on && focus) b.focus();
  }
  $(".side").scrollTo({ top: 0 });
  // Malla's view helpers belong to it: they go off on the way out.
  if (tab !== "mesh") {
    clipEnd();
    if (wireOn) setWire(false);
    wall = null;
    syncWall();
  }
  placeToolOptions(tab);
  if (tab === "mesh") void refreshIssues();
  // The analysis views belong to Malla: elsewhere the model shows its colours, and the brush paints them.
  else if (viewer.getAnalysis() !== "none") void showAnalysis("none");
  void refreshPlan();
  // Each mode shows its own tools in the view: the cut opens with its tool, and
  // a tool the new mode does not have hands the view back to orbiting.
  const tool = app.dataset.tool as Tool;
  if (tab === "cut") {
    // A tool of Cortes' own stays; one shared with the other modes hands over to the cut.
    if (toolModes(tool).join(" ") !== "cut") setTool("section");
  } else if (!toolModes(tool).includes(tab)) setTool("orbit");
  try {
    // A cut left open would turn the cut on at the next start: only the others are remembered.
    localStorage.setItem(TAB_KEY, tab === "cut" ? "model" : tab);
  } catch {
    // Not remembered.
  }
}
/** Move and turn keep their options under the view in the model mode; in the
 *  editing modes, with the AMS column gone, they sit at the top of the side panel. */
function placeToolOptions(tab: Tab) {
  const opts = $("#tool-options");
  const foot = $(".stage__foot");
  for (const el of document.querySelectorAll<HTMLElement>('.place[data-for="move"], .place[data-for="rotate"], .place[data-for="clip"]')) {
    if (tab === "model") foot.insertBefore(el, $("#measure-out"));
    else opts.append(el);
  }
}
/** Blender's workspace keys: Ctrl+PageDown and Ctrl+PageUp go to the next and previous mode. */
window.addEventListener("keydown", (e) => {
  if (!e.ctrlKey || (e.key !== "PageDown" && e.key !== "PageUp") || document.querySelector("dialog[open]")) return;
  e.preventDefault();
  const i = tabButtons.findIndex((b) => b.dataset.tab === app.dataset.tab);
  const next = (i + (e.key === "PageDown" ? 1 : -1) + tabButtons.length) % tabButtons.length;
  selectTab(tabButtons[next].dataset.tab as Tab, true);
});
tabButtons.forEach((b, i) => {
  b.addEventListener("click", () => selectTab(b.dataset.tab as Tab));
  // Arrows move between tabs, as in any tab list.
  b.addEventListener("keydown", (e) => {
    const to = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabButtons.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    selectTab(tabButtons[(to + tabButtons.length) % tabButtons.length].dataset.tab as Tab, true);
  });
});

// ---- view, tool, undo ------------------------------------------------------------------

function setView(v: View) {
  app.dataset.view = v;
  document.querySelectorAll<HTMLButtonElement>("button[data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === v)));
  viewer.setView(v);
}

/** What each tool leaves on the view goes when another tool is picked: the cut's
 *  plane (shared by the cut and its connectors), Malla's section (kept only for
 *  the thickness tool, which measures through it), the tape and the wall. */
function leaveTool(from: Tool, to: Tool) {
  if (from === to) return;
  const plane = (t: Tool) => t === "section" || t === "connect";
  if (plane(from) && !plane(to)) setSection(null);
  if (from === "clip" && to !== "thickness") clipEnd();
  if (from === "thickness" && to !== "clip") {
    clipEnd();
    wall = null;
  }
  if (from === "measure") measured = [];
}

function setTool(tool: Tool) {
  if (tool !== "orbit") closeKitView();
  leaveTool((app.dataset.tool as Tool) ?? "orbit", tool);
  if (tool === "clip") clipStart();
  app.dataset.tool = tool;
  // A tool from another mode (its key, say) opens that mode first.
  const modes = toolModes(tool);
  if (!modes.includes(app.dataset.tab as Tab)) selectTab(modes[0]);
  document.querySelectorAll<HTMLButtonElement>("button[data-tool]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tool === tool)));
  // A short view scrolls the shelf: the tool in use stays in sight.
  document.querySelector<HTMLButtonElement>(`#toolbar button[data-tool="${tool}"]`)?.scrollIntoView({ block: "nearest" });
  radiusInput.disabled = tool !== "brush" && tool !== "region";
  viewer.setTool(tool);
  if (tool === "separate") separatePanel.open(); else separatePanel.close();
  if (tool === "connect") connectPanel.open(); else connectPanel.close();
  if (tool === "split") splitPanel.open(); else splitPanel.close();
  if (tool === "region") regionPanel.open(); else regionPanel.close();
  syncBrush();
  if (tool !== "bucket") {
    bucketRay = null;
    bucketFound = null;
  }
  syncBucket();
  // Picking the cut's tool turns the cut on.
  if (clipOn) syncClip();
  else syncSection(viewer.getSection());
  setHint(tool === "size" ? t("hint.size", { lock: locked ? t("size.locked") : t("size.unlocked") })
    : tool === "rotate" ? t("hint.rotate", { step: num(Number(turnStep.value)) })
    : tool === "region" ? t(regionPanel.hint())
    : t(`hint.${tool}`));
  syncMeasure();
  syncWall();
}

// The plate in the view, remembered between sessions.
const bedBtn = $<HTMLButtonElement>("#toggle-bed");
const BED_KEY = "blendparser.bed";
let bedOn = true;
try {
  bedOn = localStorage.getItem(BED_KEY) !== "0";
} catch {
  // Storage blocked: the plate shows.
}
function setBed(on: boolean) {
  bedOn = on;
  bedBtn.setAttribute("aria-pressed", String(on));
  viewer.setBedVisible(on);
  try {
    localStorage.setItem(BED_KEY, on ? "1" : "0");
  } catch {
    // Not remembered; it still applies now.
  }
}
bedBtn.addEventListener("click", () => setBed(!bedOn));
setBed(bedOn);

// The tool shelf shows icons; expanded, also their names. Remembered too.
const toolbar = $<HTMLDivElement>("#toolbar");
const expandBtn = $<HTMLButtonElement>("#toolbar-expand");
const SHELF_KEY = "blendparser.toolNames";
function setExpanded(on: boolean) {
  toolbar.dataset.expanded = String(on);
  expandBtn.setAttribute("aria-expanded", String(on));
  const label = on ? t("stage.collapse") : t("stage.expand");
  bind("toolbarExpand", label);
  expandBtn.title = label;
  expandBtn.setAttribute("aria-label", label);
  try {
    localStorage.setItem(SHELF_KEY, on ? "1" : "0");
  } catch {
    // Not remembered.
  }
}
expandBtn.addEventListener("click", () => setExpanded(toolbar.dataset.expanded !== "true"));
let shelfOpen = false;
try {
  shelfOpen = localStorage.getItem(SHELF_KEY) === "1";
} catch {
  // Collapsed by default.
}
setExpanded(shelfOpen);

document.querySelectorAll<HTMLButtonElement>("button[data-view]").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view as View)));
// The section's button turns it off again when it is the tool in use.
document.querySelectorAll<HTMLButtonElement>("button[data-tool]").forEach((b) => b.addEventListener("click", () => toolKey(b.dataset.tool as Tool)));
document.querySelectorAll<HTMLButtonElement>("button[data-pick-tool]").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.pickTool as Tool)));
function toolKey(tool: Tool) {
  if (tool === "clip" && app.dataset.tool === "clip" && clipOn) {
    clipEnd();
    setTool("orbit");
  } else setTool(tool);
}

async function undo() {
  if (!summary?.canUndo) return;
  const what = summary.undoLabel ? t(`undo.${summary.undoLabel}`) : t("undo.last");
  await apply(() => api.undo(), () => toast(t("undo.done", { what })));
}
$("#undo").addEventListener("click", () => void undo());

window.addEventListener("keydown", (e) => {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement;
  if (typing || app.dataset.state !== "ready" || document.querySelector("dialog[open]")) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    void undo();
  } else if (e.key === "b") setTool("brush");
  else if (e.key === "u") setTool("bucket");
  else if (e.key === "o") setTool("orbit");
  else if (e.key === "m") setTool("measure");
  else if (e.key === "s") setTool("size");
  else if (e.key === "g") setTool("move");
  else if (e.key === "r") setTool("rotate");
  else if (e.key === "c") setTool("section");
  else if (e.key === "v") toolKey("clip");
  else if (e.key === "t") setTool("thickness");
  else if (e.key === "z") setWire(!wireOn);
  else if (e.key === "d") setTool("separate");
  else if (e.key === "j") setTool("connect");
  else if (e.key === "k") setTool("split");
  else if (e.key === "x") setTool("region");
  else if (e.key === "p") setBed(!bedOn);
  else if (e.key === "l") toggleLock();
  else if (e.key === "f") viewer.frameAll();
  else if (e.key === "Escape" && viewer.getSection()) {
    setSection(null);
    setTool("orbit");
  }
  else if (e.key === "Escape" && (app.dataset.tool === "separate" || app.dataset.tool === "split")) setTool("orbit");
  else if (e.key === "Escape" && app.dataset.tool === "region") setTool("orbit");
  else if (e.key === "Escape" && measured.length) {
    measured = [];
    syncMeasure();
  } else if (e.key === "[" || e.key === "]") {
    radiusInput.stepUp(e.key === "]" ? 1 : -1);
    syncBrush();
  }
});

// ---- updates -----------------------------------------------------------------------------

const versionBtn = $<HTMLButtonElement>("#version");
let pendingUpdate: Update | null = null;

/** Looks for a newer release. Quiet mode only speaks up when there is one. */
async function checkForUpdates(quiet: boolean) {
  versionBtn.disabled = true;
  if (!quiet) bind("version", t("update.searching"));
  try {
    pendingUpdate = await findUpdate();
    versionBtn.classList.toggle("has-update", pendingUpdate !== null);
    if (pendingUpdate) {
      const u = pendingUpdate;
      toast(t("update.available", { v: u.version }), "ok", { label: t("update.install", { v: u.version }), run: () => void applyUpdate(u) }, true);
    } else if (!quiet) {
      toast(t("update.latest", { v: await currentVersion() }));
    }
  } catch (e) {
    if (!quiet) toast(t("update.failed", { detail: String(e) }), "error");
  } finally {
    versionBtn.disabled = false;
    bind("version", `v${await currentVersion()}`);
  }
}

async function applyUpdate(u: Update) {
  if (app.dataset.state === "ready") {
    const ok = await ask(t("update.confirm", { v: u.version }), {
      title: t("update.title"),
      kind: "info",
      okLabel: t("update.restart"),
      cancelLabel: t("update.later"),
    });
    if (!ok) return;
  }
  versionBtn.disabled = true;
  toast(t("update.downloading", { v: u.version }), "ok", undefined, true);
  try {
    await installUpdate(u, (f) =>
      bind("toast", f === null ? t("update.downloading", { v: u.version }) : t("update.progress", { v: u.version, pct: Math.round(f * 100) })));
  } catch (e) {
    versionBtn.disabled = false;
    toast(t("update.installFailed", { detail: String(e) }), "error");
  }
}

versionBtn.addEventListener("click", () => {
  if (pendingUpdate) void applyUpdate(pendingUpdate);
  else void checkForUpdates(false);
});

// ---- language ----------------------------------------------------------------------------

const langSelect = $<HTMLSelectElement>("#lang");
langSelect.replaceChildren(...LANGS.map((l) => Object.assign(new Option(l.name, l.code), { lang: l.code })));
langSelect.value = currentLang();
langSelect.addEventListener("change", () => setLang(langSelect.value as Lang));
const prefsDialog = $<HTMLDialogElement>("#prefs-dialog");
function openPrefs() {
  if (document.querySelector("dialog[open]")) return;
  langSelect.value = currentLang();
  prefsDialog.showModal();
}

// ---- menu bar ----------------------------------------------------------------------------

const ready = () => app.dataset.state === "ready";
const COMMANDS: Record<string, { run: () => void; enabled?: () => boolean }> = {
  open: { run: () => $("#choose").click(), enabled: () => state !== "converting" },
  save: { run: () => void saveProject(), enabled: ready },
  saveAs: { run: () => void saveProject(true), enabled: ready },
  export: { run: () => $("#export").click(), enabled: ready },
  printers: { run: () => openPrinterDialog() },
  filaments: { run: () => void openFilaments() },
  undo: { run: () => void undo(), enabled: () => ready() && Boolean(summary?.canUndo) },
  undoSize: { run: () => $("#size-undo").click(), enabled: () => ready() && Boolean(summary?.size.canUndo) },
  waste: { run: () => $("#open-waste").click(), enabled: ready },
  prefs: { run: openPrefs },
  updates: { run: () => versionBtn.click() },
  shortcuts: { run: () => toast(t("menu.shortcutList"), "ok", undefined, true) },
};
/** A recent project from the File menu. */
function recentCommand(cmd: string): string | null {
  const m = /^recent:(\d+)$/.exec(cmd);
  return m ? recents()[Number(m[1])] ?? null : null;
}
menubar($("#menubar"), {
  run: (cmd) => {
    const recent = recentCommand(cmd);
    if (recent) void openFile(recent);
    else COMMANDS[cmd]?.run();
  },
  enabled: (cmd) => (recentCommand(cmd) ? state !== "converting" : COMMANDS[cmd]?.enabled?.() ?? true),
});
renderRecents();

// Menu shortcuts work in any state and outside text fields.
window.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || document.querySelector("dialog[open]")) return;
  const key = e.key.toLowerCase();
  const cmd = key === "s" && e.shiftKey ? "saveAs" : { o: "open", s: "save", e: "export", ",": "prefs" }[key];
  if (!cmd || !(COMMANDS[cmd].enabled?.() ?? true)) return;
  e.preventDefault();
  COMMANDS[cmd].run();
});

/** Everything drawn from code, worded again. */
onLangChange(() => {
  syncCutDrawing();
  showCutDimensions();
  langSelect.value = currentLang();
  printerPicker.relabel(printerTexts());
  basePicker.relabel(baseTexts());
  if (printers) renderPrinterPick(printers.selected, printers.nozzleMm);
  if (printerDialog.open) {
    basePicker.setItems(baseItems());
    printerFormTitle();
    renderPrinterList();
    $("#pf-nozzles legend").textContent = t("printers.nozzles");
  }
  if (filamentsDialog.open) renderFilaments();
  slotPicker.relabel(slotPickerTexts());
  if (wasteDialog.open) {
    const keep = readWasteForm();
    fillMaterials();
    fillWasteForm(keep);
  }
  setState(state);
  setTool((app.dataset.tool as Tool) ?? "orbit");
  setExpanded(toolbar.dataset.expanded === "true");
  syncLock();
  syncOutputs();
  renderRecents();
  if (summary) render(summary);
  renderLegend(viewer.getAnalysis());
  separatePanel.update();
  connectPanel.update();
  splitPanel.update();
  regionPanel.update();
  syncBrush();
  if (toastEl.dataset.kind !== "error") hideToast();
});

// A notice shown inside a dialog goes back home when the dialog closes, still showing.
document.querySelectorAll("dialog").forEach((d) => d.addEventListener("close", () => {
  if (toastEl.parentElement !== d) return;
  const open = toastEl.matches(":popover-open");
  toastHome.append(toastEl);
  if (open) toastEl.showPopover();
}));

// A click outside a dialog's box closes it, like Esc. The press has to start
// outside too, so dragging a selection out of a field does not close it.
document.querySelectorAll("dialog").forEach((d) => {
  let fromOutside = false;
  const outside = (e: MouseEvent) => {
    const r = d.getBoundingClientRect();
    return e.target === d && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
  };
  d.addEventListener("pointerdown", (e) => (fromOutside = outside(e)));
  d.addEventListener("click", (e) => {
    if (fromOutside && outside(e)) d.close();
    fromOutside = false;
  });
});

const printability = setupPrintability({
  summary: () => summary,
  locate: (points, values, threshold) => viewer.setFindings(points.map(p => p.map(v => v / (summary?.size.previewScale ?? 1)) as Vec3), values, threshold),
  fix: (fix) => apply(() => api.fixMesh(fix)),
  orient: (deg) => apply(() => api.orientForPrint(deg)),
  rotate: (rotation) => apply(() => api.setRotation(rotation)),
  fitPlate: () => apply(() => api.fitToPlate()),
  resize: (mm) => apply(() => api.setSize(mm)),
  confirm: (message) => ask(message, { title: t("printability.title"), kind: "warning" }),
  error: e => toast(errText(e), "error"),
  report: (r) => {
    paReport = r;
    // A view painted from a report that no longer describes the model goes; the slope one stays.
    const mode = viewer.getAnalysis();
    if (!r && (mode === "thickness" || mode === "edges")) void showAnalysis("none");
    else if (r && mode !== "none") void showAnalysis(mode);
  },
  view: (code, points) => {
    const mode = VIEW_OF[code];
    if (mode) void showAnalysis(mode).then(() => viewer.frameOn(points.map(toPreview)));
    else viewer.frameOn(points.map(toPreview));
  },
});

// ---- start -------------------------------------------------------------------------------

applyStatic();
syncLock();
setState("empty");
let savedTab: Tab = "model";
try {
  const v = localStorage.getItem(TAB_KEY);
  if (v === "mesh") savedTab = v;
} catch {
  // The first panel.
}
selectTab(savedTab);
setTool("orbit");
void api.printers().then((p) => {
  printers = p;
  renderPrinterPick(p.selected, p.nozzleMm);
});
void api.prefs().then((p) => (prefs = p));
void api.filaments().then((f) => (filaments = f));
void currentVersion().then((v) => bind("version", `v${v}`));
// Check quietly once the window has settled; only a newer version is announced.
window.setTimeout(() => void checkForUpdates(true), 4000);
syncOutputs();
syncBrush();
void api.blenderStatus().then(async (path) => {
  if (!path) {
    $<HTMLButtonElement>("#find-blender").hidden = false;
    setState("error", { key: "error.blenderMissing", params: {} });
    return;
  }
  const file = await api.initialFile();
  if (file) await openFile(file);
});
