/**
 * Every recording of the button-sounds pack (MIT, public/licenses/button-sounds.txt): the 57 control recordings of
 * its library and the ticks, notes and effects of its own page.
 * A control file holds a few takes: take n is pressed at n seconds (190 ms) and let go 200 ms later (790 ms).
 */

export type ButtonSoundGroup = "keyboard" | "mouse" | "controller" | "switch" | "object" | "synth" | "tick";

/** button: press and release takes; slices: one-shot pieces (ticks, notes) at known places of the file */
export type ButtonSound = {
  id: string;
  label: string;
  group: ButtonSoundGroup;
  file: string;
  takes: number;
  slices?: [number, number][];
};

export type SoundEffect = { id: string; label: string; file: string; volume: number };

/** "maquina" is the synthesized sound Maquina always had; every other id is a recording of the pack. */
export const SYNTH_SOUND = "maquina";

export const BUTTON_SOUND_GROUPS: { id: ButtonSoundGroup; label: string }[] = [
  { id: "keyboard", label: "Teclados" },
  { id: "mouse", label: "Ratones" },
  { id: "controller", label: "Mandos y botones" },
  { id: "switch", label: "Interruptores" },
  { id: "object", label: "Objetos" },
  { id: "synth", label: "Sintetizados" },
  { id: "tick", label: "Ticks y notas" },
];

const button = (id: string, label: string, group: ButtonSoundGroup, takes: number): ButtonSound => ({ id, label, group, takes, file: id });
/** pieces as [start ms, length ms] */
const pieces = (id: string, label: string, file: string, slices: [number, number][]): ButtonSound => ({ id, label, group: "tick", takes: slices.length, file: `extra/${file}`, slices });
const everySecond = (seconds: number[], length = 900): [number, number][] => seconds.map((s) => [s * 1000, length]);

/** The notes of the pack's page: four notes, a cancel and four errors, one per second (then half seconds). */
const NOTES: [number, number][] = [[0, 999], [1000, 999], [2000, 999], [3000, 999]];
const NOTE_CANCEL: [number, number] = [4000, 999];
const NOTE_ERRORS: [number, number][] = [[5000, 490], [5500, 490], [6000, 490], [6500, 490]];

