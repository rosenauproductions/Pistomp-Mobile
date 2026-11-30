import { fromPicker, toPickerHex } from "../screens/color";
import type { Animation, Binding, Layer, LayerKind } from "../screens/types";

type FieldType = "number" | "color" | "optcolor" | "text" | "select" | "bool";

interface Field {
  key: string;
  label: string;
  type: FieldType;
  min?: number;
  max?: number;
  step?: number;
  options?: { value: string; label: string }[];
  placeholder?: string;
}

const num = (key: string, label: string, min: number, max: number, step = 1): Field => ({
  key,
  label,
  type: "number",
  min,
  max,
  step,
});

const KIND_FIELDS: Record<LayerKind, Field[]> = {
  rect: [
    num("w", "Width", 1, 640),
    num("h", "Height", 1, 480),
    num("radius", "Corner radius", 0, 120),
    { key: "fill", label: "Fill", type: "optcolor" },
    { key: "stroke", label: "Outline", type: "optcolor" },
    num("strokeWidth", "Outline width", 0, 20),
  ],
  ring: [
    num("r", "Radius", 1, 400),
    num("width", "Thickness", 1, 200),
    { key: "color", label: "Colour", type: "color" },
    num("segments", "Segments (0 = solid)", 0, 120),
    num("gap", "Segment gap", 0, 0.9, 0.05),
    { key: "dimColor", label: "Dim segment colour", type: "optcolor" },
  ],
  core: [
    num("r", "Radius", 1, 400),
    { key: "color", label: "Centre colour", type: "color" },
    { key: "edge", label: "Edge colour", type: "color" },
  ],
  text: [
    { key: "text", label: "Text ({pedalboard} {snapshot} {bpm} {in%} {out%})", type: "text" },
    num("size", "Size", 6, 96),
    { key: "color", label: "Colour", type: "color" },
    {
      key: "align",
      label: "Align",
      type: "select",
      options: [
        { value: "left", label: "Left" },
        { value: "center", label: "Centre" },
        { value: "right", label: "Right" },
      ],
    },
    { key: "bold", label: "Bold", type: "bool" },
    { key: "mono", label: "Monospace", type: "bool" },
  ],
  meter: [
    num("w", "Width", 2, 320),
    num("h", "Height", 2, 240),
    {
      key: "source",
      label: "Shows",
      type: "select",
      options: [
        { value: "in", label: "Input level" },
        { value: "out", label: "Output level" },
      ],
    },
    num("segments", "Segments", 1, 64),
    { key: "color", label: "Colour", type: "color" },
    { key: "peakColor", label: "Peak colour", type: "optcolor" },
    { key: "offColor", label: "Off colour", type: "optcolor" },
  ],
  arcs: [
    num("r0", "Inner radius", 0, 400),
    num("r1", "Outer radius", 1, 400),
    { key: "color", label: "Colour", type: "color" },
    num("density", "Bolts per second", 0, 60),
  ],
  image: [
    num("w", "Width", 1, 640),
    num("h", "Height", 1, 480),
    num("frames", "Sprite frames", 1, 64),
    num("fps", "Sprite fps", 1, 30),
  ],
  footswitches: [
    num("w", "Width", 10, 640),
    num("h", "Height", 8, 240),
    { key: "onColor", label: "On colour", type: "color" },
    { key: "offColor", label: "Off colour", type: "color" },
    { key: "textColor", label: "Label colour", type: "optcolor" },
  ],
};

const COMMON: Field[] = [
  { key: "label", label: "Name in editor", type: "text" },
  num("x", "X", -320, 640),
  num("y", "Y", -320, 640),
  { ...num("opacity", "Opacity", 0, 1, 0.05), placeholder: "1" },
];

interface ColorInputProps {
  value: string | undefined;
  onChange: (v: string) => void;
  label: string;
}

