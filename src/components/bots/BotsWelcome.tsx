import React from "react";
import { Plus } from "lucide-react";
import { useReducedMotion } from "../../lib/mascot/useReducedMotion";
import { BotsFamilyLive } from "./BotsFamilyLive";
import "./botsWelcome.css";

export function BotsWelcome({ onCreate }: { onCreate: () => void }) {
  const reduced = useReducedMotion("system");
  return (
    <div className="bots-welcome">
      <div className="bots-family" aria-hidden="true">
        <div className="bots-family-floor" />
        <BotsFamilyLive reduced={reduced} />
      </div>
      <h2>Crea tu primer bot</h2>
      <p>Un compañero para tus ideas, tus tareas y todo lo que viene. Dale un nombre, elige su personalidad y empieza a crear tu equipo.</p>
      <button type="button" onClick={onCreate} className="btn-tint bots-welcome-create">
        <Plus className="h-4 w-4" /> Nuevo bot
      </button>
    </div>
  );
}