export const BUTTON_SOUNDS: ButtonSound[] = [
  button("asus-kbd-soft", "ASUS Keyboard (suave)", "keyboard", 8),
  button("asus-kbd-medium", "ASUS Keyboard (medio)", "keyboard", 6),
  button("asus-kbd-hard", "ASUS Keyboard (fuerte)", "keyboard", 5),
  button("asus-kbd-space", "ASUS Keyboard (espacio)", "keyboard", 6),
  button("halo-soft", "NuPhy Halo75 V2 (suave)", "keyboard", 6),
  button("halo-hard", "NuPhy Halo75 V2 (enérgico)", "keyboard", 6),
  button("halo-shift", "NuPhy Halo75 V2 (shift)", "keyboard", 7),
  button("halo-space", "NuPhy Halo75 V2 (espacio)", "keyboard", 7),
  button("hi75-soft", "EPOMAKER x LEOBOG Hi75 (suave)", "keyboard", 7),
  button("hi75-medium", "EPOMAKER x LEOBOG Hi75 (medio)", "keyboard", 8),
  button("hi75-hard", "EPOMAKER x LEOBOG Hi75 (fuerte)", "keyboard", 6),
  button("hi75-space", "EPOMAKER x LEOBOG Hi75 (espacio)", "keyboard", 6),
  button("hi75-knob", "EPOMAKER x LEOBOG Hi75 (perilla)", "keyboard", 8),
  button("uhk-soft", "UHK60 (suave)", "keyboard", 6),
  button("uhk-medium", "UHK60 (medio)", "keyboard", 7),
  button("uhk-space", "UHK60 (espacio)", "keyboard", 4),
  button("asus-mouse", "ASUS Mouse", "mouse", 7),
  button("rival-3", "SteelSeries Rival 3 (clic izquierdo)", "mouse", 7),
  button("rival-3-middle", "SteelSeries Rival 3 (botón central)", "mouse", 6),
  button("mx-master-3", "Logitech MX Master 3", "mouse", 4),
  button("ergo-mx", "Logitech MX Ergo (trackball)", "mouse", 6),
  button("ps5-clicky", "PS5 (clicky)", "controller", 7),
  button("ps5-snappy", "PS5 (seco)", "controller", 8),
  button("ps5-dull", "PS5 (apagado)", "controller", 7),
  button("ps5-double", "PS5 (doble)", "controller", 8),
  button("ps5-paddle", "PS5 (paleta)", "controller", 6),
  button("sd-standard", "Steam Deck (estándar)", "controller", 7),
  button("sd-clicky", "Steam Deck (clicky)", "controller", 4),
  button("sd-metallic", "Steam Deck (metálico)", "controller", 7),
  button("sd-resonant", "Steam Deck (resonante)", "controller", 6),
  button("sd-squelchy", "Steam Deck (blando)", "controller", 6),
  button("sd-distorted", "Steam Deck (distorsionado)", "controller", 5),
  button("iidx", "Beatmania IIDX", "controller", 4),
  button("kvm-switch", "KVM Switch", "switch", 5),
  button("guitar-toggle-on", "Guitar Toggle (encender)", "switch", 6),
  button("guitar-toggle-off", "Guitar Toggle (apagar)", "switch", 6),
  button("led-blacklight", "LED Blacklight", "switch", 4),
  button("heated-blanket", "Heated Blanket", "switch", 7),
  button("raddy-low", "Raddy (grave)", "switch", 5),
  button("raddy-medium", "Raddy (medio)", "switch", 6),
  button("raddy-high", "Raddy (agudo)", "switch", 6),
  button("lock-open", "Lock (abierto)", "object", 6),
  button("lock-closed", "Lock (cerrado)", "object", 5),
  button("lock-closed-old", "Lock (cerrado, versión anterior)", "object", 5),
  button("camera-latch", "Camera Latch", "object", 5),
  button("carson-microflip", "Carson MicroFlip", "object", 5),
  button("popper-dice", "Dice Popper", "object", 5),
  button("popper-empty", "Dice Popper (vacío)", "object", 5),
  button("treadmill-sharp", "Treadmill Remote (agudo)", "object", 4),
  button("treadmill-pitched", "Treadmill Remote (tonal)", "object", 4),
  button("treadmill-flinty", "Treadmill Remote (áspero)", "object", 4),
  button("low-thumps", "Rubber Buttons", "object", 6),
  button("synth-on", "Botón sintetizado (encender)", "synth", 8),
  button("synth-off", "Botón sintetizado (apagar)", "synth", 8),
  button("tonal-on", "Tonal (encender)", "synth", 4),
  button("tonal-off", "Tonal (apagar)", "synth", 4),
  button("bonus-synth-cracks-trills", "Bonus: Synth Cracks & Trills", "synth", 3),
  pieces("tick-sprite", "Tick", "tick-sprite", [[88, 40], [140, 40], [182, 40], [224, 40], [294, 40], [352, 40]]),
  pieces("heavier-tick-sprite", "Tick fuerte", "heavier-tick-sprite", [[52, 30], [88, 30], [125, 30], [163, 30], [198, 30], [236, 30], [280, 30]]),
  pieces("easter-egg-notes-final", "Notas musicales", "easter-egg-notes-final", NOTES),
  pieces("easter-egg-notes-new", "Notas musicales (variante)", "easter-egg-notes-new", everySecond([0, 1, 2, 3, 4, 5, 6, 7])),
  pieces("easter-egg-notes", "Notas musicales (primera versión)", "easter-egg-notes", everySecond([0, 1, 2, 3, 4, 5, 6, 8, 9, 10])),
];

