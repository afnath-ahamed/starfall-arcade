// ---------------------------------------------------------------------------
// Starfall — generative music.
//
// A small WebAudio sequencer: a slow Am7–Fmaj7–Cmaj7–G6 pad progression
// with a soft bass and a pentatonic pluck melody, synthesized live so
// there is no audio asset to load and the loop never audibly repeats a
// file boundary. It is fully separate from sound effects: its own
// master gain, toggle, and volume, persisted by the shell.
//
// Autoplay policy is respected by construction — the AudioContext is
// only created/resumed inside start(), which the shell calls solely
// from user gestures (the music toggle, or pressing Play when music
// was left on). Ducking lowers the master gain in menus/pause so the
// track sits under the game instead of competing with it.
// ---------------------------------------------------------------------------

const TEMPO_BPM = 92;
const STEP_SEC = 60 / TEMPO_BPM / 2; // eighth notes
const STEPS_PER_BAR = 8;

/** Chord tones (MIDI) and bass roots for the four-bar progression. */
const CHORDS: { pad: number[]; bass: number }[] = [
  { pad: [57, 60, 64, 67], bass: 45 }, // Am7
  { pad: [53, 57, 60, 64], bass: 41 }, // Fmaj7
  { pad: [60, 64, 67, 71], bass: 48 }, // Cmaj7
  { pad: [55, 59, 62, 64], bass: 43 }, // G6
];

/** Pluck melody over the four bars (MIDI, null = rest). */
const MELODY: (number | null)[] = [
  69, null, 72, null, 76, null, 72, 74,
  69, null, 65, null, 69, null, 72, null,
  67, null, 72, null, 76, null, 79, 76,
  74, null, 71, null, 74, null, null, null,
];

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export class StarfallMusic {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private step = 0;
  private nextStepTime = 0;
  private volume: number;
  /** 1 = full level in play; lower values duck under menus/pause. */
  private level = 0.45;

  constructor(volume: number) {
    this.volume = Math.max(0, Math.min(1, volume));
  }

  get playing(): boolean {
    return this.timer !== null;
  }

  /** User volume 0–1 (separate from the SFX toggle). */
  setVolume(volume: number) {
    this.volume = Math.max(0, Math.min(1, volume));
    this.applyGain();
  }

  /** Ducking level: 1 while playing, ~0.45 in menus/pause. */
  setLevel(level: number) {
    this.level = Math.max(0, Math.min(1, level));
    this.applyGain();
  }

  private applyGain() {
    if (!this.ctx || !this.master) return;
    // 0.32 ceiling keeps the track under the synthesized SFX.
    const target = this.volume * this.level * 0.32;
    this.master.gain.setTargetAtTime(target, this.ctx.currentTime, 0.25);
  }

  /**
   * Starts the sequencer. Must be called from a user gesture so the
   * AudioContext is allowed to run; safe to call repeatedly.
   */
  start() {
    try {
      this.ctx ??= new AudioContext();
      if (!this.master) {
        const compressor = this.ctx.createDynamicsCompressor();
        compressor.threshold.value = -24;
        compressor.connect(this.ctx.destination);
        this.master = this.ctx.createGain();
        this.master.gain.value = 0;
        this.master.connect(compressor);
      }
      if (this.ctx.state === "suspended") void this.ctx.resume();
      this.applyGain();
      if (this.timer !== null) return;
      this.step = 0;
      this.nextStepTime = this.ctx.currentTime + 0.08;
      this.timer = setInterval(() => this.schedule(), 200);
      this.schedule();
    } catch {
      // No audio available; the game plays silently.
    }
  }

  /** Stops scheduling; already-scheduled notes ring out briefly. */
  stop() {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.ctx && this.master) {
      this.master.gain.setTargetAtTime(0, this.ctx.currentTime, 0.15);
    }
  }

  /** Lookahead scheduler: keeps ~0.45s of music queued. */
  private schedule() {
    if (!this.ctx) return;
    while (this.nextStepTime < this.ctx.currentTime + 0.45) {
      this.scheduleStep(this.step, this.nextStepTime);
      this.step = (this.step + 1) % (STEPS_PER_BAR * CHORDS.length);
      this.nextStepTime += STEP_SEC;
    }
  }

  private scheduleStep(step: number, time: number) {
    if (!this.ctx || !this.master) return;
    const bar = Math.floor(step / STEPS_PER_BAR);
    const stepInBar = step % STEPS_PER_BAR;
    const chord = CHORDS[bar];
    if (!chord) return;

    if (stepInBar === 0) {
      // Pad: slow-attack chord tones spanning the bar.
      for (const midi of chord.pad) {
        this.tone(midiToFreq(midi), time, STEP_SEC * STEPS_PER_BAR * 1.05, {
          type: "triangle",
          gain: 0.05,
          attack: 0.6,
          detune: (midi % 3) * 4 - 4,
        });
      }
    }
    if (stepInBar === 0 || stepInBar === 4) {
      this.tone(midiToFreq(chord.bass), time, STEP_SEC * 3.2, {
        type: "sine",
        gain: 0.16,
        attack: 0.02,
      });
    }
    const melody = MELODY[step];
    if (melody !== null && melody !== undefined) {
      this.tone(midiToFreq(melody), time, STEP_SEC * 1.8, {
        type: "triangle",
        gain: 0.11,
        attack: 0.01,
      });
      // Faint octave sparkle above the pluck.
      this.tone(midiToFreq(melody + 12), time, STEP_SEC * 1.2, {
        type: "sine",
        gain: 0.025,
        attack: 0.01,
      });
    }
  }

  private tone(
    freq: number,
    start: number,
    dur: number,
    opts: { type: OscillatorType; gain: number; attack: number; detune?: number },
  ) {
    if (!this.ctx || !this.master) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = opts.type;
    osc.frequency.setValueAtTime(freq, start);
    if (opts.detune) osc.detune.setValueAtTime(opts.detune, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(opts.gain, start + opts.attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    osc.connect(gain).connect(this.master);
    osc.start(start);
    osc.stop(start + dur + 0.05);
  }
}
