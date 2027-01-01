import { api, type SpectrumPlan } from "./api";
import { currentLang, t } from "./i18n";
import "./styles/spectrum.css";

export function spectrumPanel(
  inventory: () => Promise<void>,
  error: (e: unknown) => void,
  save: (plan: SpectrumPlan, valid: () => boolean) => Promise<void>,
) {
  const el = (id: string) => document.getElementById("sp-" + id)!;
  const panel = el("panel");
  const dialog = el("dialog") as HTMLDialogElement;
  const count = el("count") as HTMLSelectElement;
  const status = el("status");
  let plan: SpectrumPlan | null = null;
  let version = 0;
  let busy = false;

  function reset() {
    version++;
    plan = null;
    dialog.close();
    el("result").hidden = true;
    status.textContent = "";
  }

  function mode(on: boolean) {
    panel.hidden = !on;
    document.querySelector(".ams")!.classList.toggle("has-spectrum", on);
    el("standard").setAttribute("aria-pressed", String(!on));
    el("mode").setAttribute("aria-pressed", String(on));
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    const controls = panel.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button,select");
    controls.forEach(c => c.disabled = true);
    const previous = status.textContent;
    const start = version;
    status.textContent = t("sp.working");
    try {
      await action();
    } catch (e) {
      error(e);
    } finally {
      busy = false;
      controls.forEach(c => c.disabled = false);
      if (start === version && status.textContent === t("sp.working")) status.textContent = previous;
    }
  }

  function display(p: SpectrumPlan) {
    const name = (slot: number) => {
      const spool = p.physical[slot - 1];
      return currentLang() === "es" ? spool.nameEs : spool.nameEn;
    };
    el("spools").replaceChildren(...p.physical.map((f, i) => {
      const row = document.createElement("div");
      const swatch = document.createElement("i");
      swatch.style.backgroundColor = f.hex;
      row.append(swatch, (i + 1) + " · " + name(i + 1));
      row.title = f.brand + " " + f.kind + " " + f.hex;
      return row;
    }));
    el("recipe").textContent = "";
    el("mixes").replaceChildren(...p.mixtures.map((m, i) => {
      const b = document.createElement("button");
      b.style.backgroundColor = m.hex;
      b.title = name(m.a) + " " + (100 - m.percentB) + "% + " + name(m.b) + " " + m.percentB + "%";
      b.setAttribute("aria-label", b.title);
      b.onclick = () => {
        el("recipe").textContent = b.title;
        el("mixes").querySelectorAll("button").forEach(c => c.setAttribute("aria-pressed", String(c === b)));
      };
      b.setAttribute("aria-pressed", String(i === 0));
      if (!i) el("recipe").textContent = b.title;
      return b;
    }));
    status.textContent = p.mixtures.length ? t("sp.result", { n: p.mixtures.length }) : t("sp.none");
    el("result").hidden = false;
  }

  el("mode").onclick = () => mode(true);
  el("standard").onclick = () => mode(false);
  count.onchange = reset;
  el("stock").onclick = () => void inventory().catch(error);
  el("suggest").onclick = () => {
    if (busy) return;
    reset();
    const start = version;
    void run(async () => {
      const result = await api.suggestSpectrum(Number(count.value), 12);
      if (start !== version) return;
      plan = result;
      if (plan) display(plan);
      else status.textContent = t("sp.missing");
    });
  };

  el("compare").onclick = () => void run(async () => {
    const p = plan;
    if (!p) return;
    const rgb = new Uint8Array(await api.compareSpectrum(12, p));
    if (plan !== p || panel.hidden) return;
    const canvases = dialog.querySelectorAll("canvas");
    if (rgb.length !== 6 * canvases[0].width * canvases[0].height) throw new Error(t("error.noObjects"));
    let j = 0;
    canvases.forEach((canvas, i) => {
      const ctx = canvas.getContext("2d")!;
      const frame = ctx.createImageData(canvas.width, canvas.height);
      for (let k = 0; k < frame.data.length; k += 4) {
        for (let c = 0; c < 3; c++) frame.data[k+c] = rgb[j++];
        frame.data[k+3] = 255;
      }
      ctx.putImageData(frame, 0, 0);
      dialog.querySelectorAll("output")[i].value = "ΔE76 " + (i ? p.estimatedDeltaE : p.physicalDeltaE).toFixed(2);
    });
    dialog.showModal();
  });

  function exportPlan() {
    const p = plan;
    if (!p) {
      status.textContent = t("sp.need");
      el("suggest").focus();
      return;
    }
    dialog.close();
    void run(() => save(p, () => plan === p && !panel.hidden));
  }
  el("export").onclick = el("accept").onclick = exportPlan;
  return { reset, active: () => !panel.hidden, exportPlan };
}
