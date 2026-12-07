"use client";

import type { AlertTone, SoundCategory, SoundCue, UiPrefs } from "@gostock/core";

// All sounds are synthesized with the Web Audio API: no third-party audio files,
// Browsers only allow audio after a touch: once the owner turned sound on, ANY touch on the app re-enables it.

type Note = { f: number; t: number; d: number; type?: OscillatorType; g?: number; to?: number };

const CUES: Record<SoundCue, Note[]> = {
  tap: [{ f: 1900, t: 0, d: 0.03, type: "sine", g: 0.15 }],
  nav: [{ f: 620, to: 880, t: 0, d: 0.08, type: "sine", g: 0.12 }],
  confirm: [
    { f: 880, t: 0, d: 0.07, g: 0.18 },
    { f: 1320, t: 0.07, d: 0.12, g: 0.16 },
  ],
  deposit: [
    { f: 523.25, t: 0, d: 0.14, type: "triangle", g: 0.2 },
    { f: 659.25, t: 0.09, d: 0.14, type: "triangle", g: 0.2 },
    { f: 783.99, t: 0.18, d: 0.35, type: "triangle", g: 0.2 },
  ],
  withdraw: [
    { f: 783.99, t: 0, d: 0.12, type: "triangle", g: 0.18 },
    { f: 659.25, t: 0.1, d: 0.25, type: "triangle", g: 0.16 },
  ],
  buy: [
    { f: 380, to: 1150, t: 0, d: 0.18, type: "sine", g: 0.16 },
    { f: 1568, t: 0.18, d: 0.12, g: 0.12 },
  ],
  sell: [
    { f: 1150, to: 480, t: 0, d: 0.2, type: "sine", g: 0.15 },
    { f: 784, t: 0.2, d: 0.12, g: 0.1 },
  ],
  profit_small: [
    { f: 1318.5, t: 0, d: 0.6, g: 0.2 },
    { f: 2637, t: 0, d: 0.35, g: 0.05 },
    { f: 1760, t: 0.08, d: 0.5, g: 0.12 },
  ],
  cash_register: [
    { f: 1760, t: 0, d: 0.07, type: "square", g: 0.045 },
    { f: 1318.5, t: 0.04, d: 0.16, type: "sine", g: 0.18 },
    { f: 1975.5, t: 0.11, d: 0.42, type: "sine", g: 0.15 },
    { f: 1568, t: 0.2, d: 0.28, type: "triangle", g: 0.11 },
  ],
  profit_big: [
    { f: 1318.5, t: 0, d: 0.7, g: 0.18 },
    { f: 1661.2, t: 0.08, d: 0.7, g: 0.16 },
    { f: 1975.5, t: 0.16, d: 0.9, g: 0.15 },
    { f: 2637, t: 0.24, d: 0.9, g: 0.06 },
  ],
  loss: [
    { f: 233, to: 196, t: 0, d: 0.35, type: "triangle", g: 0.14 },
  ],
  opportunity: [
    { f: 1046.5, t: 0, d: 0.08, g: 0.14 },
    { f: 1568, t: 0.1, d: 0.14, g: 0.14 },
  ],
  risk: [
    { f: 440, t: 0, d: 0.14, type: "square", g: 0.06 },
    { f: 440, t: 0.22, d: 0.14, type: "square", g: 0.06 },
  ],
  bot_start: [
    { f: 392, t: 0, d: 0.5, type: "triangle", g: 0.1 },
    { f: 587.3, t: 0.06, d: 0.5, type: "triangle", g: 0.1 },
    { f: 784, t: 0.12, d: 0.6, type: "triangle", g: 0.1 },
  ],
  bot_stop: [
    { f: 659.25, t: 0, d: 0.16, type: "triangle", g: 0.14 },
    { f: 440, t: 0.16, d: 0.4, type: "triangle", g: 0.14 },
  ],
};

/**
 * Notification tones the owner can pick (dez/2026: "o som atual de notificações está ruim").
 * Each one replaces the per-event cue when an alert arrives. Bell-like tones get soft overtones.
 */
