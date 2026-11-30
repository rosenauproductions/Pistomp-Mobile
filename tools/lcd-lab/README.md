# lcd-lab

Show screen packs on the pi-Stomp LCD, and measure what animation costs. This is the prototype of the Phase 2 LCD renderer (see `docs/SCREEN-PACKS.md`) plus a benchmark harness.

Run it **on the Pi**, as the `pistomp` user (not root):

```
cd ~/Pistomp-Mobile/tools/lcd-lab
./lcdlab show                 # this pedalboard's screen, live audio, until Ctrl-C
./lcdlab show chrono-core     # a specific pack (id or path to a .pspack.json)
./lcdlab show backdrop               # static packs draw once (redraw on board/snapshot change)
./lcdlab show backdrop --animate     # force animation, e.g. to hear the difference
./lcdlab bench                # standard scenarios, ~2.5 minutes, prints a report
./lcdlab bench --quick        # 8 s per scenario
./lcdlab bench --pack my-screen   # also measure your own pack at 10/20/30 fps
./lcdlab bench --no-lcd       # render-only: leaves the LCD and pi-Stomp UI alone
```

## What it does to the Pi

- **Pauses pi-Stomp's UI** (`mod-ala-pi-stomp`) while it drives the LCD, and **restarts it on exit**, including after Ctrl-C. Audio (JACK, mod-host, MOD-UI) keeps running; footswitches and encoders don't respond while it's paused.
- Uses pi-stomp's own LCD driver and SPI settings (Pi 5: 50 MHz; others: 66.7 MHz). If the image is upside down, add `--flip` or `--no-flip`.
- Adds a passive JACK client (`lcd-lab-mon`) during measurements, the same way the VU meter does. It runs in its own process so the renderer can't delay it.

If anything goes wrong and the LCD stays frozen: `sudo systemctl start mod-ala-pi-stomp`.

## The benchmark

| Scenario | Why |
|---|---|
| pi-Stomp UI (baseline) | The normal pedal, for reference |
| LCD idle, UI paused | Reference for the noise comparison |
| Chrono Core, static | One frame, then nothing — a static per-pedalboard screen |
| Big Board 12 fps | A light, mostly static screen |
| Chrono Core 10 / 20 / 30 fps | Heavy animation, pushing only changed regions |
| Chrono Core 20 fps, full frames | Same, pushing the whole screen every frame |
| Chrono Core 30 fps, no SPI | CPU cost alone, nothing sent to the LCD |

Animation uses the simulated guitar part, so every run does the same work.

Per scenario it reports: achieved fps, render time, SPI push time, pixels sent per frame, CPU % (lcd-lab, mod-host, whole system), JACK DSP load, **xruns**, CPU temperature, and the **noise floor** (RMS dBFS plus the strongest tones) at the **inputs** and at the **pedalboard output** sent to the DAC. With a high-gain pedalboard, the output column shows interference picked up at the input after all that gain — what you'd hear.

Results are saved to `~/lcd-lab-results/<date-time>/` (`summary.md`, `results.csv`, `results.json`).

### Getting a meaningful noise measurement

The SPI noise shows up when the input gain is high. For the bench:

1. Load the pedalboard you want to judge (a high-gain board is the strictest test) and set the input gain where you'd play.
2. **Unplug the guitar** (or turn its volume to 0) and keep it that way for the whole run, so every scenario hears the same silence.
3. Don't touch the pedal or cables while it runs.

Compare each scenario's noise with "LCD idle, UI paused": a rise of more than about 1 dB, or new tones (often at the frame rate or its multiples, or high whines), means the animation is getting into the audio. Interference that enters at the DAC itself (after the pedalboard) can't be seen digitally; for that, trust your ears or record the output with a loopback cable. To judge the output, run `./lcdlab show chrono-core --audio sim --fps 30` and listen on headphones with the gain up.

## Reading the results

- **xruns > 0**: audio dropouts. Not acceptable during playing.
- **DSP load**: JACK's processing budget in use. Watch the rise over the baseline.
- **lab CPU %**: cost of the renderer itself (100% = one core).
- **SPI ms**: time per frame on the bus. Fewer pixels per frame means less SPI time and, likely, less noise.

## Findings (Chris's Pi 5, high-gain pedalboard, 2026-11-30)

By ear: every LCD update ticks on a high-gain board, including pi-Stomp's own UI (each menu-dial click). 5 fps = 3–4 ticks/s, 30 fps = a ~20 Hz buzz.

Measured (`./lcdlab bench`, 15 s per scenario, guitar unplugged). Output noise is after the pedalboard's gain; Δ vs the idle LCD (−52.9 dBFS):

| Scenario | SPI per frame | Output noise Δ | Input 1 Δ | xruns | lcd-lab CPU |
|---|---|---|---|---|---|
| Static screen (one full push) | 25.5 ms once | +0.1 dB | +0.1 dB | 0 | 0.2% |
| Big Board meter, 12 fps (4.3k px) | 1.7 ms | +3.4 dB | +1.0 dB | 0 | 0.9% |
| Chrono Core 10 fps (32k px) | 11.4 ms | +4.0 dB | +4.2 dB | 0 | 5.7% |
| Chrono Core 20 fps | 11.4 ms | +6.4 dB | +6.0 dB | 0 | 10.3% |
| Chrono Core 30 fps | 11.4 ms | +7.9 dB | +6.9 dB | 0 | 16.4% |
| Chrono Core 20 fps, full frames | 25.3 ms | +7.0 dB | +7.4 dB | 0 | 9.7% |
| Chrono Core 30 fps, rendered but **not sent** | — | +0.1 dB | +0.0 dB | 0 | 13.8% |

- **The noise is the SPI traffic, not the CPU.** Rendering at 30 fps without sending costs nothing in noise.
- **Static is free** (+0.1 dB, within measurement noise).
- **How often you update matters more than how much.** A tiny meter at 12 fps adds +3.4 dB, close to Chrono Core's 32k pixels at 10 fps (+4.0 dB); full frames add only a little over partial ones.
- Input 1 picks up more than input 2 (+6.9 vs +3.3 dB at 30 fps): the coupling is board-level.
- No xruns anywhere; JACK DSP load rose by at most ~1%.
