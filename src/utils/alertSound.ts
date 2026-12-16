import type { SignalDirection } from '../types/lab';

let sharedAudioCtx: AudioContext | null = null;

function getOrCreateAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new Ctor();
  }
  return sharedAudioCtx;
}

export async function unlockAlertAudio(): Promise<boolean> {
  try {
    const ctx = getOrCreateAudioContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    return ctx.state === 'running';
  } catch {
    return false;
  }
}

export async function playTop3AlertSound(direction: SignalDirection): Promise<boolean> {
  try {
    const ctx = getOrCreateAudioContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    if (ctx.state !== 'running') return false;

    const now = ctx.currentTime;
    // Bullish: crisp ascending C6 -> E6 -> G6 triad chime
    // Bearish: distinct descending A5 -> E5 -> C5 chime
    const notes =
      direction === 'BULL'
        ? [
            { freq: 1046.5, start: 0, dur: 0.14, peak: 0.14 },
            { freq: 1318.51, start: 0.1, dur: 0.2, peak: 0.16 },
          ]
        : [
            { freq: 880, start: 0, dur: 0.14, peak: 0.14 },
            { freq: 587.33, start: 0.11, dur: 0.22, peak: 0.16 },
          ];

    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = direction === 'BULL' ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(note.freq, now + note.start);

      gain.gain.setValueAtTime(0.0001, now + note.start);
      gain.gain.exponentialRampToValueAtTime(note.peak, now + note.start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + note.start + note.dur);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now + note.start);
      osc.stop(now + note.start + note.dur + 0.02);
    }

    return true;
  } catch {
    return false;
  }
}
