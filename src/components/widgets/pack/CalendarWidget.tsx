import React, { useMemo, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Repeat as RepeatIcon, Trash2 } from "lucide-react";
import type { WorkspaceNode } from "../../../types/workspace";
import { dayKey, occursOn, REPEAT_LABEL, uid, useProductivityStore, type Reminder, type Repeat } from "../../../store/useProductivityStore";
import { MiniSelect } from "../../ui/kit";
import { Btn, Empty, Field, Shell, TimePicker, sentenceCase } from "./ui";
import { currentLocale, useLanguage } from "../../../lib/i18n";

/** Narrow weekday names, Monday first, in the language of the interface */
const weekNames = (): string[] => Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(currentLocale(), { weekday: "narrow" }));

const keyOf = (y: number, m: number, d: number) => `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

function longDay(key: string): string {
  return sentenceCase(new Date(`${key}T00:00:00`).toLocaleDateString(currentLocale(), { weekday: "long", day: "numeric", month: "long" }));
}

/** Month view with reminders. They ring on their day (also with the widget closed) and can repeat. */
export const CalendarWidget: React.FC<{ node: WorkspaceNode }> = () => {
  // dates and names are drawn in the language of the interface: draw again when it changes
  useLanguage((st) => st.lang);
  const reminders = useProductivityStore((s) => s.reminders);
  const patch = useProductivityStore((s) => s.patch);
  const today = dayKey();
  const [cursor, setCursor] = useState(() => {
    const d = new Date();
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const [selected, setSelected] = useState(today);
  const [title, setTitle] = useState("");
  const [time, setTime] = useState("");
  const [repeat, setRepeat] = useState<Repeat>("none");

  const cells = useMemo(() => {
    const first = new Date(cursor.y, cursor.m, 1);
    const lead = (first.getDay() + 6) % 7;
    const days = new Date(cursor.y, cursor.m + 1, 0).getDate();
    const out: (number | null)[] = Array.from({ length: lead }, () => null);
    for (let d = 1; d <= days; d++) out.push(d);
    while (out.length % 7) out.push(null);
    return out;
  }, [cursor]);

  const onDay = (key: string) => reminders.filter((r) => occursOn(r, key)).sort((a, b) => (a.time || "09:00").localeCompare(b.time || "09:00"));
  const selectedList = onDay(selected);

  // the next few days, so what is coming is visible without clicking around
  const upcoming = useMemo(() => {
    const out: { key: string; r: Reminder }[] = [];
    for (let i = 1; i <= 14 && out.length < 6; i++) {
      const d = new Date();
      d.setDate(d.getDate() + i);
      const key = dayKey(d);
      reminders.filter((r) => !r.done && occursOn(r, key)).forEach((r) => out.push({ key, r }));
    }
    return out.slice(0, 6);
  }, [reminders]);

  const add = () => {
    const t = title.trim();
    if (!t) return;
    patch((d) => ({ reminders: [...d.reminders, { id: uid(), title: t, date: selected, time, repeat, done: false }] }));
    setTitle("");
    setTime("");
    setRepeat("none");
  };

  const monthName = sentenceCase(new Date(cursor.y, cursor.m, 1).toLocaleDateString(currentLocale(), { month: "long", year: "numeric" }));
  const move = (delta: number) => setCursor((c) => {
    const d = new Date(c.y, c.m + delta, 1);
    return { y: d.getFullYear(), m: d.getMonth() };
  });

  return (
    <Shell>
      <div className="flex shrink-0 items-center gap-1 px-3 pb-1 pt-2.5">
        <span className="flex-1 text-sm font-medium">{monthName}</span>
        <Btn aria-label="Mes anterior" className="px-1.5" onClick={() => move(-1)}>
          <ChevronLeft className="h-3.5 w-3.5" />
        </Btn>
        <Btn
          onClick={() => {
            const d = new Date();
            setCursor({ y: d.getFullYear(), m: d.getMonth() });
            setSelected(today);
          }}
        >
          Hoy
        </Btn>
        <Btn aria-label="Mes siguiente" className="px-1.5" onClick={() => move(1)}>
          <ChevronRight className="h-3.5 w-3.5" />
        </Btn>
      </div>
      <div className="shrink-0 px-3">
        <div className="grid grid-cols-7 text-center text-[10px] text-neutral-600">
          {weekNames().map((w, i) => (
            <span key={i} className="py-1">
              {w}
            </span>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-0.5">
          {cells.map((d, i) => {
            if (!d) return <span key={i} />;
            const key = keyOf(cursor.y, cursor.m, d);
            const list = onDay(key);
            const isToday = key === today;
            const isSel = key === selected;
            return (
              <button
                key={i}
                type="button"
                onClick={() => setSelected(key)}
                aria-label={longDay(key)}
                aria-pressed={isSel}
                className={`relative flex h-8 flex-col items-center justify-center rounded-md text-[11px] cursor-pointer ${isSel ? "bg-white text-black" : isToday ? "border border-neutral-500" : "hover:bg-neutral-900"}`}
              >
                {d}
                {list.length > 0 && <span className={`absolute bottom-0.5 h-1 w-1 rounded-full ${isSel ? "bg-black" : list.every((r) => r.done) ? "bg-neutral-600" : "bg-amber-400"}`} />}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-2 min-h-0 flex-1 space-y-2 overflow-y-auto border-t border-neutral-900 p-3">
        <p className="text-[11px] font-medium text-neutral-400">{selected === today ? `Hoy · ${longDay(selected)}` : longDay(selected)}</p>
        {selectedList.length === 0 && <p className="text-[11px] text-neutral-600">Nada apuntado este día.</p>}
        {selectedList.map((r) => (
          <div key={r.id} className="flex items-center gap-2 rounded-lg border border-neutral-900 px-2.5 py-1.5">
            <button
              type="button"
              aria-label={r.done ? "Marcar como pendiente" : "Marcar como hecho"}
              onClick={() => patch((d) => ({ reminders: d.reminders.map((x) => (x.id === r.id ? { ...x, done: !x.done } : x)) }))}
              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border cursor-pointer ${r.done ? "border-white bg-white text-black" : "border-neutral-600"}`}
            >
              {r.done && <Check className="h-3 w-3" />}
            </button>
            <span className={`min-w-0 flex-1 truncate ${r.done ? "text-neutral-600 line-through" : ""}`}>{r.title}</span>
            {r.repeat !== "none" && (
              <span title={REPEAT_LABEL[r.repeat]} className="text-neutral-600">
                <RepeatIcon className="h-3 w-3" />
              </span>
            )}
            <span className="font-mono text-[11px] tabular-nums text-neutral-500">{r.time || "—"}</span>
            <button type="button" aria-label="Borrar" onClick={() => patch((d) => ({ reminders: d.reminders.filter((x) => x.id !== r.id) }))} className="text-neutral-600 hover:text-red-400 cursor-pointer">
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}

        <div className="space-y-1.5 rounded-lg border border-neutral-900 p-2">
          <Field value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder="Nuevo recordatorio…" className="w-full" />
          <div className="flex items-center gap-1.5">
            <TimePicker value={time} onChange={setTime} optional placeholder="09:00" aria-label="Hora (opcional)" />
            <MiniSelect
              value={repeat}
              onChange={(e) => setRepeat(e.target.value as Repeat)}
              aria-label="Repetir"
              className="h-7 min-w-0 flex-1 rounded-md border border-neutral-800 bg-neutral-950 px-2 text-xs text-white"
            >
              {(Object.keys(REPEAT_LABEL) as Repeat[]).map((r) => (
                <option key={r} value={r}>
                  {REPEAT_LABEL[r]}
                </option>
              ))}
            </MiniSelect>
            <Btn tone="solid" disabled={!title.trim()} onClick={add}>
              Añadir
            </Btn>
          </div>
          <p className="text-[10px] text-neutral-600">Sin hora, avisa a las 09:00. Avisa con una notificación y un sonido aunque este widget esté cerrado.</p>
        </div>

        {upcoming.length > 0 && (
          <div className="space-y-1">
            <p className="text-[11px] font-medium text-neutral-400">Próximos días</p>
            {upcoming.map(({ key, r }) => (
              <button key={`${key}${r.id}`} type="button" onClick={() => {
                const d = new Date(`${key}T00:00:00`);
                setCursor({ y: d.getFullYear(), m: d.getMonth() });
                setSelected(key);
              }} className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-neutral-900 cursor-pointer">
                <span className="w-24 shrink-0 text-[10px] text-neutral-500">{sentenceCase(new Date(`${key}T00:00:00`).toLocaleDateString(currentLocale(), { weekday: "short", day: "numeric", month: "short" }))}</span>
                <span className="min-w-0 flex-1 truncate">{r.title}</span>
                <span className="font-mono text-[10px] text-neutral-600">{r.time}</span>
              </button>
            ))}
          </div>
        )}
        {!reminders.length && <Empty>Selecciona un día y apunta lo que no quieres olvidar.</Empty>}
      </div>
    </Shell>
  );
};
