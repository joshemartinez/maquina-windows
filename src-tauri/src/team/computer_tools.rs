//! Computer Use for the bots: see the screen and use the mouse and keyboard. Off for every bot until the user turns it
//! on in its profile (`computer_use`); then the first action of each turn asks the user, unless they allowed it
//! "always" for that bot until the app closes. Actions of different bots never interleave.

use super::files::{self, FOLDER};
use super::{parse_caller, Team};
use parking_lot::Mutex;
use serde_json::{json, Value};

/// The screen and input; a trait so the tests can stand in for the desktop.
pub trait ComputerPort: Send + Sync {
    /// PNG bytes, width, height (in the coordinates the other actions take)
    fn screenshot(&self) -> Result<(Vec<u8>, u32, u32), String>;
    fn click(&self, x: f64, y: f64, button: &str, double: bool) -> Result<(), String>;
    fn scroll(&self, x: f64, y: f64, amount: i32) -> Result<(), String>;
    fn type_text(&self, text: &str) -> Result<(), String>;
    fn keys(&self, combo: &str) -> Result<(), String>;
}

/// One bot acts at a time
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
const MAX_TYPED: usize = 5_000;

impl Team {
    fn computer(&self) -> Result<std::sync::Arc<dyn ComputerPort>, String> {
        self.computer.lock().clone().ok_or_else(|| "Computer Use no está disponible en este equipo".into())
    }

    pub(super) fn tool_computer(&self, caller: &str, name: &str, args: &Value) -> Result<String, String> {
        let (agent, thread) = parse_caller(caller);
        let allowed = self.data.lock().profiles.iter().find(|p| p.id == agent).map(|p| p.computer_use).unwrap_or(false);
        if !allowed {
            return Err("Computer Use está apagado para ti. Pide al usuario que lo active en tu perfil (Bots → perfil → Control del ordenador) si de verdad lo necesitas; si no, usa tus otras herramientas o el navegador.".into());
        }
        if self.has_protected_browser() {
            return Err("Hay una pestaña de navegador con datos de la bóveda o una operación de pago. El control y las capturas del escritorio están bloqueados para evitar exponer secretos o saltar la autorización del pago. Usa las herramientas del navegador o browser_takeover; cierra las pestañas protegidas antes de volver al escritorio.".into());
        }
        self.decide(agent, thread, "Control del ordenador", &json!({ "acción": name, "datos": args })).map_err(str::to_string)?;
        let port = self.computer()?;
        let f = |k: &str| args.get(k).and_then(Value::as_f64).unwrap_or(-1.0);
        let _one = ONE_AT_A_TIME.lock();
        match name {
            "computer_screenshot" => {
                let (png, w, h) = port.screenshot()?;
                let a = self.upload("agent", agent, &format!("pantalla-{}.png", super::store::now_ms()), &files::b64_encode(&png))?;
                Ok(format!("Captura de {w}×{h} en {FOLDER}/{}. Ábrela para verla; las coordenadas de las acciones son las de esta imagen.", a.name))
            }
            "computer_click" => {
                let (x, y) = (f("x"), f("y"));
                if x < 0.0 || y < 0.0 {
                    return Err("Faltan x e y (de tu última captura)".into());
                }
                port.click(x, y, args.get("button").and_then(Value::as_str).unwrap_or("left"), args.get("double").and_then(Value::as_bool).unwrap_or(false))?;
                Ok("Hecho. Haz otra captura para comprobar el resultado.".into())
            }
            "computer_scroll" => {
                port.scroll(f("x").max(0.0), f("y").max(0.0), args.get("amount").and_then(Value::as_i64).unwrap_or(3).clamp(-30, 30) as i32)?;
                Ok("Hecho.".into())
            }
            "computer_type" => {
                let text = args.get("text").and_then(Value::as_str).unwrap_or("");
                if text.chars().count() > MAX_TYPED {
                    return Err(format!("Como mucho {MAX_TYPED} caracteres de una vez"));
                }
                port.type_text(text)?;
                Ok("Escrito.".into())
            }
            "computer_key" => {
                port.keys(args.get("keys").and_then(Value::as_str).unwrap_or(""))?;
                Ok("Hecho.".into())
            }
            other => Err(format!("Herramienta desconocida: {other}")),
        }
    }

    pub(super) fn computer_tool_defs() -> Vec<Value> {
        let obj = |props: Value, required: &[&str]| json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false });
        vec![
            json!({ "name": "computer_screenshot", "description": "Computer Use (only if the user turned it on for you): saves a PNG of the user's screen into your adjuntos/ folder. Look at it before each action; coordinates are in that image.", "inputSchema": obj(json!({}), &[]) }),
            json!({ "name": "computer_click", "description": "Computer Use: clicks at x, y of your last screenshot. button: left (default), right or middle; double: true for a double click.", "inputSchema": obj(json!({ "x": { "type": "number" }, "y": { "type": "number" }, "button": { "type": "string", "enum": ["left", "right", "middle"] }, "double": { "type": "boolean" } }), &["x", "y"]) }),
            json!({ "name": "computer_scroll", "description": "Computer Use: scrolls at x, y; amount > 0 scrolls down, < 0 up (in wheel notches).", "inputSchema": obj(json!({ "x": { "type": "number" }, "y": { "type": "number" }, "amount": { "type": "integer" } }), &["x", "y", "amount"]) }),
            json!({ "name": "computer_type", "description": "Computer Use: types text where the keyboard focus is.", "inputSchema": obj(json!({ "text": { "type": "string" } }), &["text"]) }),
            json!({ "name": "computer_key", "description": "Computer Use: presses a key or combination: enter, tab, esc, ctrl+c, alt+tab, win+r, f5…", "inputSchema": obj(json!({ "keys": { "type": "string" } }), &["keys"]) }),
        ]
    }
}
