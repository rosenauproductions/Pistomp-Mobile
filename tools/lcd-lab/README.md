# lcd-lab

Show screen packs on the pi-Stomp LCD, and measure what animation costs. This is the prototype of the Phase 2 LCD renderer (see `docs/SCREEN-PACKS.md`) plus a benchmark harness.

Run it **on the Pi**, as the `pistomp` user (not root):

```
cd ~/Pistomp-Mobile/tools/lcd-lab
./lcdlab show                 # this pedalboard's screen, live audio, until Ctrl-C
./lcdlab show chrono-core     # a specific pack (id or path to a .pspack.json)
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

Per scenario it reports: achieved fps, render time, SPI push time, pixels sent per frame, CPU % (lcd-lab, mod-host, whole system), JACK DSP load, **xruns**, CPU temperature, and the **input noise floor** (RMS dBFS on both inputs, plus the strongest tones).

Results are saved to `~/lcd-lab-results/<date-time>/` (`summary.md`, `results.csv`, `results.json`).

### Getting a meaningful noise measurement

The SPI noise shows up when the input gain is high. For the bench:

1. Set the input gain to where you'd play (or higher, to be strict).
2. **Unplug the guitar** (or turn its volume to 0). Leave the output connected.
3. Don't touch the pedal while it runs.

Compare each scenario's noise with "LCD idle, UI paused": a rise of more than about 1 dB, or new tones (often at the frame rate or its multiples, or high whines), means the animation is getting into the audio. To judge the output, run `./lcdlab show chrono-core --audio sim --fps 30` and listen on headphones with the gain up.

## Reading the results

- **xruns > 0**: audio dropouts. Not acceptable during playing.
- **DSP load**: JACK's processing budget in use. Watch the rise over the baseline.
- **lab CPU %**: cost of the renderer itself (100% = one core).
- **SPI ms**: time per frame on the bus. Fewer pixels per frame means less SPI time and, likely, less noise.
