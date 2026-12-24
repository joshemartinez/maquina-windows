//! The real views of the bots' browser (see `team::browser_tools`): one Chromium view per bot tab, labelled
//! `bot-browser-<agent>` for tab 1 and `bot-browser-<agent>-<n>` for the rest. These remote pages receive no IPC
//! capability and cannot call Maquina's commands.

use crate::team::browser_tools::BrowserPort;
use tauri::{AppHandle, Manager};

pub struct BotBrowser {
    pub app: AppHandle,
}

/// The window label of one tab: tab 1 keeps the label it always had.
fn label(agent: &str, tab: u32) -> String {
    if tab <= 1 {
        format!("bot-browser-{agent}")
    } else {
        format!("bot-browser-{agent}-{tab}")
    }
}

impl BotBrowser {
    /// Runs a page script in one tab and answers with its result.
    fn run(&self, agent: &str, tab: u32, js: &str) -> Result<String, String> {
        crate::browser::run_script(&self.app, &label(agent, tab), js.to_string())
    }

    /// Keeps the known trackers out of a bot tab: pages load faster and without third-party noise.
    /// A CDP method the platform does not support is ignored, so this degrades to "no blocking".
    fn block_trackers(&self, l: &str) {
        let _ = crate::browser::cdp(&self.app, l, "Network.enable", "{}");
        let _ = crate::browser::cdp(&self.app, l, "Network.setBlockedURLs", &blocked_urls_params(&tracker_block_rules()));
    }

    fn fill_vault_field(&self, agent: &str, tab: u32, script: &str, value: &str) -> Result<(), String> {
        let argument = serde_json::to_string(value).map_err(|_| "No se pudo preparar el dato protegido".to_string())?;
        let raw = self.run(agent, tab, &format!("({script})({argument})"))?;
        if serde_json::from_str::<serde_json::Value>(&raw).ok().and_then(|v| v.as_str().map(str::to_string)).as_deref() != Some("ok") {
            return Err("El formulario o el dominio cambió. No se enviaron datos de la bóveda a ese campo.".into());
        }
        Ok(())
    }
}

impl BrowserPort for BotBrowser {
    fn open(&self, agent: &str, tab: u32, title: &str, url: &str) -> Result<(), String> {
        let l = label(agent, tab);
        if self.app.get_webview(&l).is_some() {
            crate::browser::navigate(&self.app, &l, url)?;
        } else {
            let _ = title;
            // The same Chromium view is controlled by the bot and shown in its side panel.
            // Preload it hidden so browser tools also work while another panel is selected.
            tauri::async_runtime::block_on(crate::net_ops::navigate_child_webview(self.app.clone(), l.clone(), url.to_string()))?;
            tauri::async_runtime::block_on(crate::net_ops::sync_child_webview(
                self.app.clone(), l.clone(), url.to_string(), 0.0, 0.0, 1100.0, 780.0, Some(false), Some(true), None,
            ))?;
        }
        self.block_trackers(&l);
        // let the page start loading before the bot reads it
        std::thread::sleep(std::time::Duration::from_millis(1500));
        Ok(())
    }

    fn script(&self, agent: &str, tab: u32, js: &str) -> Result<String, String> {
        self.run(agent, tab, js)
    }

    fn screenshot(&self, agent: &str, tab: u32) -> Result<Vec<u8>, String> {
        crate::browser::snapshot(&self.app, &label(agent, tab)).ok_or_else(|| "No se pudo capturar el navegador".into())
    }

    fn back(&self, agent: &str, tab: u32) -> Result<(), String> {
        crate::browser::act(&self.app, &label(agent, tab), "back")
    }

    fn show(&self, agent: &str) -> Result<(), String> {
        if self.app.get_webview(&label(agent, 1)).is_none() { return Err("Tu navegador no está abierto: usa browser_open".into()); }
        use tauri::Emitter;
        self.app.emit("bot-browser-show", serde_json::json!({ "agentId": agent })).map_err(|e| e.to_string())
    }

    fn current_url(&self, agent: &str, tab: u32) -> Option<String> {
        self.app.get_webview(&label(agent, tab))?;
        crate::browser::status(&self.app, &label(agent, tab)).map(|s| s.url)
    }

    fn tab_status(&self, agent: &str, tab: u32) -> Option<(String, String)> {
        if self.app.get_webview(&label(agent, tab)).is_none() { return None; }
        crate::browser::status(&self.app, &label(agent, tab)).map(|s| (s.url, s.title))
    }

    fn tab_open(&self, agent: &str, tab: u32, title: &str, url: &str) -> Result<(), String> {
        self.open(agent, tab, title, url)
    }

    fn tab_close(&self, agent: &str, tab: u32) -> Result<(), String> {
        tauri::async_runtime::block_on(crate::net_ops::close_child_webview(self.app.clone(), label(agent, tab)))
    }

