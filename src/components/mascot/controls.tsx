import React from "react";
import { ColorField } from "../ui/ColorPicker";
import { BOT_MATERIALS, BOT_MATERIAL_LABEL, type BotMaterial } from "../../lib/mascot/materials";
import { useWarmMaterials } from "../../lib/mascot/materialWarmup";

/** Small controls of the bot's studio: a colour with its quick swatches, and a row of choices */

/** Quick colours for a bot's body and eyes (the studio and the bot settings offer the same ones) */
export const BODY_COLORS = ["#5b7fe5", "#17181c", "#f4f4f5", "#ec3f3f", "#f28c1c", "#fcb900", "#6fd68a", "#2cc0cf", "#a76bff", "#f4a6dc", "#efe9da", "#aab4c0"];
export const EYE_COLORS = ["#111316", "#ffffff", "#2b1400", "#071b1f", "#150808", "#20243a", "#7ce7ff", "#ff4d6d"];

export function ColorRow({ label, value, onChange, palette }: { label: string; value: string; onChange: (hex: string) => void; palette: string[] }) {
  return (
    <div className="space-y-1.5 px-1">
      <div className="flex items-center gap-3 text-xs">
        <span className="w-24 shrink-0 text-neutral-400">{label}</span>
        <ColorField value={value} onChange={onChange} label={label} className="h-7 w-10 cursor-pointer rounded border border-neutral-700" />
        <span className="font-mono text-[11px] uppercase text-neutral-500">{value}</span>
      </div>
      <div className="flex flex-wrap gap-1.5 pl-[108px]">
        {palette.map((c) => (
          <button
            key={c}
            type="button"
            title={c}
            aria-label={`${label} ${c}`}
            onClick={() => onChange(c)}
            style={{ background: c }}
            className={`h-5 w-5 rounded-full border cursor-pointer ${value.toLowerCase() === c ? "border-white ring-1 ring-white/70" : "border-neutral-700 hover:border-neutral-400"}`}
          />
        ))}
      </div>
    </div>
  );
}

export function Chips<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: { value: T; label: string }[] }) {
  return (
    <div className="flex flex-wrap gap-1.5 px-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`h-7 rounded-md border px-2.5 text-[11px] cursor-pointer ${value === o.value ? "border-white bg-white text-black" : "border-neutral-800 text-neutral-300 hover:border-neutral-600 hover:text-white"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Flat, fur or glass; while it is on screen both materials compile in the background, so the one picked shows at once */
export function MaterialChips({ value, onChange }: { value: BotMaterial | undefined; onChange: (m: BotMaterial | undefined) => void }) {
  useWarmMaterials();
  return <Chips value={value ?? "flat"} onChange={(m) => onChange(m === "flat" ? undefined : m)} options={BOT_MATERIALS.map((m) => ({ value: m, label: BOT_MATERIAL_LABEL[m] }))} />;
}
