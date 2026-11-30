import { useEffect, useState } from "react";
import { EffectGrid } from "./components/EffectGrid";
import { EffectSettingsSheet } from "./components/EffectSettingsSheet";
import { GlobalControls } from "./components/GlobalControls";
import { Header } from "./components/Header";
import { PedalboardSheet } from "./components/PedalboardSheet";
import { SettingsSheet } from "./components/SettingsSheet";
import { ScreensView } from "./components/ScreensView";
import { SnapshotBar, snapshotCount } from "./components/SnapshotBar";
import { ConnectionStatusBar } from "./components/ConnectionStatusBar";
import { VuMeterStrip } from "./components/VuMeterStrip";
import { useStomp } from "./hooks/useStomp";
import type { EffectPlugin } from "./api/types";
import {
  getDisplayRotation,
  lockDisplayOrientation,
  setDisplayRotation as persistDisplayRotation,
  type DisplayRotation,
} from "./lib/displayRotation";
import {
  getHideUnassignedMidi,
  setHideUnassignedMidi as persistHideUnassignedMidi,
} from "./lib/adminPrefs";
import {
  getShowVu,
  getVuMode,
  getVuStyle,
  setShowVu as persistShowVu,
  setVuMode as persistVuMode,
  setVuStyle as persistVuStyle,
  type VuMode,
  type VuStyle,
} from "./lib/vuPrefs";
import { pluginHasMidiAssignment } from "./lib/midiAssignment";
import { isPiStompMode } from "./lib/runtimeMode";

