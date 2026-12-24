/** 5x7 dot-matrix bitmap glyphs and formatting helpers for the TopBar pixel digital clock. */
export const PIXEL_GLYPHS: Record<string, readonly string[]> = {
  "0": [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
  "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
  "2": [".###.", "#...#", "....#", "..##.", ".#...", "#....", "#####"],
  "3": ["####.", "....#", "....#", ".###.", "....#", "....#", "####."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": [".###.", "#....", "####.", "#...#", "#...#", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  "9": [".###.", "#...#", "#...#", ".####", "....#", "....#", ".###."],
  ":": [".", ".", "#", ".", "#", ".", "."],
};

export interface PixelClockCell {
  x: number;
  y: number;
  lit: boolean;
  kind: "digit" | "colon";
}

export interface PixelClockGrid {
  width: number;
  height: 7;
  cells: PixelClockCell[];
}

export interface PixelClockPrefs {
  use12h: boolean;
  showSeconds: boolean;
}

const STORAGE_KEY = "maquina.topbarPixelClock";
const DEFAULT_PREFS: PixelClockPrefs = { use12h: false, showSeconds: false };

/** Expand a formatted clock string (e.g. "21:30" or "09:05:12") into a 7-row dot-matrix grid. */
export function buildPixelClockGrid(text: string): PixelClockGrid {
  const cells: PixelClockCell[] = [];
  let cursorX = 0;
  const chars = Array.from(text);

  chars.forEach((ch, idx) => {
    const rows = PIXEL_GLYPHS[ch] ?? PIXEL_GLYPHS["0"];
    const charWidth = rows[0]?.length ?? 5;
    const kind: "digit" | "colon" = ch === ":" ? "colon" : "digit";

    for (let y = 0; y < 7; y++) {
      const row = rows[y] ?? "";
      for (let x = 0; x < charWidth; x++) {
        cells.push({
          x: cursorX + x,
          y,
          lit: row[x] === "#",
          kind,
        });
      }
    }

    cursorX += charWidth;
    if (idx < chars.length - 1) cursorX += 1;
  });

  return { width: Math.max(1, cursorX), height: 7, cells };
}

export function formatPixelClockTime(date: Date, prefs: PixelClockPrefs): {
  time: string;
  period: "AM" | "PM" | null;
  ariaTime: string;
} {
  const rawHours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  const period: "AM" | "PM" | null = prefs.use12h ? (rawHours >= 12 ? "PM" : "AM") : null;
  const displayHour = prefs.use12h ? rawHours % 12 || 12 : rawHours;
  const hh = String(displayHour).padStart(2, "0");
  const core = `${hh}:${minutes}`;
  const time = prefs.showSeconds ? `${core}:${seconds}` : core;
  const ariaTime = period ? `${time} ${period}` : time;
  return { time, period, ariaTime };
}

export function formatPixelClockDate(date: Date, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(date);
  } catch {
    return date.toDateString();
  }
}

export function loadPixelClockPrefs(): PixelClockPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<PixelClockPrefs>;
    return {
      use12h: Boolean(parsed.use12h),
      showSeconds: Boolean(parsed.showSeconds),
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePixelClockPrefs(prefs: PixelClockPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore storage quota or SSR errors */
  }
}