/** Whole recordings for when a task is done. */
export const SOUND_EFFECTS: SoundEffect[] = [
  { id: "win-arp", label: "Arpegio de victoria", file: "extra/win-arp", volume: 0.6 },
  { id: "sparklers", label: "Destellos", file: "extra/sparklers", volume: 0.5 },
  { id: "actuator-intro", label: "Actuator (intro)", file: "extra/actuator-intro", volume: 0.6 },
  { id: "notes-melody", label: "Melodía de notas", file: "extra/easter-egg-notes-final", volume: 0.6 },
];

const BY_ID = new Map(BUTTON_SOUNDS.map((s) => [s.id, s]));
const EFFECT_BY_ID = new Map(SOUND_EFFECTS.map((s) => [s.id, s]));

export const isButtonSound = (id: unknown): id is string => typeof id === "string" && BY_ID.has(id);
export const buttonSound = (id: string) => BY_ID.get(id);

/** A saved choice that is no longer in the pack goes back to Maquina's own sound. */
export const soundChoice = (id: unknown): string => (isButtonSound(id) ? id : SYNTH_SOUND);
export const effectChoice = (id: unknown): string => (typeof id === "string" && EFFECT_BY_ID.has(id) ? id : SYNTH_SOUND);
export const sliderChoice = (id: unknown): string => (id === "tick-sprite" || id === "heavier-tick-sprite" || id === "none" ? id : "tick-sprite");

export const DOWN_MS = 190;
export const UP_MS = 790;

/** Where take `take` (1-based) of a sound starts and how long it lasts, for the press or the release. */
export function takeSpan(take: number, part: "down" | "up", sound?: ButtonSound): { offset: number; duration: number } | null {
  if (sound?.slices) {
    // pieces have no release of their own
    if (part === "up") return null;
    const [start, length] = sound.slices[(take - 1) % sound.slices.length];
    return { offset: start / 1000, duration: length / 1000 };
  }
  return part === "down" ? { offset: take, duration: DOWN_MS / 1000 } : { offset: take + 0.2, duration: UP_MS / 1000 };
}

/** The space bar of a keyboard plays its own recording when the keyboard has one. */
export function keySoundFor(id: string, key: "printable" | "space" | "delete" | "enter"): string {
  if (key !== "space" || id.endsWith("-space") || !id.includes("-")) return id;
  const space = `${id.slice(0, id.lastIndexOf("-"))}-space`;
  return BY_ID.has(space) ? space : id;
}

export const soundUrl = (file: string) => `/sounds/button-sounds/${file}.mp3`;

/** The pack's retro option: fewer bits and a held sample rate, for an 8-bit crunch. */
export function crush(data: Float32Array, bits = 4, keep = 0.25): Float32Array {
  const out = new Float32Array(data.length);
  const step = Math.pow(0.5, bits);
  const hold = Math.max(keep, 1e-3);
  let phase = 0;
  let held = 0;
  for (let i = 0; i < data.length; i++) {
    if (phase <= 1e-9) {
      held = step * Math.floor(data[i] / step + 0.5);
      phase += 1;
    }
    phase -= hold;
    out[i] = held;
  }
  return out;
}

/** A playback rate within ±variation, so repeats never sound like one sample on a loop. */
export const pitchRate = (variation: number, random = Math.random()) => 1 + (random * 2 - 1) * Math.max(0, Math.min(0.5, variation));

export type PlayStyle = { volume: number; lofi: boolean; pitch: number };

let context: AudioContext | null = null;
const loads = new Map<string, Promise<AudioBuffer | null>>();
const decoded = new Map<string, AudioBuffer>();
const crushed = new Map<string, AudioBuffer>();

function audio(): AudioContext | null {
  try {
    if (!context || context.state === "closed") context = new AudioContext({ latencyHint: "interactive" });
    return context;
  } catch {
    return null;
  }
}