export default function App() {
  const stomp = useStomp();
  const [pedalboardsOpen, setPedalboardsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [screensOpen, setScreensOpen] = useState(false);
  const [effectSettingsInstance, setEffectSettingsInstance] = useState<string | null>(null);
  const [displayRotation, setDisplayRotationState] = useState<DisplayRotation>(() =>
    getDisplayRotation(),
  );
  const [hideUnassignedMidi, setHideUnassignedMidiState] = useState(() => getHideUnassignedMidi());
  const [showVu, setShowVuState] = useState(() => getShowVu());
  const [vuStyle, setVuStyleState] = useState<VuStyle>(() => getVuStyle());
  const [vuMode, setVuModeState] = useState<VuMode>(() => getVuMode());

  const setDisplayRotation = (rotation: DisplayRotation) => {
    persistDisplayRotation(rotation);
    setDisplayRotationState(rotation);
    void lockDisplayOrientation(rotation);
  };

  const setHideUnassignedMidi = (hide: boolean) => {
    persistHideUnassignedMidi(hide);
    setHideUnassignedMidiState(hide);
  };

  const setShowVu = (show: boolean) => {
    persistShowVu(show);
    setShowVuState(show);
  };

  const setVuStyle = (style: VuStyle) => {
    persistVuStyle(style);
    setVuStyleState(style);
  };

  const setVuMode = (mode: VuMode) => {
    persistVuMode(mode);
    setVuModeState(mode);
  };

  useEffect(() => {
    void lockDisplayOrientation(displayRotation);
  }, [displayRotation]);

  const openEffectSettings = (plugin: EffectPlugin) => {
    setEffectSettingsInstance(plugin.instance);
  };

  const effectPlugin =
    effectSettingsInstance != null ? stomp.getPlugin(effectSettingsInstance) ?? null : null;

  const visiblePlugins = hideUnassignedMidi
    ? stomp.board.plugins.filter(pluginHasMidiAssignment)
    : stomp.board.plugins;
  const totalEffects = stomp.board.plugins.length;
  const shownEffects = visiblePlugins.length;

  return (
    <div
      className="app-shell"
      data-display={displayRotation}
      data-pedal-rotation={
        displayRotation === "90" || displayRotation === "-90" ? displayRotation : undefined
      }
      data-layout={displayRotation === "landscape" ? "landscape" : undefined}
    >
      <div className={`app ${stomp.busy ? "busy-overlay" : ""}`} aria-busy={stomp.busy}>
        <Header
          title={stomp.board.title}
          mode={stomp.mode}
          connectionBroken={stomp.connectionBroken}
          dirty={stomp.dirty}
          saving={stomp.busy}
          onSave={() => void stomp.saveChanges()}
          onPedalboards={() => setPedalboardsOpen(true)}
          onSettings={() => setSettingsOpen(true)}
          onReconnect={() => void stomp.connect()}
        />

        {stomp.busy && stomp.busyMessage && (
          <div className="busy-banner" role="status">
            {stomp.busyMessage}
          </div>
        )}

        <ConnectionStatusBar line={stomp.connectionStatusLine} broken={stomp.connectionBroken} />

        <main className="main">
          {stomp.mode === "offline" && (
            <div className="board-warning" role="alert">
              <strong>Not connected to MOD.</strong> Tap <em>↻</em> in the header or fix the network
              URL in Settings → Advanced.
            </div>
          )}

          {stomp.boardEmptyWarning && (
            <div className="board-warning" role="alert">
              <strong>Empty pedalboard.</strong> MOD returned no effects for this board. Use{" "}
              <em>Change pedalboard</em> to pick it again, or reload the page. Opening Settings no
              longer wipes the Pi graph (fixed in 0.2.6).
            </div>
          )}

          {stomp.dirty && stomp.mode === "demo" && (
            <p className="demo-save-hint">Demo mode — Save clears the unsaved indicator only.</p>
          )}

          <button type="button" className="pedalboard-picker" onClick={() => setPedalboardsOpen(true)}>
            Change pedalboard
          </button>

          <div className="snapshot-panel">
            <h2 className="section-title">
              Snapshots
              {snapshotCount(stomp.snapshots) > 0 ? ` (${snapshotCount(stomp.snapshots)})` : ""}
            </h2>
            <SnapshotBar
              snapshots={stomp.snapshots}
              activeId={stomp.activeSnapshot}
              onSelect={(id) => void stomp.loadSnapshot(id)}
            />
          </div>

          <GlobalControls controls={stomp.globals} onChange={(c, v) => void stomp.setGlobalValue(c, v)} />

          <div className="effects-panel">
            <div className="strip">
              <span>Effects</span>
              <span>
                <strong>
                  {shownEffects} of {totalEffects}
                </strong>{" "}
                shown
              </span>
            </div>

            {hideUnassignedMidi && visiblePlugins.length === 0 && stomp.board.plugins.length > 0 && (
              <p className="demo-save-hint" role="status">
                No MIDI-assigned effects on this board (or MOD did not report CC mappings). Turn the
                Settings filter off to show all effects.
              </p>
            )}

            <EffectGrid
              plugins={visiblePlugins}
              onToggle={(p) => void stomp.toggleBypass(p)}
              onOpenSettings={openEffectSettings}
              leading={
                showVu ? <VuMeterStrip style={vuStyle} mode={vuMode} /> : null
              }
            />
          </div>
        </main>

        <PedalboardSheet
          open={pedalboardsOpen}
          pedalboards={stomp.pedalboards}
          activeBundle={stomp.activeBundle}
          onClose={() => setPedalboardsOpen(false)}
          onSelect={(pb) => void stomp.selectPedalboard(pb)}
        />

        <SettingsSheet
          open={settingsOpen}
          host={stomp.host}
          mode={stomp.mode}
          runtimeMode={stomp.runtimeMode}
          hardwareInput={stomp.hardwareInput}
          wifiAdminAvailable={stomp.wifiAdminAvailable}
          displayRotation={displayRotation}
          onDisplayRotationChange={setDisplayRotation}
          hideUnassignedMidi={hideUnassignedMidi}
          onHideUnassignedMidiChange={setHideUnassignedMidi}
          showVu={showVu}
          onShowVuChange={setShowVu}
          vuStyle={vuStyle}
          onVuStyleChange={setVuStyle}
          vuMode={vuMode}
          onVuModeChange={setVuMode}
          onRefreshWifi={stomp.refreshWifiStatus}
          onClose={() => setSettingsOpen(false)}
          onSave={stomp.saveHost}
          onRuntimeModeChange={stomp.saveRuntimeMode}
          onHardwareControlChange={(name) => void stomp.setHardwareInputControl(name)}
          onHardwareInputChange={(v) => void stomp.setHardwareInputValue(v)}
          onRefreshHardwareInput={async () => {
            await stomp.refreshHardwareInput();
          }}
          onReloadPedalboard={stomp.reloadActivePedalboard}
          onTest={() => void stomp.connect()}
          onCollectQa={stomp.collectQa}
          onOpenScreens={() => {
            setSettingsOpen(false);
            setScreensOpen(true);
          }}
          wifiStatus={stomp.wifiStatus}
        />

        <ScreensView
          open={screensOpen}
          onClose={() => setScreensOpen(false)}
          pedalboard={stomp.board.title}
          pedalboardBundle={stomp.activeBundle ?? null}
          snapshot={(stomp.activeSnapshot != null && stomp.snapshots[stomp.activeSnapshot]) || ""}
          footswitches={stomp.board.plugins.slice(0, 3).map((p) => ({
            name: p.title || p.instance.replace(/^.*\//, ""),
            on: !p.bypassed,
          }))}
          liveAvailable={stomp.mode === "live" && isPiStompMode()}
        />

        <EffectSettingsSheet
          plugin={effectPlugin}
          open={effectSettingsInstance != null}
          onClose={() => setEffectSettingsInstance(null)}
          onChange={(inst, port, val) => void stomp.setEffectParameter(inst, port, val)}
        />

        {stomp.error && (
          <div className="toast" role="alert">
            {stomp.error}
            <button
              type="button"
              style={{
                marginLeft: "0.75rem",
                background: "transparent",
                border: "none",
                color: "inherit",
                cursor: "pointer",
              }}
              onClick={stomp.clearError}
            >
              ✕
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