    fn click_trusted(&self, agent: &str, tab: u32, js: &str) -> Result<String, String> {
        // the prepare script scrolls the element into view, focuses it and answers with its center in viewport coords
        let raw = self.run(agent, tab, js)?;
        let v = serde_json::from_str::<serde_json::Value>(&raw).map_err(|_| "La página no respondió".to_string())?;
        let x = v["x"].as_f64().ok_or("El elemento no está a la vista")?;
        let y = v["y"].as_f64().ok_or("El elemento no está a la vista")?;
        crate::browser::cdp_click(&self.app, &label(agent, tab), x, y)?;
        Ok("ok".into())
    }

    fn type_trusted(&self, agent: &str, tab: u32, js: &str, text: &str, submit: bool) -> Result<String, String> {
        // the prepare script scrolls the field into view, focuses it and selects what is there, so typing replaces it
        let raw = self.run(agent, tab, js)?;
        let v = serde_json::from_str::<serde_json::Value>(&raw).map_err(|_| "La página no respondió".to_string())?;
        if v.as_str() != Some("ok") {
            return Err("El campo no está a la vista".into());
        }
        crate::browser::cdp_type(&self.app, &label(agent, tab), text, submit)?;
        Ok("ok".into())
    }

    fn fill_login(&self, agent: &str, tab: u32, prepare: &str, focus_user: &str, focus_pass: &str, username: &str, password: &str) -> Result<String, String> {
        // Assign only inside the validated document; keyboard events could spill secrets after navigation.
        let raw = self.run(agent, tab, prepare)?;
        let v = serde_json::from_str::<serde_json::Value>(&raw).map_err(|_| "La página no respondió".to_string())?;
        let user = v["user"].as_bool().unwrap_or(false);
        let pass = v["pass"].as_bool().unwrap_or(false);
        let code = v["code"].as_bool().unwrap_or(false);
        if !user && !pass {
            // a 2FA page: the caller generates the code and fills it; nothing to type here
            return if code { Ok("code".into()) } else { Err("La página no pide usuario ni contraseña".into()) };
        }
        if user {
            self.fill_vault_field(agent, tab, focus_user, username)?;
        }
        if pass {
            self.fill_vault_field(agent, tab, focus_pass, password)?;
        }
        Ok(match (user, pass) {
            (true, true) => "user+pass".into(),
            (true, false) => "user".into(),
            _ => "pass".into(),
        })
    }

    fn fill_code(&self, agent: &str, tab: u32, focus: &str, code: &str) -> Result<(), String> {
        self.fill_vault_field(agent, tab, focus, code)
    }

    fn press_key(&self, agent: &str, tab: u32, combo: &str) -> Result<(), String> {
        crate::browser::cdp_key(&self.app, &label(agent, tab), combo)
    }

    fn hover(&self, agent: &str, tab: u32, js: &str) -> Result<(), String> {
        let raw = self.run(agent, tab, js)?;
        let v = serde_json::from_str::<serde_json::Value>(&raw).map_err(|_| "La página no respondió".to_string())?;
        let x = v["x"].as_f64().ok_or("El elemento no está a la vista")?;
        let y = v["y"].as_f64().ok_or("El elemento no está a la vista")?;
        crate::browser::cdp_hover(&self.app, &label(agent, tab), x, y)
    }

    fn drag(&self, agent: &str, tab: u32, js: &str) -> Result<(), String> {
        let raw = self.run(agent, tab, js)?;
        let v = serde_json::from_str::<serde_json::Value>(&raw).map_err(|_| "La página no respondió".to_string())?;
        let x1 = v["x1"].as_f64().ok_or("Los elementos no están a la vista")?;
        let y1 = v["y1"].as_f64().ok_or("Los elementos no están a la vista")?;
        let x2 = v["x2"].as_f64().ok_or("Los elementos no están a la vista")?;
        let y2 = v["y2"].as_f64().ok_or("Los elementos no están a la vista")?;
        crate::browser::cdp_drag(&self.app, &label(agent, tab), x1, y1, x2, y2)
    }

    fn upload(&self, agent: &str, tab: u32, id: u64, path: &str) -> Result<(), String> {
        crate::browser::cdp_upload(&self.app, &label(agent, tab), id, path)
    }

    fn fill_card(&self, agent: &str, tab: u32, prepare: &str, focus: [&str; 4], number: &str, holder: &str, expiry: &str, cvc: &str) -> Result<String, String> {
        // Fill each validated field atomically, without keyboard submission or navigation commands.
        let raw = self.run(agent, tab, prepare)?;
        let v = serde_json::from_str::<serde_json::Value>(&raw).map_err(|_| "La página no respondió".to_string())?;
        let found = ["number", "name", "exp", "cvc"].map(|k| v[k].as_bool().unwrap_or(false));
        if !found[0] {
            return Err("La página no pide el número de tarjeta".into());
        }
        let values = [number, holder, expiry, cvc];
        let mut filled = Vec::new();
        for (i, ok) in found.iter().enumerate() {
            if !ok {
                continue;
            }
            self.fill_vault_field(agent, tab, focus[i], values[i])?;
            filled.push(["number", "holder", "expiry", "cvc"][i]);
        }
        Ok(filled.join(","))
    }
}