function ColorInput({ value, onChange, label }: ColorInputProps) {
  return (
    <span className="color-input">
      <input
        type="color"
        aria-label={`${label} picker`}
        value={toPickerHex(value)}
        onChange={(e) => onChange(fromPicker(e.target.value, value))}
      />
      <input
        type="text"
        aria-label={label}
        value={value ?? ""}
        spellCheck={false}
        maxLength={9}
        onChange={(e) => onChange(e.target.value.trim())}
      />
    </span>
  );
}

interface Props {
  layer: Layer;
  assetKeys: string[];
  /** Animation and audio links only apply to animated screens. */
  animated: boolean;
  onChange: (layer: Layer) => void;
}

const BIND_TARGET_LABELS: Record<Binding["target"], string> = {
  scale: "Size",
  opacity: "Opacity",
  glow: "Glow",
  speed: "Animation speed",
  value: "Fill amount",
  density: "Arc rate",
};

export function LayerEditor({ layer, assetKeys, animated, onChange }: Props) {
  const rec = layer as unknown as Record<string, unknown>;

  const set = (key: string, value: unknown) => {
    const next = { ...rec };
    if (value === undefined || value === "") delete next[key];
    else next[key] = value;
    onChange(next as unknown as Layer);
  };

  const renderField = (f: Field) => {
    const v = rec[f.key];
    const id = `layer-${layer.id}-${f.key}`;
    let input;
    switch (f.type) {
      case "number":
        input = (
          <input
            id={id}
            type="number"
            inputMode="decimal"
            min={f.min}
            max={f.max}
            step={f.step}
            placeholder={f.placeholder}
            value={typeof v === "number" ? v : ""}
            onChange={(e) => set(f.key, e.target.value === "" ? undefined : Number(e.target.value))}
          />
        );
        break;
      case "color":
        input = <ColorInput label={f.label} value={v as string} onChange={(c) => set(f.key, c)} />;
        break;
      case "optcolor":
        input = (
          <span className="optcolor">
            <label className="check-inline">
              <input
                type="checkbox"
                checked={typeof v === "string"}
                onChange={(e) => set(f.key, e.target.checked ? "#ffffff" : undefined)}
              />
              Use
            </label>
            {typeof v === "string" && <ColorInput label={f.label} value={v} onChange={(c) => set(f.key, c)} />}
          </span>
        );
        break;
      case "text":
        input = (
          <input id={id} type="text" value={(v as string) ?? ""} maxLength={120} onChange={(e) => set(f.key, e.target.value)} />
        );
        break;
      case "select":
        input = (
          <select id={id} value={(v as string) ?? f.options?.[0]?.value} onChange={(e) => set(f.key, e.target.value)}>
            {f.options?.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        );
        break;
      case "bool":
        input = (
          <input id={id} type="checkbox" checked={v === true} onChange={(e) => set(f.key, e.target.checked || undefined)} />
        );
        break;
    }
    return (
      <div className={`field field-${f.type}`} key={f.key}>
        <label htmlFor={id}>{f.label}</label>
        {input}
      </div>
    );
  };

  const anims = layer.animate ?? [];
  const binds = layer.bind ?? [];
  const setAnims = (a: Animation[]) => set("animate", a.length ? a : undefined);
  const setBinds = (b: Binding[]) => set("bind", b.length ? b : undefined);

  return (
    <div className="layer-editor">
      <div className="field-grid">
        {COMMON.map(renderField)}
        {layer.kind === "image" && (
          <div className="field">
            <label htmlFor={`layer-${layer.id}-asset`}>Image</label>
            <select id={`layer-${layer.id}-asset`} value={layer.asset} onChange={(e) => set("asset", e.target.value)}>
              {!assetKeys.includes(layer.asset) && <option value={layer.asset}>(missing) {layer.asset}</option>}
              {assetKeys.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </div>
        )}
        {KIND_FIELDS[layer.kind].map(renderField)}
      </div>

      <fieldset className="editor-group">
        <legend>Glow</legend>
        <label className="check-inline">
          <input
            type="checkbox"
            checked={!!layer.glow}
            onChange={(e) => set("glow", e.target.checked ? { color: "#ffffff", radius: 8 } : undefined)}
          />
          Glow
        </label>
        {layer.glow && (
          <div className="field-grid">
            <div className="field">
              <label>Glow colour</label>
              <ColorInput label="Glow colour" value={layer.glow.color} onChange={(c) => set("glow", { ...layer.glow!, color: c })} />
            </div>
            <div className="field">
              <label htmlFor={`glow-${layer.id}`}>Glow size</label>
              <input
                id={`glow-${layer.id}`}
                type="number"
                min={0}
                max={24}
                value={layer.glow.radius}
                onChange={(e) => set("glow", { ...layer.glow!, radius: Number(e.target.value) })}
              />
            </div>
          </div>
        )}
      </fieldset>

      <fieldset className="editor-group">
        <legend>Animation</legend>
        {!animated && <p className="runtime-mode-hint">Only used when the screen is set to Animated (Screen tab).</p>}
        {anims.map((a, i) => (
          <div className="row-edit" key={i}>
            <select
              aria-label="Animation type"
              value={a.type}
              onChange={(e) => setAnims(anims.map((x, j) => (j === i ? { ...x, type: e.target.value as Animation["type"] } : x)))}
            >
              <option value="spin">Spin (°/s)</option>
              <option value="pulse">Pulse (per s)</option>
              <option value="blink">Blink (per s)</option>
            </select>
            <input
              aria-label="Speed"
              type="number"
              step={a.type === "spin" ? 5 : 0.1}
              value={a.speed}
              onChange={(e) => setAnims(anims.map((x, j) => (j === i ? { ...x, speed: Number(e.target.value) } : x)))}
            />
            {a.type !== "spin" && (
              <input
                aria-label={a.type === "pulse" ? "Pulse amount" : "On fraction"}
                type="number"
                step={0.05}
                min={0}
                max={1}
                value={a.amount ?? (a.type === "pulse" ? 0.1 : 0.5)}
                onChange={(e) => setAnims(anims.map((x, j) => (j === i ? { ...x, amount: Number(e.target.value) } : x)))}
              />
            )}
            <button type="button" className="icon-btn" aria-label="Remove animation" onClick={() => setAnims(anims.filter((_, j) => j !== i))}>
              ✕
            </button>
          </div>
        ))}
        {anims.length < 4 && (
          <button type="button" className="btn-ghost btn-small" onClick={() => setAnims([...anims, { type: "spin", speed: 30 }])}>
            + Animation
          </button>
        )}
      </fieldset>

      <fieldset className="editor-group">
        <legend>Reacts to audio</legend>
        {!animated && <p className="runtime-mode-hint">Only used when the screen is set to Animated (Screen tab).</p>}
        {binds.map((b, i) => (
          <div className="row-edit" key={i}>
            <select
              aria-label="Audio source"
              value={b.source}
              onChange={(e) => setBinds(binds.map((x, j) => (j === i ? { ...x, source: e.target.value as Binding["source"] } : x)))}
            >
              <option value="in">Input level</option>
              <option value="out">Output level</option>
              <option value="onset">Pick attack</option>
            </select>
            <span className="row-edit-arrow">→</span>
            <select
              aria-label="Drives"
              value={b.target}
              onChange={(e) => setBinds(binds.map((x, j) => (j === i ? { ...x, target: e.target.value as Binding["target"] } : x)))}
            >
              {Object.entries(BIND_TARGET_LABELS).map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
            <input
              aria-label="Amount"
              type="number"
              step={0.1}
              min={0}
              max={4}
              value={b.amount}
              onChange={(e) => setBinds(binds.map((x, j) => (j === i ? { ...x, amount: Number(e.target.value) } : x)))}
            />
            <button type="button" className="icon-btn" aria-label="Remove audio link" onClick={() => setBinds(binds.filter((_, j) => j !== i))}>
              ✕
            </button>
          </div>
        ))}
        {binds.length < 4 && (
          <button
            type="button"
            className="btn-ghost btn-small"
            onClick={() => setBinds([...binds, { source: "in", target: "scale", amount: 1 }])}
          >
            + Audio link
          </button>
        )}
      </fieldset>
    </div>
  );
}
