//! Real Link and Shop Pay connections and guarded purchases. Provider credentials stay native.
mod runtime;
use super::{
    parse_caller,
    store::{self, now_ms},
    Team, TeamState,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path, sync::Arc};

pub trait WalletPort: Send + Sync {
    fn call(
        &self,
        root: &Path,
        provider: &str,
        operation: &str,
        args: &Value,
    ) -> Result<Value, String>;
}
#[derive(Default)]
pub struct WalletState {
    pub(super) port: Option<Arc<dyn WalletPort>>,
    connections: HashMap<String, WalletConnection>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletConnection {
    pub provider: String,
    pub status: String,
    pub email: Option<String>,
    pub verification_url: Option<String>,
    pub code: Option<String>,
    pub expires_at: Option<u64>,
    pub interval: u64,
}
fn disconnected(provider: &str) -> WalletConnection {
    WalletConnection {
        provider: provider.into(),
        status: "disconnected".into(),
        email: None,
        verification_url: None,
        code: None,
        expires_at: None,
        interval: 5,
    }
}
fn provider(provider: &str) -> Result<(), String> {
    super::vault::wallet_provider(provider)
        .map(|_| ())
        .ok_or_else(|| "Elige Link o Shop Pay".into())
}
fn owner(caller: &str) -> String {
    let (agent, thread) = parse_caller(caller);
    super::lane(agent, thread)
}
pub(super) fn provider_url(provider: &str, raw: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(raw)
        .map_err(|_| "El proveedor no devolvió una dirección de autorización válida")?;
    let allowed = match provider {
        "link" => {
            ["login.link.com", "app.link.com", "link.com"].contains(&url.host_str().unwrap_or(""))
        }
        "shop_pay" => [
            "accounts.shop.app",
            "accounts.shop.com",
            "shop.app",
            "shop.com",
        ]
        .contains(&url.host_str().unwrap_or("")),
        _ => false,
    };
    if !allowed || !super::browser_security::secure_page(raw) {
        return Err("La dirección de autorización no pertenece al proveedor esperado".into());
    }
    Ok(raw.into())
}
pub(super) fn safe(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(key, _)| {
                    !matches!(
                        key.as_str(),
                        "access_token"
                            | "refresh_token"
                            | "device_code"
                            | "token"
                            | "credential"
                            | "credentials"
                            | "card"
                            | "cvc"
                            | "cvv"
                            | "number"
                            | "authorization"
                            | "credentials_path"
                            | "credential_output_file"
                            | "card_output_file"
                            | "_next"
                    )
                })
                .map(|(key, v)| (key.clone(), safe(v)))
                .collect(),
        ),
        Value::Array(list) => Value::Array(list.iter().map(safe).collect()),
        _ => value.clone(),
    }
}
pub(super) fn money(amount: u64, currency: &str) -> String {
    let digits = match currency {
        "BIF" | "CLP" | "DJF" | "GNF" | "ISK" | "JPY" | "KMF" | "KRW" | "PYG" | "RWF" | "UGX"
        | "VND" | "VUV" | "XAF" | "XOF" | "XPF" => 0,
        "BHD" | "IQD" | "JOD" | "KWD" | "LYD" | "OMR" | "TND" => 3,
        "CLF" | "UYW" => 4,
        _ => 2,
    };
    if digits == 0 {
        format!("{amount} {currency}")
    } else {
        let scale = 10u64.pow(digits);
        format!(
            "{}.{:0width$} {currency}",
            amount / scale,
            amount % scale,
            width = digits as usize
        )
    }
}
fn secure_merchant(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw).map_err(|_| "Indica la dirección HTTPS del comercio")?;
    let host = url.host_str().ok_or("Falta el dominio del comercio")?;
    if !super::browser_security::secure_page(raw)
        || !host.contains('.')
        || host.parse::<std::net::IpAddr>().is_ok()
        || host.ends_with(".localhost")
        || host.ends_with(".local")
    {
        return Err("Los pagos requieren el dominio HTTPS público del comercio".into());
    }
    Ok(url)
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct WalletPurchase {
    pub id: String,
    pub provider: String,
    pub caller: String,
    pub merchant: String,
    pub url: String,
    pub amount: u64,
    pub currency: String,
    pub context: String,
    pub key: String,
    pub remote_id: String,
    pub state: String,
    pub test: bool,
}
#[derive(Clone, Serialize, Deserialize)]
struct CheckoutAttempt {
    shop: String,
    id: String,
    state: String,
}
#[derive(Default, Serialize, Deserialize)]
struct Ledger {
    purchases: Vec<WalletPurchase>,
    checkouts: Vec<CheckoutAttempt>,
}
fn load(root: &Path) -> Result<Ledger, String> {
    match std::fs::read(root.join("wallet-purchases.json")) {
        Ok(raw) => serde_json::from_slice(&raw).map_err(|_| {
            "No se puede verificar el registro de compras. No se enviará otro pago".into()
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Ledger::default()),
        Err(_) => Err("No se pudo leer el registro de compras".into()),
    }
}
fn save(root: &Path, ledger: &Ledger) -> Result<(), String> {
    store::write_atomic(
        &root.join("wallet-purchases.json"),
        &serde_json::to_vec_pretty(ledger)
            .map_err(|_| "No se pudo guardar el registro de compras")?,
    )
}

impl Team {
    fn wallet_call(
        &self,
        provider_name: &str,
        operation: &str,
        args: &Value,
    ) -> Result<Value, String> {
        provider(provider_name)?;
        // Serializes token refresh and credential-file handoffs, including UI polling and bot calls.
        let guard = self.wallets.lock();
        let port = guard
            .port
            .clone()
            .unwrap_or_else(|| Arc::new(runtime::NativeWalletPort));
        port.call(&self.paths.root, provider_name, operation, args)
    }
    fn connection(&self, p: &str, raw: &Value) -> Result<WalletConnection, String> {
        let mut view = disconnected(p);
        if raw["authenticated"] == true || raw["signed_in"] == true {
            let access = if p == "link" && raw.get("scope").is_none() {
                self.wallet_call(p, "status", &json!({}))?
            } else {
                raw.clone()
            };
            if p == "link"
                && !access["scope"]
                    .as_str()
                    .unwrap_or("")
                    .split_whitespace()
                    .any(|s| s == "payment_methods.agentic")
            {
                return Err("Link no autorizó los pagos. Desconecta y vuelve a conectar la cuenta concediendo acceso a pagos".into());
            }
            let account = self.wallet_call(p, "account", &json!({}))?;
            let email = account["email"]
                .as_str()
                .or(account["buyer"]["email"].as_str())
                .filter(|s| !s.trim().is_empty())
                .ok_or("El proveedor no confirmó el correo de la cuenta")?;
            view.status = "connected".into();
            view.email = Some(email.into());
            let _guard = self.wallets.lock();
            if !self
                .vault_list()
                .iter()
                .any(|item| item.kind == p && item.username.eq_ignore_ascii_case(email))
            {
                self.vault_save_wallet("", p, email)?;
            }
        } else {
            let pending = if raw["pending"].is_object() {
                &raw["pending"]
            } else {
                raw
            };
            let url = pending["verification_uri_complete"]
                .as_str()
                .or(pending["verification_url_complete"].as_str())
                .or(pending["verification_url"].as_str())
                .or(pending["verification_uri"].as_str());
            let code = pending["phrase"].as_str().or(pending["user_code"].as_str());
            if let (Some(url), Some(code)) = (url, code) {
                view.status = "pending".into();
                view.verification_url = Some(provider_url(p, url)?);
                view.code = Some(code.chars().take(160).collect());
                view.interval = pending["interval"].as_u64().unwrap_or(5).clamp(3, 30);
                view.expires_at = pending["expires_at"]
                    .as_u64()
                    .map(|s| {
                        if s > 10_000_000_000 {
                            s
                        } else {
                            s.saturating_mul(1000)
                        }
                    })
                    .or_else(|| {
                        pending["expires_at"]
                            .as_str()
                            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                            .map(|t| t.timestamp_millis().max(0) as u64)
                    })
                    .or_else(|| pending["expires_in"].as_u64().map(|s| now_ms() + s * 1000));
            } else if raw["pending"] == true {
                if let Some(previous) = self
                    .wallets
                    .lock()
                    .connections
                    .get(p)
                    .filter(|v| v.status == "pending")
                {
                    view = previous.clone();
                }
            }
        }
        self.wallets
            .lock()
            .connections
            .insert(p.into(), view.clone());
        Ok(view)
    }
    pub fn wallet_connect(&self, p: &str) -> Result<WalletConnection, String> {
        let raw = self.wallet_call(p, "connect", &json!({}))?;
        self.connection(p, &raw)
    }
    pub fn wallet_status(&self, p: &str, poll: bool) -> Result<WalletConnection, String> {
        let raw = self.wallet_call(p, if poll { "poll" } else { "status" }, &json!({}))?;
        self.connection(p, &raw)
    }
    pub fn wallet_disconnect(&self, p: &str) -> Result<(), String> {
        self.wallet_call(p, "disconnect", &json!({}))?;
        self.wallets
            .lock()
            .connections
            .insert(p.into(), disconnected(p));
        Ok(())
    }
    pub(super) fn wallet_purchase(&self, caller: &str, id: &str) -> Result<WalletPurchase, String> {
        let _guard = self.wallets.lock();
        load(&self.paths.root)?
            .purchases
            .into_iter()
            .find(|p| p.id == id && p.caller == owner(caller))
            .ok_or_else(|| "No existe esa solicitud de pago para este bot y conversación".into())
    }
    fn update_purchase(&self, p: &WalletPurchase) -> Result<(), String> {
        let _guard = self.wallets.lock();
        let mut ledger = load(&self.paths.root)?;
        let item = ledger
            .purchases
            .iter_mut()
            .find(|x| x.id == p.id)
            .ok_or("No existe la solicitud de pago")?;
        *item = p.clone();
        save(&self.paths.root, &ledger)
    }
    fn purchase_args(p: &WalletPurchase) -> Value {
        json!({"merchant":p.merchant,"url":p.url,"amount":p.amount,"currency":p.currency,"context":p.context,"key":p.key,"test":p.test})
    }
    fn create_remote(&self, p: &mut WalletPurchase) -> Result<Value, String> {
        p.state = "creating".into();
        self.update_purchase(p)?;
        match self.wallet_call(&p.provider, "payment_create", &Self::purchase_args(p)) {
            Ok(raw) => {
                p.remote_id=raw["id"].as_str().filter(|s|!s.is_empty()).ok_or("El proveedor no confirmó el identificador de la solicitud; conserva esta compra y revisa su estado")?.into();
                p.state = "pending".into();
                self.update_purchase(p)?;
                Ok(raw)
            }
            Err(e) => {
                p.state = "unknown".into();
                self.update_purchase(p)?;
                Err(format!("{e} Solicitud de Maquina: {}. Consulta wallet_payment con action:status y este purchaseId; se conservará la misma clave de idempotencia.",p.id))
            }
        }
    }
    pub(super) fn tool_wallet_payment(
        self: &Arc<Self>,
        caller: &str,
        args: &Value,
    ) -> Result<Value, String> {
        let action = args["action"].as_str().unwrap_or("");
        if action == "request" {
            let p = args["provider"].as_str().unwrap_or("");
            provider(p)?;
            let url = args["url"].as_str().unwrap_or("");
            secure_merchant(url)?;
            let merchant = args["merchant"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && s.len() <= 240)
                .ok_or("Indica el nombre del comercio")?;
            let amount = args["amount"]
                .as_u64()
                .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
                .ok_or("Indica el total final en unidades menores de la moneda")?;
            let currency = args["currency"].as_str().unwrap_or("").to_ascii_uppercase();
            if currency.len() != 3 || !currency.chars().all(|c| c.is_ascii_uppercase()) {
                return Err("Indica la moneda ISO de tres letras del checkout".into());
            }
            let context = args["context"].as_str().unwrap_or("");
            if !(100..=500).contains(&context.chars().count()) {
                return Err("Describe la compra y su motivo en 100 a 500 caracteres, sin datos personales ni enlaces".into());
            }
            if args["test"] == true && p != "link" {
                return Err(
                    "Shop Pay no ofrece este modo de prueba; no se envió ninguna solicitud".into(),
                );
            }
            let mut purchase = {
                let _guard = self.wallets.lock();
                let mut ledger = load(&self.paths.root)?;
                if let Some(previous) = ledger.purchases.iter().find(|x| {
                    x.caller == owner(caller)
                        && x.provider == p
                        && x.merchant == merchant
                        && x.url == url
                        && x.amount == amount
                        && x.currency == currency
                        && x.context == context
                        && x.test == (args["test"] == true)
                }) {
                    if previous.state == "denied" {
                        return Err("El usuario canceló esta solicitud. No se creará otra para eludir su decisión".into());
                    }
                    return Ok(
                        json!({"purchaseId":previous.id,"status":previous.state,"instruction":"Solicitud existente: consulta wallet_payment action:status con este purchaseId; no crees otra compra."}),
                    );
                }
                let id = uuid::Uuid::new_v4().to_string();
                let value = WalletPurchase {
                    id: id.clone(),
                    provider: p.into(),
                    caller: owner(caller),
                    merchant: merchant.into(),
                    url: url.into(),
                    amount,
                    currency: currency.clone(),
                    context: context.into(),
                    key: id,
                    remote_id: String::new(),
                    state: "review".into(),
                    test: args["test"] == true,
                };
                ledger.purchases.push(value.clone());
                save(&self.paths.root, &ledger)?;
                value
            };
            let (agent, thread) = parse_caller(caller);
            let request = Self::new_request(
                agent,
                thread,
                "approve",
                format!(
                    "¿Solicitar a {} autorización para comprar en {merchant} por {}?{}",
                    super::vault::wallet_provider(p).unwrap().0,
                    money(amount, &currency),
                    if purchase.test {
                        " Es una prueba sin cargo real."
                    } else {
                        ""
                    }
                ),
                vec![],
                Some("maquina_payment".into()),
                Some(
                    json!({"phase":"checkout","purchase":{"title":context,"pageUrl":url,"total":money(amount,&currency),"currency":currency},"acción":"Solicitar aprobación en la billetera","pedido_visible":context}),
                ),
            );
            if !self
                .wait_for_user(request)
                .map(|a| super::browser_security::explicit_approval(&a))
                .unwrap_or(false)
            {
                purchase.state = "denied".into();
                self.update_purchase(&purchase)?;
                return Err(
                    "Solicitud de pago cancelada. No se contactó al proveedor para crearla".into(),
                );
            }
            let raw = self.create_remote(&mut purchase)?;
            return Ok(
                json!({"purchaseId":purchase.id,"provider":p,"request":safe(&raw),"instruction":"Presenta la URL de aprobación al usuario y consulta esta misma solicitud. Aprobar no confirma una compra. Usa browser_fill_wallet para introducir la credencial en el comercio autorizado sin verla."}),
            );
        }
        let mut purchase =
            self.wallet_purchase(caller, args["purchaseId"].as_str().unwrap_or(""))?;
        if matches!(purchase.state.as_str(), "review" | "denied") {
            return Err("Esta solicitud no fue autorizada para enviarse al proveedor".into());
        }
        let raw = match action {
            "status" => {
                if purchase.remote_id.is_empty() {
                    self.create_remote(&mut purchase)?
                } else {
                    self.wallet_call(
                        &purchase.provider,
                        "payment_status",
                        &json!({"id":purchase.remote_id}),
                    )?
                }
            }
            "cancel" => {
                if purchase.remote_id.is_empty() {
                    return Err(
                        "El resultado de creación es incierto. Consulta primero la misma solicitud"
                            .into(),
                    );
                }
                let raw = self.wallet_call(
                    &purchase.provider,
                    "payment_cancel",
                    &json!({"id":purchase.remote_id}),
                )?;
                purchase.state = "cancelled".into();
                self.update_purchase(&purchase)?;
                raw
            }
            "report" => {
                if !matches!(purchase.state.as_str(), "card_claimed" | "filled") {
                    return Err("Solo se puede informar el resultado tras utilizar la credencial de esta solicitud".into());
                }
                let success=args["success"].as_bool().ok_or("Indica success:true solo si el comercio confirmó el pedido; de lo contrario usa false")?;
                let domain = secure_merchant(&purchase.url)?
                    .host_str()
                    .unwrap()
                    .to_string();
                let raw = self.wallet_call(
                    &purchase.provider,
                    "payment_report",
                    &json!({"id":purchase.remote_id,"domain":domain,"success":success}),
                )?;
                purchase.state = if success {
                    "reported_success"
                } else {
                    "reported_failure"
                }
                .into();
                self.update_purchase(&purchase)?;
                raw
            }
            _ => return Err("Usa action request, status, cancel o report".into()),
        };
        Ok(
            json!({"purchaseId":purchase.id,"provider":purchase.provider,"status":purchase.state,"request":safe(&raw),"instruction":"El estado de autorización o del informe no prueba el pago. La confirmación debe venir del comercio."}),
        )
    }
    pub(super) fn wallet_claim_card(
        &self,
        caller: &str,
        id: &str,
    ) -> Result<(WalletPurchase, String, String, String, String), String> {
        let mut p = self.wallet_purchase(caller, id)?;
        if p.state != "pending" || p.remote_id.is_empty() {
            return Err("Esta solicitud no permite recuperar otra credencial. Comprueba su estado; no repitas un pago incierto".into());
        }
        let status = self.wallet_call(&p.provider, "payment_status", &json!({"id":p.remote_id}))?;
        if status["status"] != "approved" {
            return Err("La billetera aún no confirma esta solicitud como approved. Consulta wallet_payment action:status y completa la aprobación o verificación del proveedor; no se recuperó la credencial".into());
        }
        if status["amount"].as_u64().is_some_and(|v| v != p.amount)
            || status["approval_limit"]
                .as_u64()
                .is_some_and(|v| v != p.amount)
            || status["currency"]
                .as_str()
                .is_some_and(|v| !v.eq_ignore_ascii_case(&p.currency))
        {
            return Err("Los términos autorizados por el proveedor no coinciden con esta solicitud de Maquina. No se recuperó la credencial".into());
        }
        // Reserve before the provider issues a credential. A lost response can never trigger a second issue.
        {
            let _guard = self.wallets.lock();
            let mut ledger = load(&self.paths.root)?;
            let saved = ledger
                .purchases
                .iter_mut()
                .find(|v| v.id == id && v.caller == owner(caller))
                .ok_or("No existe la solicitud")?;
            if saved.state != "pending" {
                return Err("La credencial ya se solicitó".into());
            }
            saved.state = "card_claimed".into();
            save(&self.paths.root, &ledger)?;
        }
        p.state = "card_claimed".into();
        let raw = self.wallet_call(&p.provider, "payment_card", &json!({"id":p.remote_id}))?;
        if raw["card"].is_null() {
            p.state = "pending".into();
            self.update_purchase(&p)?;
            return Err("La billetera todavía no entregó una credencial. El usuario debe aprobar la solicitud o completar la verificación; consulta la misma solicitud".into());
        }
        let card = &raw["card"];
        let value = if card["credential"].is_object() {
            &card["credential"]
        } else {
            card
        };
        let s = |keys: &[&str]| -> String {
            keys.iter()
                .find_map(|k| {
                    value.get(k).and_then(|v| {
                        v.as_str()
                            .map(str::to_string)
                            .or_else(|| v.as_u64().map(|n| n.to_string()))
                    })
                })
                .unwrap_or_default()
        };
        let number = s(&["number"]);
        let cvc = s(&["cvc", "cvv"]);
        let month = s(&["exp_month", "expiry_month"])
            .parse::<u32>()
            .unwrap_or(0);
        let year = s(&["exp_year", "expiry_year"]).parse::<u32>().unwrap_or(0);
        let name = s(&["name"]);
        if !(13..=19).contains(&number.len())
            || !number.chars().all(|c| c.is_ascii_digit())
            || !(3..=4).contains(&cvc.len())
            || !cvc.chars().all(|c| c.is_ascii_digit())
            || !(1..=12).contains(&month)
            || year < 2000
        {
            return Err(
                "La billetera devolvió una credencial incompleta. No se rellenó ni se reintentó"
                    .into(),
            );
        }
        let holder = if !name.is_empty() {
            name
        } else {
            card["billing_address"]["name"]
                .as_str()
                .unwrap_or("")
                .to_string()
        };
        Ok((
            p,
            number,
            holder,
            format!("{month:02}/{:02}", year % 100),
            cvc,
        ))
    }
    pub(super) fn wallet_mark_filled(&self, mut p: WalletPurchase) -> Result<(), String> {
        p.state = "filled".into();
        self.update_purchase(&p)
    }

    pub(super) fn tool_wallet_shop(
        self: &Arc<Self>,
        caller: &str,
        args: &Value,
    ) -> Result<Value, String> {
        let action = args["action"].as_str().unwrap_or("");
        let body = args.get("arguments").cloned().unwrap_or(json!({}));
        const READ_WRITE: &[&str] = &[
            "search_catalog",
            "lookup_catalog",
            "get_product",
            "get_account",
            "create_cart",
            "get_cart",
            "update_cart",
            "create_checkout",
            "get_checkout",
            "update_checkout",
            "search_orders",
            "get_order",
        ];
        if READ_WRITE.contains(&action) {
            if body.get("include").is_some() || body.get("credential").is_some() {
                return Err(
                    "Esta operación no acepta credenciales ni recuperación de tarjetas".into(),
                );
            }
            let mut body = body;
            if matches!(
                action,
                "create_cart" | "update_cart" | "create_checkout" | "update_checkout"
            ) {
                if body["meta"]["idempotency-key"]
                    .as_str()
                    .and_then(|s| uuid::Uuid::parse_str(s).ok())
                    .is_none()
                {
                    return Err("Las modificaciones requieren meta con idempotency-key UUID. Conserva la misma clave y argumentos para recuperar una operación incierta".into());
                }
                // A full update must preserve the opaque instruments returned by Shop. Hydrate the
                // exact native objects only when the model's redacted copies match the fresh read.
                if action == "update_checkout"
                    && body["checkout"]["payment"].get("instruments").is_some()
                {
                    let current = self.wallet_call(
                        "shop_pay",
                        "shop:get_checkout",
                        &json!({"shop":body["shop"],"id":body["id"]}),
                    )?;
                    let checkout = current.get("checkout").unwrap_or(&current);
                    let instruments = &checkout["payment"]["instruments"];
                    if safe(instruments) != body["checkout"]["payment"]["instruments"] {
                        return Err("Los instrumentos del checkout cambiaron. Lee get_checkout y conserva los instrumentos ofrecidos; la selección final se confirma con complete_checkout".into());
                    }
                    body["checkout"]["payment"]["instruments"] = instruments.clone();
                } else if action == "create_checkout"
                    && body["checkout"]["payment"].get("instruments").is_some()
                {
                    return Err("Crea el checkout sin inventar instrumentos de pago; usa los que devuelva Shop".into());
                }
            }
            return self
                .wallet_call("shop_pay", &format!("shop:{action}"), &body)
                .map(|v| safe(&v));
        }
        if action != "complete_checkout" {
            return Err(
                "Operación de Shop no admitida. Usa las operaciones publicadas por wallet_shop"
                    .into(),
            );
        }
        let shop = body["shop"].as_str().unwrap_or("");
        secure_merchant(&format!("https://{shop}"))?;
        if shop.contains(['/', ':', '@', '?', '#']) {
            return Err("Usa el dominio exacto seller.domain, sin ruta".into());
        }
        let id = body["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Falta el identificador exacto del checkout")?;
        let instrument_id = body["instrumentId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("El usuario debe elegir un instrumento ofrecido por el checkout")?;
        let get = json!({"shop":shop,"id":id});
        let current = self.wallet_call("shop_pay", "shop:get_checkout", &get)?;
        let checkout = current.get("checkout").unwrap_or(&current);
        if checkout["status"] != "ready_for_complete" {
            return Ok(
                json!({"checkout":safe(checkout),"instruction":"No se puede completar este checkout. Resuelve los mensajes o entrega continue_url al usuario; no cambies a otra compra ni a una solicitud de tarjeta para eludirlo."}),
            );
        }
        let instrument = checkout["payment"]["instruments"]
            .as_array()
            .and_then(|v| v.iter().find(|v| v["id"] == instrument_id))
            .cloned()
            .ok_or("Ese instrumento no está ofrecido por el checkout actual")?;
        let total = checkout["totals"]
            .as_array()
            .and_then(|v| v.iter().find(|v| v["type"] == "total"))
            .and_then(|v| v["amount"].as_u64())
            .ok_or("El checkout no confirmó su total")?;
        let currency = checkout["currency"]
            .as_str()
            .filter(|s| s.len() == 3)
            .ok_or("El checkout no confirmó su moneda")?;
        {
            let _guard = self.wallets.lock();
            let mut ledger = load(&self.paths.root)?;
            if ledger
                .checkouts
                .iter()
                .any(|c| c.shop == shop && c.id == id)
            {
                return Err("Este checkout ya se revisó o envió. No se volverá a completar: consulta get_checkout para reconciliar el resultado y entrega continue_url si hace falta".into());
            }
            ledger.checkouts.push(CheckoutAttempt {
                shop: shop.into(),
                id: id.into(),
                state: "review".into(),
            });
            save(&self.paths.root, &ledger)?;
        }
        let (agent, thread) = parse_caller(caller);
        let description = instrument["display"]["description"]
            .as_str()
            .unwrap_or(instrument_id);
        let request = Self::new_request(
            agent,
            thread,
            "approve",
            format!(
                "¿Completar la compra en {shop} por {} con {description}?",
                money(total, currency)
            ),
            vec![],
            Some("maquina_payment".into()),
            Some(
                json!({"phase":"purchase","purchase":{"title":"Pedido con Shop Pay","pageUrl":format!("https://{shop}"),"total":money(total,currency),"currency":currency},"pedido_visible":safe(checkout).to_string(),"acción":format!("Pagar con {description}")}),
            ),
        );
        if !self
            .wait_for_user(request)
            .map(|v| super::browser_security::explicit_approval(&v))
            .unwrap_or(false)
        {
            return Err("Compra cancelada. No se envió complete_checkout".into());
        }
        let refreshed = self.wallet_call("shop_pay", "shop:get_checkout", &get)?;
        if refreshed != current {
            return Err("El checkout cambió durante la aprobación. No se envió ningún pago. Revisa el checkout con el usuario".into());
        }
        {
            let _guard = self.wallets.lock();
            let mut ledger = load(&self.paths.root)?;
            let entry = ledger
                .checkouts
                .iter_mut()
                .find(|c| c.shop == shop && c.id == id)
                .ok_or("No existe el registro de checkout")?;
            if entry.state != "review" {
                return Err("El checkout ya se envió; consulta su estado".into());
            }
            entry.state = "submitted".into();
            save(&self.paths.root, &ledger)?;
        }
        let mut instrument = instrument;
        instrument["selected"] = json!(true);
        self.wallet_call("shop_pay","shop:complete_checkout",&json!({"shop":shop,"id":id,"checkout":{"payment":{"instruments":[instrument]}}})).map(|v|safe(&v)).map_err(|e|format!("{e} El envío no se repetirá. Consulta get_checkout; solo completed con order confirma la compra."))
    }
    pub(super) fn wallet_tool_defs() -> Vec<Value> {
        vec![
            json!({"name":"wallet_payment","description":"Create a real Link or Shop Pay spend request for a browser card checkout. Maquina requires explicit user approval; then the provider separately approves the exact merchant and amount. Keep the same purchaseId on pending, requires_action or uncertain results. Status/approval/report success is not proof of merchant payment. Use browser_fill_wallet to fill without seeing the card. Shop stores with UCP use wallet_shop instead; never switch paths after a failure.","inputSchema":{"type":"object","properties":{"action":{"type":"string","enum":["request","status","cancel","report"]},"provider":{"type":"string","enum":["link","shop_pay"]},"purchaseId":{"type":"string"},"merchant":{"type":"string"},"url":{"type":"string"},"amount":{"type":"integer","description":"Observed final total, including shipping and taxes, in the checkout currency's minor units."},"currency":{"type":"string"},"context":{"type":"string","description":"100–500 characters describing the observed purchase and reason; no personal information or URLs."},"test":{"type":"boolean","description":"Link only: test credentials, no real charge. Never usable for a live purchase."},"success":{"type":"boolean","description":"Report only: true only after the merchant confirms the order."}},"required":["action"]}}),
            json!({"name":"wallet_shop","description":"Official Shop catalog, account, carts, checkout and orders using the connected Shop Pay account. action is the official MCP tool name. arguments is its complete JSON object. Creates/updates require meta:{\"idempotency-key\":UUID}; preserve the same arguments/key for recovery. complete_checkout instead accepts {shop,id,instrumentId}; Maquina fetches the current order and exact instrument, requires explicit one-use approval and never submits that checkout twice. Only completed with order confirms purchase. Return continue_url for escalation; never fall back to spend requests after failed UCP checkout. Tokens and card credentials are kept out of results.","inputSchema":{"type":"object","properties":{"action":{"type":"string","enum":["search_catalog","lookup_catalog","get_product","get_account","create_cart","get_cart","update_cart","create_checkout","get_checkout","update_checkout","complete_checkout","search_orders","get_order"]},"arguments":{"type":"object"}},"required":["action","arguments"]}}),
        ]
    }
}

#[tauri::command]
pub async fn team_wallet_connect(
    state: tauri::State<'_, TeamState>,
    provider: String,
) -> Result<WalletConnection, String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || team.wallet_connect(&provider))
        .await
        .map_err(|_| "No se pudo iniciar la conexión".to_string())?
}
#[tauri::command]
pub async fn team_wallet_status(
    state: tauri::State<'_, TeamState>,
    provider: String,
    poll: Option<bool>,
) -> Result<WalletConnection, String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        team.wallet_status(&provider, poll.unwrap_or(false))
    })
    .await
    .map_err(|_| "No se pudo comprobar la conexión".to_string())?
}
#[tauri::command]
pub async fn team_wallet_disconnect(
    state: tauri::State<'_, TeamState>,
    provider: String,
) -> Result<(), String> {
    let team = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || team.wallet_disconnect(&provider))
        .await
        .map_err(|_| "No se pudo desconectar la cuenta".to_string())?
}
