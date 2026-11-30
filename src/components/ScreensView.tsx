import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isBuiltinPack } from "../screens/builtin";
import { toPickerHex } from "../screens/color";
import { KIND_LABELS, blankPack, newLayer, slugify, uniqueId } from "../screens/defaults";
import {
  deletePack,
  duplicatePack,
  getAssignments,
  getPack,
  listPacks,
  packFileName,
  savePack,
  setAssignment,
  type Assignments,
  type PackSummary,
} from "../screens/store";
import {
  LAYER_KINDS,
  SCREEN_H,
  SCREEN_W,
  isAnimated,
  type FootswitchState,
  type Layer,
  type LayerKind,
  type ScreenPack,
} from "../screens/types";
import { LIMITS, parsePackText, validatePack } from "../screens/validate";
import { LayerEditor } from "./LayerEditor";
import { ScreenPreview, type PreviewAudio } from "./ScreenPreview";

interface Props {
  open: boolean;
  onClose: () => void;
  pedalboard: string;
  pedalboardBundle: string | null;
  snapshot: string;
  footswitches: FootswitchState[];
  liveAvailable: boolean;
}

type Tab = "layers" | "pack" | "pedal";

const PALETTE_KEYS = [
  ["background", "Background"],
  ["text", "Text"],
  ["accent", "Accent"],
  ["tileOn", "Effect on"],
  ["tileOff", "Effect off"],
] as const;

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Any photo → a 320×240 JPEG, cropped to fill the screen (keeps packs small). */
async function fitToScreen(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = SCREEN_W;
    canvas.height = SCREEN_H;
    const ctx = canvas.getContext("2d")!;
    const s = Math.max(SCREEN_W / img.naturalWidth, SCREEN_H / img.naturalHeight);
    const w = img.naturalWidth * s;
    const h = img.naturalHeight * s;
    ctx.drawImage(img, (SCREEN_W - w) / 2, (SCREEN_H - h) / 2, w, h);
    return canvas.toDataURL("image/jpeg", 0.88);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/** Full-screen library + editor for LCD screen packs. */
export function ScreensView({
  open,
  onClose,
  pedalboard,
  pedalboardBundle,
  snapshot,
  footswitches,
  liveAvailable,
}: Props) {
  const [packs, setPacks] = useState<PackSummary[]>([]);
  const [pack, setPack] = useState<ScreenPack | null>(null);
  const [lastValid, setLastValid] = useState<ScreenPack | null>(null);
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState<Tab>("layers");
  const [selectedLayer, setSelectedLayer] = useState<string | null>(null);
  const [audio, setAudio] = useState<PreviewAudio>(liveAvailable ? "live" : "sim");
  const [playing, setPlaying] = useState(true);
  const [errors, setErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [assignments, setAssignments] = useState<Assignments>({ default: null, pedalboards: {} });
  const [addKind, setAddKind] = useState<LayerKind>("text");
  const importRef = useRef<HTMLInputElement>(null);
  const assetRef = useRef<HTMLInputElement>(null);
  const bgRef = useRef<HTMLInputElement>(null);

  const allIds = useMemo(() => packs.map((p) => p.id), [packs]);
  const builtin = pack ? isBuiltinPack(pack.id) : false;

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((n) => (n === msg ? null : n)), 2500);
  };

  const refresh = useCallback(async () => {
    const [list, a] = await Promise.all([listPacks(), getAssignments()]);
    setPacks(list);
    setAssignments(a);
    return list;
  }, []);

  const openPack = useCallback(async (id: string) => {
    const p = await getPack(id);
    if (!p) {
      setErrors([`Couldn't load "${id}".`]);
      return;
    }
    setPack(p);
    setLastValid(p);
    setDirty(false);
    setErrors([]);
    setSelectedLayer(null);
  }, []);

  useEffect(() => {
    if (!open) return;
    void (async () => {
      const list = await refresh();
      const a = await getAssignments();
      const preferred =
        (pedalboardBundle && a.pedalboards[pedalboardBundle]) || a.default || list[0]?.id || null;
      if (preferred && !pack) await openPack(preferred);
    })();
  }, [open]);

  useEffect(() => {
    if (!liveAvailable && audio === "live") setAudio("sim");
  }, [liveAvailable, audio]);

  /** Every edit goes through here: keep the last valid version for the preview. */
  const update = (next: ScreenPack) => {
    setPack(next);
    setDirty(true);
    const v = validatePack(next);
    if (v.ok) {
      setLastValid(next);
      setErrors([]);
    } else {
      setErrors(v.errors);
    }
  };

  const updateLayer = (layer: Layer) => {
    if (!pack) return;
    update({ ...pack, layers: pack.layers.map((l) => (l.id === layer.id ? layer : l)) });
  };

  const moveLayerTo = (id: string, x: number, y: number) => {
    if (!pack) return;
    update({ ...pack, layers: pack.layers.map((l) => (l.id === id ? { ...l, x, y } : l)) });
  };

  const confirmDiscard = () => !dirty || window.confirm("Discard unsaved changes to this screen?");

  const onSelectPack = async (id: string) => {
    if (!confirmDiscard()) return;
    await openPack(id);
  };

  const onNew = () => {
    if (!confirmDiscard()) return;
    const p = blankPack(allIds);
    setPack(p);
    setLastValid(p);
    setDirty(true);
    setErrors([]);
    setSelectedLayer(null);
    setTab("pack");
  };

  const onDuplicate = () => {
    if (!pack) return;
    const copy = duplicatePack(pack, allIds);
    setPack(copy);
    setLastValid(copy);
    setDirty(true);
    flash(`Editing a copy: ${copy.name}`);
  };

  const onSave = async () => {
    if (!pack) return;
    const toSave = builtin ? duplicatePack(pack, allIds) : pack;
    const res = await savePack(toSave);
    if (!res.ok) {
      setErrors(res.errors);
      return;
    }
    await refresh();
    setPack(toSave);
    setLastValid(toSave);
    setDirty(false);
    setErrors([]);
    flash(builtin ? `Saved as ${toSave.name}` : "Saved");
  };

  const onDelete = async () => {
    if (!pack || builtin) return;
    if (!window.confirm(`Delete "${pack.name}"? This can't be undone.`)) return;
    const res = await deletePack(pack.id);
    if (!res.ok) {
      setErrors(res.errors);
      return;
    }
    const list = await refresh();
    setDirty(false);
    if (list[0]) await openPack(list[0].id);
    flash("Deleted");
  };

  const onExport = () => {
    if (!pack) return;
    const v = validatePack(pack);
    if (!v.ok) {
      setErrors(v.errors);
      return;
    }
    download(packFileName(pack), JSON.stringify(pack, null, 2));
  };

  const onImportFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > LIMITS.maxPackChars) {
      setErrors([`${file.name} is too large for a screen pack.`]);
      return;
    }
    const v = parsePackText(await file.text());
    if (!v.ok) {
      setErrors([`${file.name}:`, ...v.errors]);
      return;
    }
    const incoming = v.pack;
    if (allIds.includes(incoming.id)) incoming.id = uniqueId(`${incoming.id.slice(0, 30)}-import`, allIds);
    const res = await savePack(incoming);
    if (!res.ok) {
      setErrors(res.errors);
      return;
    }
    await refresh();
    await openPack(incoming.id);
    flash(`Imported ${incoming.name}`);
  };

  const onAddAsset = async (file: File | undefined) => {
    if (!pack || !file) return;
    if (!/^image\/(png|jpeg|gif)$/.test(file.type)) {
      setErrors(["Images must be PNG, JPEG or GIF."]);
      return;
    }
    const dataUrl = await readFileAsDataUrl(file);
    if (dataUrl.length > LIMITS.maxAssetChars) {
      setErrors([`${file.name} is too large (max about 1 MB). Resize it to 320×240 or smaller.`]);
      return;
    }
    const assets = { ...(pack.assets ?? {}) };
    const key = uniqueId(file.name.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 30) || "image", Object.keys(assets));
    assets[key] = dataUrl;
    update({ ...pack, assets });
  };

  /** Make `key` the full-screen bottom layer (reusing an existing background layer). */
  const withBackground = (p: ScreenPack, key: string): ScreenPack => {
    const existing = p.layers.find((l) => l.kind === "image" && l.id.startsWith("background"));
    if (existing) {
      return { ...p, layers: p.layers.map((l) => (l === existing ? { ...l, asset: key } : l)) };
    }
    const layer: Layer = {
      id: uniqueId("background", p.layers.map((l) => l.id)),
      label: "Background image",
      kind: "image",
      x: 0,
      y: 0,
      w: SCREEN_W,
      h: SCREEN_H,
      asset: key,
    };
    return { ...p, layers: [layer, ...p.layers] };
  };

  const onBackgroundFile = async (file: File | undefined) => {
    if (!pack || !file) return;
    if (!file.type.startsWith("image/")) {
      setErrors(["Pick an image file."]);
      return;
    }
    let dataUrl: string;
    try {
      dataUrl = await fitToScreen(file);
    } catch {
      setErrors([`Couldn't read ${file.name} as an image.`]);
      return;
    }
    const assets = { ...(pack.assets ?? {}) };
    const key = uniqueId("background", Object.keys(assets));
    assets[key] = dataUrl;
    update(withBackground({ ...pack, assets }, key));
    flash("Background image set");
  };

  const removeAsset = (key: string) => {
    if (!pack) return;
    if (pack.layers.some((l) => l.kind === "image" && l.asset === key)) {
      setErrors([`"${key}" is used by an image layer — remove that layer first.`]);
      return;
    }
    const assets = { ...(pack.assets ?? {}) };
    delete assets[key];
    update({ ...pack, assets: Object.keys(assets).length ? assets : undefined });
  };

  const addLayer = () => {
    if (!pack) return;
    if (pack.layers.length >= LIMITS.maxLayers) return;
    const l = newLayer(addKind, pack.layers.map((x) => x.id), Object.keys(pack.assets ?? {}));
    update({ ...pack, layers: [...pack.layers, l] });
    setSelectedLayer(l.id);
  };

  const moveLayer = (id: string, dir: -1 | 1) => {
    if (!pack) return;
    const i = pack.layers.findIndex((l) => l.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= pack.layers.length) return;
    const layers = [...pack.layers];
    [layers[i], layers[j]] = [layers[j], layers[i]];
    update({ ...pack, layers });
  };

  const removeLayer = (id: string) => {
    if (!pack) return;
    update({ ...pack, layers: pack.layers.filter((l) => l.id !== id) });
    if (selectedLayer === id) setSelectedLayer(null);
  };

  const toggleLayer = (id: string) => {
    if (!pack) return;
    update({ ...pack, layers: pack.layers.map((l) => (l.id === id ? { ...l, visible: l.visible === false } : l)) });
  };

  const assign = async (board: string | null, id: string | null) => {
    const res = await setAssignment(board, id);
    if (!res.ok) {
      setErrors(res.errors);
      return;
    }
    setAssignments(await getAssignments());
    flash("Assignment saved");
  };

  if (!open) return null;

  const current = pack;
  const layer = current?.layers.find((l) => l.id === selectedLayer) ?? null;
  const boardPack = pedalboardBundle ? assignments.pedalboards[pedalboardBundle] ?? null : null;

  return (
    <div className="screens-view" role="dialog" aria-modal="true" aria-label="Custom screens">
      <header className="screens-topbar">
        <button
          type="button"
          className="icon-btn"
          aria-label="Close screens"
          onClick={() => {
            if (confirmDiscard()) onClose();
          }}
        >
          ←
        </button>
        <strong>Screens</strong>
        <select
          className="screens-pack-select"
          aria-label="Screen pack"
          value={current?.id ?? ""}
          onChange={(e) => void onSelectPack(e.target.value)}
        >
          {current && !allIds.includes(current.id) && <option value={current.id}>{current.name} (unsaved)</option>}
          {packs.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.builtin ? " · built-in" : ""}
            </option>
          ))}
        </select>
        <button type="button" className="btn-primary btn-small" disabled={!current || !dirty || errors.length > 0} onClick={() => void onSave()}>
          {builtin ? "Save copy" : "Save"}
        </button>
      </header>

      <div className="screens-toolbar">
        <button type="button" className="btn-ghost btn-small" onClick={onNew}>
          New
        </button>
        <button type="button" className="btn-ghost btn-small" disabled={!current} onClick={onDuplicate}>
          Duplicate
        </button>
        <button type="button" className="btn-ghost btn-small" onClick={() => importRef.current?.click()}>
          Import
        </button>
        <button type="button" className="btn-ghost btn-small" disabled={!current} onClick={onExport}>
          Export
        </button>
        <button type="button" className="btn-ghost btn-small danger-text" disabled={!current || builtin} onClick={() => void onDelete()}>
          Delete
        </button>
        <input
          ref={importRef}
          type="file"
          accept=".json,.pspack,application/json"
          hidden
          onChange={(e) => {
            void onImportFile(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </div>

      {notice && (
        <p className="screens-notice" role="status">
          {notice}
        </p>
      )}
      {errors.length > 0 && (
        <div className="screens-errors" role="alert">
          <strong>Fix before saving:</strong>
          <ul>
            {errors.slice(0, 8).map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
          {errors.length > 8 && <p>…and {errors.length - 8} more</p>}
        </div>
      )}

      {current && lastValid && (
        <div className="screens-body">
          <section className="screens-preview-col">
            <div className="screen-frame">
              <ScreenPreview
                pack={lastValid}
                audio={audio}
                playing={playing}
                pedalboard={pedalboard}
                snapshot={snapshot}
                footswitches={footswitches}
                selectedLayerId={selectedLayer}
                onSelectLayer={(id) => {
                  setSelectedLayer(id);
                  if (id) setTab("layers");
                }}
                onMoveLayer={moveLayerTo}
              />
            </div>
            {!isAnimated(lastValid) ? (
              <p className="runtime-mode-hint">
                <strong>Static screen</strong> — drawn when the pedalboard, snapshot or footswitches change, otherwise left
                alone, so it adds no noise. Animation and audio links are ignored.
              </p>
            ) : (
            <div className="preview-controls">
              <button type="button" className="btn-ghost btn-small" onClick={() => setPlaying((p) => !p)}>
                {playing ? "Pause" : "Play"}
              </button>
              <div className="seg" role="group" aria-label="Preview audio">
                {(
                  [
                    ["live", "Live input"],
                    ["sim", "Simulated"],
                    ["silent", "Silent"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`seg-btn ${audio === id ? "active" : ""}`}
                    aria-pressed={audio === id}
                    disabled={id === "live" && !liveAvailable}
                    onClick={() => setAudio(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            )}
            <p className="runtime-mode-hint">
              Shown at the pedal LCD's 320×240. Tap an element to select it, drag to move it.
              {builtin && " Built-in screens are read-only — edits save as a copy."}
            </p>
          </section>

          <section className="screens-edit-col">
            <div className="seg tabs" role="tablist">
              {(
                [
                  ["layers", "Layers"],
                  ["pack", "Screen"],
                  ["pedal", "Pedal"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  className={`seg-btn ${tab === id ? "active" : ""}`}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>

            {tab === "layers" && (
              <div className="tab-panel">
                <ol className="layer-list">
                  {[...current.layers].reverse().map((l) => (
                    <li key={l.id} className={l.id === selectedLayer ? "selected" : ""}>
                      <button type="button" className="layer-name" onClick={() => setSelectedLayer(l.id === selectedLayer ? null : l.id)}>
                        <span>{l.label || l.id}</span>
                        <small>{KIND_LABELS[l.kind]}</small>
                      </button>
                      <button type="button" className="icon-btn" aria-label={l.visible === false ? "Show layer" : "Hide layer"} onClick={() => toggleLayer(l.id)}>
                        {l.visible === false ? "◌" : "●"}
                      </button>
                      <button type="button" className="icon-btn" aria-label="Bring forward" onClick={() => moveLayer(l.id, 1)}>
                        ↑
                      </button>
                      <button type="button" className="icon-btn" aria-label="Send backward" onClick={() => moveLayer(l.id, -1)}>
                        ↓
                      </button>
                      <button type="button" className="icon-btn" aria-label="Delete layer" onClick={() => removeLayer(l.id)}>
                        ✕
                      </button>
                    </li>
                  ))}
                </ol>
                <div className="add-layer">
                  <select aria-label="New layer type" value={addKind} onChange={(e) => setAddKind(e.target.value as LayerKind)}>
                    {LAYER_KINDS.map((k) => (
                      <option key={k} value={k} disabled={k === "image" && !Object.keys(current.assets ?? {}).length}>
                        {KIND_LABELS[k]}
                        {k === "image" && !Object.keys(current.assets ?? {}).length ? " (add an image first)" : ""}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="btn-ghost btn-small" onClick={addLayer} disabled={current.layers.length >= LIMITS.maxLayers}>
                    + Add layer
                  </button>
                </div>
                {layer ? (
                  <LayerEditor
                    layer={layer}
                    assetKeys={Object.keys(current.assets ?? {})}
                    animated={isAnimated(current)}
                    onChange={updateLayer}
                  />
                ) : (
                  <p className="runtime-mode-hint">Select a layer to edit it. The top of the list is drawn on top.</p>
                )}
              </div>
            )}

            {tab === "pack" && (
              <div className="tab-panel field-grid">
                <div className="field">
                  <label htmlFor="pack-name">Name</label>
                  <input
                    id="pack-name"
                    type="text"
                    maxLength={60}
                    value={current.name}
                    onChange={(e) => {
                      const name = e.target.value;
                      const fresh = !allIds.includes(current.id) && !builtin;
                      update({ ...current, name, id: fresh ? uniqueId(slugify(name), allIds) : current.id });
                    }}
                  />
                </div>
                <div className="field">
                  <label>File id</label>
                  <code className="pack-id">{current.id}</code>
                </div>
                <div className="field">
                  <label htmlFor="pack-author">Author</label>
                  <input id="pack-author" type="text" maxLength={80} value={current.author ?? ""} onChange={(e) => update({ ...current, author: e.target.value || undefined })} />
                </div>
                <div className="field field-wide">
                  <label htmlFor="pack-desc">Description</label>
                  <input id="pack-desc" type="text" maxLength={280} value={current.description ?? ""} onChange={(e) => update({ ...current, description: e.target.value || undefined })} />
                </div>
                <div className="field field-wide">
                  <label>On the pedal</label>
                  <div className="seg" role="group" aria-label="Motion">
                    <button
                      type="button"
                      className={`seg-btn ${!isAnimated(current) ? "active" : ""}`}
                      aria-pressed={!isAnimated(current)}
                      onClick={() => update({ ...current, motion: "static" })}
                    >
                      Static (recommended)
                    </button>
                    <button
                      type="button"
                      className={`seg-btn ${isAnimated(current) ? "active" : ""}`}
                      aria-pressed={isAnimated(current)}
                      onClick={() => update({ ...current, motion: "animated", fps: current.fps ?? 15 })}
                    >
                      Animated
                    </button>
                  </div>
                  {isAnimated(current) ? (
                    <div className="screens-warning" role="note">
                      <strong>Audible on high-gain pedalboards.</strong> Every LCD update makes a faint tick that high
                      gain amplifies; animation turns it into a buzz at roughly the frame rate. Fine for synths, clean
                      tones, practice or between songs.
                    </div>
                  ) : (
                    <p className="runtime-mode-hint">Drawn once per pedalboard, snapshot or footswitch change — no extra noise.</p>
                  )}
                </div>
                {isAnimated(current) && (
                  <div className="field">
                    <label htmlFor="pack-fps">Frame rate on pedal (5–30)</label>
                    <input id="pack-fps" type="number" min={5} max={30} value={current.fps ?? 15} onChange={(e) => update({ ...current, fps: Number(e.target.value) })} />
                  </div>
                )}
                <div className="field">
                  <label htmlFor="pack-bg">Background colour</label>
                  <input id="pack-bg" type="color" value={toPickerHex(current.background)} onChange={(e) => update({ ...current, background: e.target.value })} />
                </div>
                <div className="field field-wide">
                  <label>Background image</label>
                  <button type="button" className="btn-ghost btn-small" disabled={Object.keys(current.assets ?? {}).length >= LIMITS.maxAssets} onClick={() => bgRef.current?.click()}>
                    {current.layers.some((l) => l.kind === "image" && l.id.startsWith("background")) ? "Replace background image…" : "Choose background image…"}
                  </button>
                  <p className="runtime-mode-hint">Any photo works — it's cropped to fill 320×240.</p>
                  <input
                    ref={bgRef}
                    type="file"
                    accept="image/*"
                    hidden
                    onChange={(e) => {
                      void onBackgroundFile(e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />
                </div>
                <div className="field field-wide">
                  <label>All images in this screen</label>
                  <ul className="asset-list">
                    {Object.entries(current.assets ?? {}).map(([k, src]) => (
                      <li key={k}>
                        <img src={src} alt="" />
                        <span>{k}</span>
                        <button type="button" className="btn-ghost btn-small" onClick={() => update(withBackground(current, k))}>
                          Use as background
                        </button>
                        <button type="button" className="icon-btn" aria-label={`Remove ${k}`} onClick={() => removeAsset(k)}>
                          ✕
                        </button>
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    className="btn-ghost btn-small"
                    disabled={Object.keys(current.assets ?? {}).length >= LIMITS.maxAssets}
                    onClick={() => assetRef.current?.click()}
                  >
                    + Add image (PNG/JPEG/GIF, sprite sheets left→right)
                  </button>
                  <input
                    ref={assetRef}
                    type="file"
                    accept="image/png,image/jpeg,image/gif"
                    hidden
                    onChange={(e) => {
                      void onAddAsset(e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />
                </div>
              </div>
            )}

            {tab === "pedal" && (
              <div className="tab-panel">
                <div className="field">
                  <label>This pedalboard ({pedalboard})</label>
                  <p className="runtime-mode-hint">
                    {boardPack ? `Uses “${packs.find((p) => p.id === boardPack)?.name ?? boardPack}”.` : "Uses the default screen."}
                  </p>
                  <div className="qa-actions">
                    <button
                      type="button"
                      className="btn-primary btn-small"
                      disabled={!pedalboardBundle || dirty || !allIds.includes(current.id)}
                      onClick={() => void assign(pedalboardBundle, current.id)}
                    >
                      Use this screen here
                    </button>
                    <button type="button" className="btn-ghost btn-small" disabled={!pedalboardBundle || !boardPack} onClick={() => void assign(pedalboardBundle, null)}>
                      Clear
                    </button>
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="default-screen">Default screen (all other pedalboards)</label>
                  <select id="default-screen" value={assignments.default ?? ""} onChange={(e) => void assign(null, e.target.value || null)}>
                    <option value="">None — normal pi-Stomp screen</option>
                    {packs.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                {dirty && <p className="runtime-mode-hint">Save the screen before assigning it.</p>}

                <fieldset className="editor-group">
                  <legend>pi-Stomp interface colours</legend>
                  <p className="runtime-mode-hint">
                    Restyles the pedal's normal menus while this screen's pedalboard is loaded. Applied once the pedal side
                    ships (Phase 3).
                  </p>
                  <div className="field-grid">
                    {PALETTE_KEYS.map(([k, label]) => {
                      const v = current.style?.palette?.[k];
                      return (
                        <div className="field" key={k}>
                          <label className="check-inline">
                            <input
                              type="checkbox"
                              checked={!!v}
                              onChange={(e) => {
                                const palette = { ...(current.style?.palette ?? {}) };
                                if (e.target.checked) palette[k] = "#ffffff";
                                else delete palette[k];
                                update({ ...current, style: { ...current.style, palette } });
                              }}
                            />
                            {label}
                          </label>
                          {v && (
                            <input
                              type="color"
                              aria-label={label}
                              value={toPickerHex(v)}
                              onChange={(e) =>
                                update({ ...current, style: { ...current.style, palette: { ...current.style?.palette, [k]: e.target.value } } })
                              }
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                </fieldset>

                <p className="runtime-mode-hint">
                  Coming next: showing screens on the pedal's LCD (stage mode + per-pedalboard). Assignments you make now are
                  stored on the Pi and picked up then.
                </p>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