const TONES: Record<Exclude<AlertTone, "classic">, Note[]> = {
  // Two-note doorbell
  chime: [
    { f: 1046.5, t: 0, d: 0.9, g: 0.16 },
    { f: 2093, t: 0, d: 0.5, g: 0.04 },
    { f: 784, t: 0.22, d: 1.1, g: 0.16 },
    { f: 1568, t: 0.22, d: 0.6, g: 0.04 },
  ],
  // Arcade coin
  coin: [
    { f: 987.8, t: 0, d: 0.08, type: "square", g: 0.05 },
    { f: 1318.5, t: 0.08, d: 0.4, type: "square", g: 0.05 },
  ],
  // Wooden marimba arpeggio
  marimba: [
    { f: 523.25, t: 0, d: 0.25, g: 0.2 },
    { f: 2093, t: 0, d: 0.05, g: 0.05 },
    { f: 659.25, t: 0.1, d: 0.25, g: 0.2 },
    { f: 2637, t: 0.1, d: 0.05, g: 0.05 },
    { f: 783.99, t: 0.2, d: 0.4, g: 0.2 },
    { f: 3136, t: 0.2, d: 0.05, g: 0.05 },
  ],
  // Glass ping
  crystal: [
    { f: 2093, t: 0, d: 1.2, g: 0.1 },
    { f: 3135.9, t: 0.005, d: 0.8, g: 0.04 },
    { f: 2637, t: 0.12, d: 1.0, g: 0.08 },
  ],
  // Water drop / bubble pop
  bubble: [
    { f: 400, to: 1400, t: 0, d: 0.09, g: 0.2 },
    { f: 600, to: 1800, t: 0.13, d: 0.09, g: 0.16 },
  ],
  // Low, warm two-tone
  soft: [
    { f: 440, t: 0, d: 0.5, type: "triangle", g: 0.2 },
    { f: 554.37, t: 0.16, d: 0.7, type: "triangle", g: 0.18 },
  ],
  // Rising harp run
  harp: [
    { f: 587.33, t: 0, d: 0.6, g: 0.13 },
    { f: 739.99, t: 0.07, d: 0.6, g: 0.13 },
    { f: 880, t: 0.14, d: 0.6, g: 0.13 },
    { f: 1174.66, t: 0.21, d: 0.9, g: 0.13 },
  ],
};

/** Gain applied to the cues after the volume slider (peaks 0.1–0.2 → close to full scale). */
const CUE_BOOST = 5;

class SoundEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null; // owner volume for the cues
  private ambientMaster: GainNode | null = null; // owner volume for the ambient bed (not boosted)
  private ambientNodes: AudioNode[] = [];
  private prefs: UiPrefs["sound"] | null = null;

  get unlocked() {
    return this.ctx?.state === "running";
  }

  /**
   * Called on EVERY tap/click/key (not only the first): the phone suspends audio whenever the app goes to the
   * background or the screen locks, and the next touch anywhere brings it back, so the owner never has to
   * press "Ativar sons" again. Safe to call often: it does nothing while audio is running.
   */
  async unlock() {
    // iOS can leave a context "interrupted" or closed after a call/lock: start a fresh one in this gesture.
    const st = this.ctx?.state as string | undefined;
    if (this.ctx && (st === "closed" || st === "interrupted")) {
      this.stopAmbient();
      this.ctx.close().catch(() => {});
      this.ctx = null;
      this.master = null;
      this.ambientMaster = null;
    }
    if (!this.ctx) {
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return false;
      this.ctx = new Ctx();
      // Owner request (dez/2026): keep the volume slider, but at max the cues must be heard from across the room.
      // Cue peaks are only 0.1–0.2, so a fixed boost brings them near full scale and a fast limiter keeps
      // overlapping notes from clipping.
      this.master = this.ctx.createGain();
      const boost = this.ctx.createGain();
      boost.gain.value = CUE_BOOST;
      const limiter = this.ctx.createDynamicsCompressor();
      limiter.threshold.value = -2;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.12;
      // The compressor adds its own makeup gain (~+2 dB here); trim it so peaks stay just under 0 dBFS.
      const trim = this.ctx.createGain();
      trim.gain.value = 0.8;
      this.master.connect(boost).connect(limiter).connect(trim).connect(this.ctx.destination);
      this.ambientMaster = this.ctx.createGain();
      this.ambientMaster.connect(this.ctx.destination);
    }
    if (this.ctx.state !== "running") {
      await this.ctx.resume().catch(() => {});
      // WebKit only fully unlocks after something actually plays inside the gesture: a 1-sample silent buffer.
      try {
        const src = this.ctx.createBufferSource();
        src.buffer = this.ctx.createBuffer(1, 1, 22_050);
        src.connect(this.ctx.destination);
        src.start(0);
      } catch {
        /* ignore */
      }
    }
    this.apply();
    return this.unlocked;
  }

  /** Without a gesture: try to resume (works on desktop and often after returning to the app). */
  async wake() {
    if (this.ctx && this.ctx.state === "suspended") await this.ctx.resume().catch(() => {});
    if (this.unlocked) this.apply();
  }

  setPrefs(p: UiPrefs["sound"]) {
    this.prefs = p;
    this.apply();
  }

  private apply() {
    if (!this.ctx || !this.master || !this.ambientMaster || !this.prefs) return;
    const v = this.prefs.enabled ? this.prefs.volume : 0;
    this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
    this.ambientMaster.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
    if (this.prefs.enabled && this.prefs.ambient && this.unlocked) this.startAmbient();
    else this.stopAmbient();
  }

  play(cue: SoundCue, category: SoundCategory) {
    if (!this.prefs?.enabled || !this.prefs.categories[category]) return;
    this.whenReady(() => this.notes(CUES[cue]));
  }

  /** Plays now, or right after resuming a context the browser paused (if it lets us). */
  private whenReady(fn: () => void) {
    if (this.unlocked) return fn();
    if (this.ctx?.state === "suspended") void this.ctx.resume().then(() => this.unlocked && fn()).catch(() => {});
  }

  /** Sound for an incoming notification: the owner's chosen tone, or the per-event cue on "classic". */
  alert(cue: SoundCue, category: SoundCategory) {
    if (!this.prefs?.enabled || !this.prefs.categories[category]) return;
    const tone = this.prefs.tone;
    this.whenReady(() => this.notes(tone && tone !== "classic" ? TONES[tone] : CUES[cue]));
  }

  /** Preview a tone from the settings screen (ignores the category switches). */
  previewTone(tone: AlertTone) {
    if (!this.prefs?.enabled) return;
    this.notes(tone === "classic" ? CUES.profit_small : TONES[tone]);
  }

  private notes(list: Note[]) {
    if (!this.ctx || !this.master || !this.unlocked) return;
    const now = this.ctx.currentTime + 0.01;
    for (const n of list) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = n.type ?? "sine";
      osc.frequency.setValueAtTime(n.f, now + n.t);
      if (n.to) osc.frequency.exponentialRampToValueAtTime(n.to, now + n.t + n.d);
      const peak = n.g ?? 0.15;
      g.gain.setValueAtTime(0.0001, now + n.t);
      g.gain.exponentialRampToValueAtTime(peak, now + n.t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, now + n.t + n.d);
      osc.connect(g).connect(this.master);
      osc.start(now + n.t);
      osc.stop(now + n.t + n.d + 0.05);
    }
  }

  private startAmbient() {
    if (!this.ctx || !this.ambientMaster || this.ambientNodes.length) return;
    const ctx = this.ctx;
    const out = ctx.createGain();
    out.gain.value = 0.035;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 420;
    filter.Q.value = 0.7;
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.frequency.value = 0.05;
    lfoGain.gain.value = 160;
    lfo.connect(lfoGain).connect(filter.frequency);
    const a = ctx.createOscillator();
    const b = ctx.createOscillator();
    const c = ctx.createOscillator();
    a.frequency.value = 55;
    b.frequency.value = 82.6;
    c.frequency.value = 110.3;
    a.type = b.type = "sine";
    c.type = "triangle";
    const cg = ctx.createGain();
    cg.gain.value = 0.25;
    a.connect(filter);
    b.connect(filter);
    c.connect(cg).connect(filter);
    filter.connect(out).connect(this.ambientMaster);
    for (const o of [a, b, c, lfo]) o.start();
    this.ambientNodes = [a, b, c, lfo, out];
  }

  private stopAmbient() {
    for (const n of this.ambientNodes) {
      if (n instanceof OscillatorNode) n.stop();
      n.disconnect();
    }
    this.ambientNodes = [];
  }
}

export const sound = typeof window !== "undefined" ? new SoundEngine() : (null as unknown as SoundEngine);