function load(file: string): Promise<AudioBuffer | null> {
  let pending = loads.get(file);
  if (!pending) {
    const ctx = audio();
    if (!ctx) return Promise.resolve(null);
    pending = fetch(soundUrl(file))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
      .then((data) => ctx.decodeAudioData(data))
      .then((buffer) => {
        decoded.set(file, buffer);
        return buffer;
      })
      .catch(() => {
        loads.delete(file);
        return null;
      });
    loads.set(file, pending);
  }
  return pending;
}

function bufferFor(file: string, lofi: boolean): AudioBuffer | null {
  const clean = decoded.get(file);
  if (!clean || !lofi) return clean ?? null;
  let rough = crushed.get(file);
  if (!rough) {
    const ctx = audio();
    if (!ctx) return clean;
    rough = ctx.createBuffer(clean.numberOfChannels, clean.length, clean.sampleRate);
    for (let ch = 0; ch < clean.numberOfChannels; ch++) rough.copyToChannel(crush(clean.getChannelData(ch)) as Float32Array<ArrayBuffer>, ch);
    crushed.set(file, rough);
  }
  return rough;
}

/** Audio can only start after a gesture: called from pointer and key handlers. */
export function wakeButtonSounds() {
  if (context?.state === "suspended") void context.resume().catch(() => {});
}

function start(file: string, offset: number, duration: number | undefined, style: PlayStyle, rate: number, delay = 0): boolean {
  const ctx = audio();
  const buffer = bufferFor(file, style.lofi);
  if (!ctx || !buffer || style.volume <= 0 || offset >= buffer.duration) return false;
  if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = rate;
  const gain = ctx.createGain();
  gain.gain.value = Math.min(1, style.volume);
  source.connect(gain).connect(ctx.destination);
  source.start(ctx.currentTime + delay, offset, duration);
  return true;
}

/** Loads a sound and keeps it ready for presses. */
export async function readyButtonSound(id: string): Promise<boolean> {
  const sound = BY_ID.get(id);
  return Boolean(sound && (await load(sound.file)));
}

/** Plays a press and returns its matching release, with an optional delay in seconds. */
export function pressButtonSound(id: string, style: PlayStyle): ((delay?: number) => void) | null {
  const sound = BY_ID.get(id);
  if (!sound) return null;
  if (!decoded.has(sound.file)) {
    void load(sound.file);
    return null;
  }
  const take = 1 + Math.floor(Math.random() * sound.takes);
  const rate = pitchRate(style.pitch);
  const down = takeSpan(take, "down", sound);
  if (!down || !start(sound.file, down.offset, down.duration, style, rate)) return null;

  const up = takeSpan(take, "up", sound);
  return (delay) => {
    if (up) start(sound.file, up.offset, up.duration, style, rate, delay);
  };
}

export function playButtonSound(id: string, style: PlayStyle, releaseDelay = 0.11): boolean {
  const release = pressButtonSound(id, style);
  if (!release) return false;
  release(releaseDelay);
  return true;
}

/** One of the four error notes of the pack, for a failed action when a recorded sound is chosen. */
export function playErrorNote(style: PlayStyle) {
  const file = "extra/easter-egg-notes-final";
  if (!decoded.has(file)) {
    void load(file);
    return;
  }
  const [startMs, length] = NOTE_ERRORS[Math.floor(Math.random() * NOTE_ERRORS.length)];
  start(file, startMs / 1000, length / 1000, style, 1);
}

/** A whole effect when a task is done; the note melody climbs the four notes and the cancel. */
export async function playSoundEffect(id: string, style: PlayStyle): Promise<boolean> {
  const effect = EFFECT_BY_ID.get(id);
  if (!effect || !(await load(effect.file))) return false;
  const level = { ...style, volume: style.volume * effect.volume * 1.4 };
  if (id === "notes-melody") {
    [...NOTES, NOTE_CANCEL].forEach(([startMs], i) => setTimeout(() => start(effect.file, startMs / 1000, 0.45, level, 1), i * 140));
  } else {
    start(effect.file, 0, undefined, level, 1);
  }
  return true;
}