/* ---------- rastreadores fuera de las pestañas de los bots ---------- */

/// Los rastreadores, anuncios y telemetría que las pestañas de los bots no descargan: la página
/// carga más rápido y sin ruido de terceros. Solo dominios de rastreo, nunca infraestructura que
/// las páginas necesitan (CDN de contenido, fuentes, APIs o el propio facebook.com, cuyo píxel
/// vive en connect.facebook.net).
pub fn tracker_block_rules() -> Vec<String> {
    [
        // analítica y anuncios de Google
        "google-analytics.com", "analytics.google.com", "googletagmanager.com", "doubleclick.net",
        "googlesyndication.com", "googleadservices.com", "adservice.google.com", "2mdn.net",
        // píxeles de redes
        "connect.facebook.net", "bat.bing.com", "clarity.ms", "analytics.tiktok.com", "ads.tiktok.com",
        "px.ads.linkedin.com", "snap.licdn.com", "analytics.twitter.com", "static.ads-twitter.com",
        // analítica y grabación de sesiones
        "hotjar.com", "mixpanel.com", "mxpnl.com", "segment.com", "amplitude.com", "heapanalytics.com",
        "kissmetrics.io", "kissmetrics.com", "statcounter.com", "quantserve.com", "quantcast.com",
        "scorecardresearch.com", "chartbeat.com", "chartbeat.net", "plausible.io", "matomo.cloud",
        "js-agent.newrelic.com", "nr-data.net", "sentry.io", "sentry-cdn.com", "fullstory.com",
        "logrocket.com", "logrocket.io", "mouseflow.com", "luckyorange.com", "inspectlet.com",
        "smartlook.com", "crazyegg.com", "mc.yandex.ru", "mc.yandex.com", "hm.baidu.com", "cnzz.com",
        // redes de anuncios
        "criteo.com", "criteo.net", "taboola.com", "outbrain.com", "pubmatic.com", "rubiconproject.com",
        "adnxs.com", "casalemedia.com", "openx.net", "smartadserver.com", "teads.tv", "adform.net",
        "adsrvr.org", "agkn.com", "moatads.com", "amazon-adsystem.com", "media.net", "sharethrough.com",
        "sonobi.com", "33across.com", "bidswitch.net", "yieldmo.com", "sitescout.com", "zedo.com",
        "adroll.com",
        // huella del navegador
        "fingerprint.com", "fpjs.io",
    ]
    .iter()
    .map(|d| format!("*.{d}"))
    .collect()
}

/// El JSON de `Network.setBlockedURLs` para el navegador de un bot.
pub fn blocked_urls_params(rules: &[String]) -> String {
    serde_json::json!({ "urls": rules }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracker_rules_are_well_formed_and_unique() {
        let rules = tracker_block_rules();
        assert!(rules.len() >= 40, "una lista corta no cubre los rastreadores comunes: {}", rules.len());
        let mut seen = std::collections::HashSet::new();
        for r in &rules {
            assert!(r.starts_with("*.") && !r.ends_with('.') && !r[2..].contains('*'), "regla mal formada: {r}");
            assert!(seen.insert(r.clone()), "regla repetida: {r}");
        }
        for tracker in [
            "google-analytics.com", "googletagmanager.com", "doubleclick.net", "googlesyndication.com",
            "connect.facebook.net", "bat.bing.com", "clarity.ms", "hotjar.com", "scorecardresearch.com", "criteo.com",
        ] {
            assert!(rules.iter().any(|r| r == &format!("*.{tracker}")), "falta *.{tracker}");
        }
        // nunca se bloquea infraestructura que las páginas necesitan para funcionar
        for needed in [
            "googleapis.com", "gstatic.com", "jsdelivr.net", "cdnjs.cloudflare.com", "unpkg.com", "ampproject.org",
            "cloudflare.com", "facebook.com", "windows.net", "gravatar.com", "fbcdn.net", "baidu.com",
        ] {
            assert!(!rules.iter().any(|r| r[2..].eq_ignore_ascii_case(needed)), "{needed} no debe bloquearse");
        }
    }

    #[test]
    fn blocked_urls_params_is_valid_cdp_json() {
        let params = blocked_urls_params(&tracker_block_rules());
        let value: serde_json::Value = serde_json::from_str(&params).unwrap();
        let urls = value["urls"].as_array().unwrap();
        assert_eq!(urls.len(), tracker_block_rules().len());
        assert!(urls.iter().all(|u| u.as_str().is_some()));
        assert!(blocked_urls_params(&["*.x.test".into()]).contains("*.x.test"));
    }
}
