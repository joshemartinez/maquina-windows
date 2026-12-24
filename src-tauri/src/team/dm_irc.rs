//! Live IRC private messages and Twitch public channel messages, implemented
//! directly from RFC 2812 / IRCv3 and https://dev.twitch.tv/docs/chat/irc.
//! IRC uses a server PASS, not SASL. Twitch requires chat:read + chat:edit.
//! These transports have no history recovery while Maquina is disconnected.

use super::dm::{DmClient, DmConnection, DmMsg};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{Read, Write},
    net::{IpAddr, TcpStream, ToSocketAddrs},
    path::Path,
    sync::{mpsc, Arc, Condvar, Mutex, Weak},
    thread,
    time::{Duration, Instant},
};

const QUEUE_LIMIT: usize = 256;
const MAX_ROOMS: usize = 100;
const SEND_INTERVAL: Duration = Duration::from_millis(1600);
const FILE_LIMIT: &str = "Esta conexión de Maquina solo admite texto; no admite archivos ni DCC";

pub(super) fn valid_user(platform: &str, user: &str) -> bool {
    if platform == "twitch" {
        return !user.is_empty()
            && user.len() <= 25
            && user
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    }
    let mut chars = user.chars();
    let special = |c: char| matches!(c, '[' | ']' | '\\' | '`' | '_' | '^' | '{' | '}' | '|');
    !user.is_empty()
        && user.len() <= 32
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || special(c))
        && chars.all(|c| c.is_ascii_alphanumeric() || special(c) || c == '-')
}

#[derive(Clone)]
struct Config {
    twitch: bool,
    host: String,
    port: u16,
    tls: bool,
    nick: String,
    username: String,
    password: String,
    channel: Option<String>,
}

pub(super) fn client(
    platform: &str,
    token: &str,
    connection: &DmConnection,
) -> Result<Arc<dyn DmClient>, String> {
    let twitch = platform == "twitch";
    if !twitch && platform != "irc" {
        return Err("Transporte IRC desconocido".into());
    }
    let nick = connection.account.trim();
    if !valid_user(platform, nick) {
        return Err(
            "Escribe un apodo IRC válido o el login de Twitch del bot en minúsculas".into(),
        );
    }
    if token.len() > 480 || token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Credencial IRC/Twitch inválida".into());
    }
    let endpoint = if twitch && connection.endpoint.trim().is_empty() {
        "ircs://irc.chat.twitch.tv:6697"
    } else {
        connection.endpoint.trim()
    };
    let url = reqwest::Url::parse(endpoint).map_err(|_| "Usa ircs://servidor:6697".to_string())?;
    let host = url
        .host_str()
        .ok_or("Falta el servidor IRC")?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let local = host.eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    if !matches!(url.scheme(), "irc" | "ircs")
        || (!local && url.scheme() == "irc")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "" | "/")
    {
        return Err("Usa IRC con TLS (ircs://); irc:// solo está disponible en localhost".into());
    }
    let port = url
        .port()
        .unwrap_or(if url.scheme() == "ircs" { 6697 } else { 6667 });
    if twitch && (host != "irc.chat.twitch.tv" || port != 6697 || url.scheme() != "ircs") {
        return Err("Twitch usa ircs://irc.chat.twitch.tv:6697".into());
    }
    let password = if twitch {
        let raw = token.strip_prefix("oauth:").unwrap_or(token);
        if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err("Falta el token OAuth de Twitch con chat:read y chat:edit".into());
        }
        format!("oauth:{raw}")
    } else {
        token.into()
    };
    let username = connection
        .options
        .get("username")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(nick);
    if !username
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        || username.len() > 32
    {
        return Err(
            "El usuario de registro IRC solo admite letras, números, guion y guion bajo".into(),
        );
    }
    if connection
        .options
        .get("sasl")
        .is_some_and(|s| !s.is_empty())
    {
        return Err(
            "Esta conexión IRC admite contraseña de servidor PASS; SASL todavía no está disponible"
                .into(),
        );
    }
    let channel = if twitch {
        let channel = connection
            .options
            .get("channel")
            .map(|s| s.trim_start_matches('#'))
            .ok_or("Escribe el canal público de Twitch en las opciones")?;
        if !valid_user("twitch", channel) {
            return Err("Canal público de Twitch inválido".into());
        }
        Some(format!("#{channel}"))
    } else {
        None
    };
    let config = Config {
        twitch,
        host,
        port,
        tls: url.scheme() == "ircs",
        nick: nick.into(),
        username: username.into(),
        password,
        channel,
    };
    Ok(Arc::new(Irc {
        config,
        shared: Arc::new(Shared {
            state: Mutex::new(State::new()),
            changed: Condvar::new(),
        }),
        worker: Mutex::new(None),
    }))
}

#[derive(Clone, Serialize, Deserialize)]
struct Room {
    user: String,
    channel: Option<String>,
}

#[derive(Clone)]
struct Queued {
    seq: u64,
    text: String,
}
struct Inbox {
    user: String,
    queue: VecDeque<Queued>,
    error: Option<String>,
    ids: HashSet<String>,
    id_order: VecDeque<String>,
}
struct State {
    epoch: String,
    seq: u64,
    connected: bool,
    error: Option<String>,
    rooms: HashMap<String, Inbox>,
}
impl State {
    fn new() -> Self {
        Self {
            epoch: uuid::Uuid::new_v4().to_string(),
            seq: 0,
            connected: false,
            error: None,
            rooms: HashMap::new(),
        }
    }
}
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}
struct Irc {
    config: Config,
    shared: Arc<Shared>,
    worker: Mutex<Option<mpsc::SyncSender<Command>>>,
}
struct Command {
    room: String,
    lines: VecDeque<String>,
    reply: mpsc::Sender<Result<(), String>>,
    deadline: Instant,
}

fn fold(nick: &str) -> String {
    // Conservative matching across networks with different CASEMAPPING rules.
    nick.to_ascii_lowercase()
}

impl Irc {
    fn decode(&self, encoded: &str) -> Result<Room, String> {
        let room: Room = serde_json::from_str(encoded)
            .map_err(|_| "Vuelve a vincular este contacto IRC/Twitch".to_string())?;
        let platform = if self.config.twitch { "twitch" } else { "irc" };
        if !valid_user(platform, &room.user)
            || fold(&room.user) == fold(&self.config.nick)
            || room.channel != self.config.channel
        {
            return Err("Contacto o canal IRC/Twitch inválido".into());
        }
        Ok(room)
    }

    fn register(&self, encoded: &str, user: &str) -> Result<(), String> {
        let room = self.decode(encoded)?;
        if room.user != user {
            return Err("El contacto no coincide con la conversación IRC/Twitch".into());
        }
        let mut state = self
            .shared
            .state
            .lock()
            .map_err(|_| "Estado IRC no disponible")?;
        if state.rooms.contains_key(encoded) {
            return Ok(());
        }
        if state.rooms.len() >= MAX_ROOMS {
            return Err("Se alcanzó el límite de contactos IRC/Twitch".into());
        }
        if state.rooms.values().any(|r| fold(&r.user) == fold(user)) {
            return Err("Ese apodo IRC/Twitch ya está vinculado".into());
        }
        state.rooms.insert(
            encoded.into(),
            Inbox {
                user: user.into(),
                queue: VecDeque::new(),
                error: None,
                ids: HashSet::new(),
                id_order: VecDeque::new(),
            },
        );
        Ok(())
    }

    fn start(&self) -> Result<(), String> {
        let mut worker = self.worker.lock().map_err(|_| "Estado IRC no disponible")?;
        if worker.is_none() {
            let (tx, rx) = mpsc::sync_channel(32);
            let config = self.config.clone();
            let shared = Arc::downgrade(&self.shared);
            thread::Builder::new()
                .name("maquina-irc".into())
                .spawn(move || run(config, shared, rx))
                .map_err(|_| "No se pudo iniciar IRC/Twitch".to_string())?;
            *worker = Some(tx);
        }
        Ok(())
    }
}

impl DmClient for Irc {
    fn ready(&self) -> bool {
        self.shared
            .state
            .lock()
            .map(|s| s.connected)
            .unwrap_or(false)
    }
    fn restore_room(&self, room: &str, user: &str, _: &str) -> Result<(), String> {
        self.register(room, user)
    }
    fn forget_room(&self, room: &str) {
        if let Ok(mut state) = self.shared.state.lock() {
            state.rooms.remove(room);
        }
    }

    fn me(&self) -> Result<(String, String), String> {
        self.start()?;
        let deadline = Instant::now() + Duration::from_secs(45);
        let mut state = self
            .shared
            .state
            .lock()
            .map_err(|_| "Estado IRC no disponible")?;
        loop {
            if state.connected {
                return Ok((self.config.nick.clone(), self.config.nick.clone()));
            }
            if let Some(error) = &state.error {
                return Err(error.clone());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(
                    "IRC/Twitch no confirmó el registro del bot o la entrada al canal".into(),
                );
            }
            state = self
                .shared
                .changed
                .wait_timeout(state, remaining)
                .map_err(|_| "Estado IRC no disponible")?
                .0;
        }
    }

    fn open_dm(&self, user: &str) -> Result<String, String> {
        if !self.ready() {
            return Err("Conecta primero IRC/Twitch".into());
        }
        let room = Room {
            user: user.into(),
            channel: self.config.channel.clone(),
        };
        let encoded = serde_json::to_string(&room).map_err(|e| e.to_string())?;
        self.register(&encoded, user)?;
        Ok(encoded)
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        Ok(user.into())
    }

    fn latest(&self, room: &str) -> Result<String, String> {
        self.decode(room)?;
        let mut state = self
            .shared
            .state
            .lock()
            .map_err(|_| "Estado IRC no disponible")?;
        let inbox = state
            .rooms
            .get_mut(room)
            .ok_or("Vuelve a vincular el contacto IRC/Twitch")?;
        inbox.queue.clear();
        inbox.error = None;
        inbox.ids.clear();
        inbox.id_order.clear();
        Ok(format!("{}:{}", state.epoch, state.seq))
    }

    fn fetch(&self, encoded: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        let room = self.decode(encoded)?;
        let (epoch, seq) = after.rsplit_once(':').ok_or("Cursor IRC/Twitch inválido")?;
        let seq = seq
            .parse::<u64>()
            .map_err(|_| "Cursor IRC/Twitch inválido")?;
        let mut state = self
            .shared
            .state
            .lock()
            .map_err(|_| "Estado IRC no disponible")?;
        if !state.connected {
            return Err(state.error.clone().unwrap_or_else(|| "IRC/Twitch está reconectando; los mensajes durante la desconexión no se pueden recuperar".into()));
        }
        let current_epoch = state.epoch.clone();
        let acknowledged = if epoch == current_epoch { seq } else { 0 };
        let inbox = state
            .rooms
            .get_mut(encoded)
            .ok_or("Vuelve a vincular el contacto IRC/Twitch")?;
        if let Some(error) = &inbox.error {
            return Err(error.clone());
        }
        while inbox.queue.front().is_some_and(|m| m.seq <= acknowledged) {
            inbox.queue.pop_front();
        }
        Ok(inbox
            .queue
            .iter()
            .map(|m| DmMsg {
                id: format!("{current_epoch}:{}", m.seq),
                author: room.user.clone(),
                text: m.text.clone(),
                files: Vec::new(),
            })
            .collect())
    }

    fn send(&self, encoded: &str, text: &str) -> Result<(), String> {
        let room = self.decode(encoded)?;
        if !self.ready() {
            return Err("IRC/Twitch está desconectado; no se envió el mensaje".into());
        }
        if !self
            .shared
            .state
            .lock()
            .map_err(|_| "Estado IRC no disponible")?
            .rooms
            .contains_key(encoded)
        {
            return Err("El contacto IRC/Twitch ya no está vinculado".into());
        }
        let target = room.channel.as_deref().unwrap_or(&room.user);
        let mention = if self.config.twitch {
            format!("@{} ", room.user)
        } else {
            String::new()
        };
        let mut lines = VecDeque::new();
        for line in text.lines() {
            let clean: String = line.chars().filter(|c| !c.is_control()).collect();
            let mut part = String::new();
            for c in clean.chars() {
                if part.len() + c.len_utf8() > 350 {
                    lines.push_back(format!("PRIVMSG {target} :{mention}{part}"));
                    part.clear();
                }
                part.push(c);
            }
            if !part.is_empty() {
                lines.push_back(format!("PRIVMSG {target} :{mention}{part}"));
            }
        }
        if lines.is_empty() {
            return Ok(());
        }
        if lines.len() > 20 {
            return Err("La respuesta IRC/Twitch es demasiado larga (máximo 20 fragmentos); pide una respuesta más breve".into());
        }
        let (tx, rx) = mpsc::channel();
        let command = Command {
            room: encoded.into(),
            lines,
            reply: tx,
            deadline: Instant::now() + Duration::from_secs(40),
        };
        self.worker
            .lock()
            .map_err(|_| "Estado IRC no disponible")?
            .as_ref()
            .ok_or("Conecta primero IRC/Twitch")?
            .try_send(command)
            .map_err(|_| "La cola de envío IRC/Twitch está llena o desconectada")?;
        rx.recv_timeout(Duration::from_secs(45)).map_err(|_| {
            "No se confirmó la escritura IRC/Twitch; no se reintentará automáticamente".to_string()
        })?
    }
    fn send_file(&self, _: &str, _: &Path, _: &str) -> Result<(), String> {
        Err(FILE_LIMIT.into())
    }
    fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        Err(FILE_LIMIT.into())
    }
}

enum Socket {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>),
}
impl Read for Socket {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(s) => s.read(bytes),
            Self::Tls(s) => s.read(bytes),
        }
    }
}
impl Write for Socket {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(s) => s.write(bytes),
            Self::Tls(s) => s.write(bytes),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => s.flush(),
            Self::Tls(s) => s.flush(),
        }
    }
}

fn connect(config: &Config) -> Result<Socket, String> {
    let addresses = (config.host.as_str(), config.port)
        .to_socket_addrs()
        .map_err(|_| "No se pudo resolver el servidor IRC/Twitch")?;
    let mut tcp = None;
    for address in addresses.take(4) {
        if let Ok(stream) = TcpStream::connect_timeout(&address, Duration::from_secs(8)) {
            tcp = Some(stream);
            break;
        }
    }
    let tcp = tcp.ok_or("No se pudo conectar al servidor IRC/Twitch")?;
    tcp.set_read_timeout(Some(Duration::from_millis(250)))
        .map_err(|_| "No se pudo configurar IRC/Twitch")?;
    tcp.set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|_| "No se pudo configurar IRC/Twitch")?;
    if !config.tls {
        return Ok(Socket::Plain(tcp));
    }
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| "No se pudo configurar TLS para IRC/Twitch")?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let name = rustls::pki_types::ServerName::try_from(config.host.clone())
        .map_err(|_| "Nombre TLS del servidor IRC inválido")?;
    let mut session = rustls::ClientConnection::new(Arc::new(tls), name)
        .map_err(|_| "No se pudo iniciar TLS para IRC/Twitch")?;
    tcp.set_read_timeout(Some(Duration::from_secs(8)))
        .map_err(|_| "No se pudo configurar TLS")?;
    let mut tcp = tcp;
    while session.is_handshaking() {
        session
            .complete_io(&mut tcp)
            .map_err(|_| "IRC/Twitch rechazó TLS o el certificado del servidor")?;
    }
    tcp.set_read_timeout(Some(Duration::from_millis(250)))
        .map_err(|_| "No se pudo configurar IRC/Twitch")?;
    Ok(Socket::Tls(Box::new(rustls::StreamOwned::new(
        session, tcp,
    ))))
}

fn write_line(socket: &mut Socket, line: &str) -> Result<(), String> {
    if line.len() > 510 || line.contains(['\r', '\n', '\0']) {
        return Err("Línea IRC inválida o demasiado larga".into());
    }
    socket
        .write_all(line.as_bytes())
        .and_then(|_| socket.write_all(b"\r\n"))
        .and_then(|_| socket.flush())
        .map_err(|_| "Se perdió la conexión IRC/Twitch al escribir".into())
}

#[derive(Debug)]
struct Message {
    tags: HashMap<String, String>,
    prefix: String,
    command: String,
    params: Vec<String>,
}
fn parse(line: &str) -> Option<Message> {
    let mut rest = line.trim_end_matches(['\r', '\n']);
    let mut tags = HashMap::new();
    if let Some(tagged) = rest.strip_prefix('@') {
        let (raw, tail) = tagged.split_once(' ')?;
        for tag in raw.split(';') {
            let (key, value) = tag.split_once('=').unwrap_or((tag, ""));
            tags.insert(key.to_string(), value.to_string());
        }
        rest = tail.trim_start();
    }
    let mut prefix = String::new();
    if let Some(prefixed) = rest.strip_prefix(':') {
        let (raw, tail) = prefixed.split_once(' ')?;
        prefix = raw.into();
        rest = tail.trim_start();
    }
    let (command, tail) = rest.split_once(' ').unwrap_or((rest, ""));
    if command.is_empty() {
        return None;
    }
    rest = tail.trim_start();
    let mut params = Vec::new();
    while !rest.is_empty() {
        if let Some(trailing) = rest.strip_prefix(':') {
            params.push(trailing.to_string());
            break;
        }
        let (param, tail) = rest.split_once(' ').unwrap_or((rest, ""));
        params.push(param.into());
        rest = tail.trim_start();
        if params.len() > 15 {
            return None;
        }
    }
    Some(Message {
        tags,
        prefix,
        command: command.to_ascii_uppercase(),
        params,
    })
}

fn status(shared: &Weak<Shared>, connected: bool, error: Option<String>) {
    if let Some(shared) = shared.upgrade() {
        if let Ok(mut state) = shared.state.lock() {
            state.connected = connected;
            state.error = error;
        }
        shared.changed.notify_all();
    }
}

fn receive(config: &Config, shared: &Weak<Shared>, message: &Message) {
    if message.command != "PRIVMSG"
        || message.params.len() != 2
        || message.tags.contains_key("batch")
    {
        return;
    }
    let sender = message.prefix.split('!').next().unwrap_or("");
    if !message.prefix.contains('!') || fold(sender) == fold(&config.nick) {
        return;
    }
    let target = &message.params[0];
    if config.twitch {
        if Some(target) != config.channel.as_ref() {
            return;
        }
    } else if fold(target) != fold(&config.nick) {
        return;
    }
    let text = &message.params[1];
    if text.is_empty() || text.starts_with('\u{1}') {
        return;
    }
    let Some(shared) = shared.upgrade() else {
        return;
    };
    let Ok(mut state) = shared.state.lock() else {
        return;
    };
    if !state.connected {
        return;
    }
    let Some(key) = state
        .rooms
        .iter()
        .find(|(_, inbox)| fold(&inbox.user) == fold(sender))
        .map(|(key, _)| key.clone())
    else {
        return;
    };
    let id = message
        .tags
        .get("id")
        .or_else(|| message.tags.get("msgid"))
        .cloned();
    if id
        .as_ref()
        .is_some_and(|id| state.rooms[&key].ids.contains(id))
    {
        return;
    }
    if state.rooms[&key].queue.len() >= QUEUE_LIMIT {
        state.rooms.get_mut(&key).unwrap().error = Some("La cola IRC/Twitch se llenó; se detuvo este contacto para evitar perder mensajes sin aviso. Vuelve a vincularlo".into());
        return;
    }
    state.seq = state.seq.saturating_add(1);
    let seq = state.seq;
    let inbox = state.rooms.get_mut(&key).unwrap();
    if inbox.error.is_some() {
        return;
    }
    if let Some(id) = id {
        inbox.ids.insert(id.clone());
        inbox.id_order.push_back(id);
        while inbox.id_order.len() > 1024 {
            if let Some(id) = inbox.id_order.pop_front() {
                inbox.ids.remove(&id);
            }
        }
    }
    inbox.queue.push_back(Queued {
        seq,
        text: text.clone(),
    });
}

fn run(config: Config, shared: Weak<Shared>, rx: mpsc::Receiver<Command>) {
    let mut backoff = 1;
    loop {
        if shared.strong_count() == 0 {
            return;
        }
        let result =
            connect(&config).and_then(|mut socket| session(&config, &shared, &rx, &mut socket));
        if shared.strong_count() == 0 {
            return;
        }
        status(&shared, false, Some(result.err().unwrap_or_else(|| "IRC/Twitch está desconectado; no se puede recuperar el historial de la desconexión".into())));
        let deadline = Instant::now() + Duration::from_secs(backoff);
        loop {
            if shared.strong_count() == 0 {
                return;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            match rx.recv_timeout(remaining.min(Duration::from_millis(250))) {
                Ok(command) => {
                    let _ = command.reply.send(Err(
                        "IRC/Twitch está reconectando; no se envió el mensaje".into(),
                    ));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
        backoff = (backoff * 2).min(30);
    }
}

fn session(
    config: &Config,
    shared: &Weak<Shared>,
    rx: &mpsc::Receiver<Command>,
    socket: &mut Socket,
) -> Result<(), String> {
    if !config.password.is_empty() {
        write_line(socket, &format!("PASS {}", config.password))?;
    }
    write_line(
        socket,
        if config.twitch {
            "CAP REQ :twitch.tv/membership twitch.tv/tags twitch.tv/commands"
        } else {
            "CAP LS 302"
        },
    )?;
    write_line(socket, &format!("NICK {}", config.nick))?;
    if !config.twitch {
        write_line(socket, &format!("USER {} 0 * :Maquina", config.username))?;
    }
    let started = Instant::now();
    let mut registered = false;
    let mut joined = !config.twitch;
    let mut cap_done = false;
    let mut pending = VecDeque::<Command>::new();
    let mut next_send = Instant::now();
    let mut buffer = Vec::new();
    let mut last_rx = Instant::now();
    let mut last_ping = Instant::now();
    let result = (|| loop {
        if shared.strong_count() == 0 {
            return Ok(());
        }
        loop {
            match rx.try_recv() {
                Ok(command) => {
                    if !registered || !joined {
                        let _ = command
                            .reply
                            .send(Err("IRC/Twitch todavía está conectando".into()));
                    } else if pending.len() >= 32 {
                        let _ = command
                            .reply
                            .send(Err("La cola IRC/Twitch está llena".into()));
                    } else {
                        pending.push_back(command);
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => return Ok(()),
            }
        }
        while pending
            .front()
            .is_some_and(|command| command.deadline <= Instant::now())
        {
            if let Some(command) = pending.pop_front() {
                let _ = command
                    .reply
                    .send(Err("Caducó el envío IRC/Twitch; no se reintentará".into()));
            }
        }
        if Instant::now() >= next_send {
            while pending.front().is_some_and(|command| {
                shared
                    .upgrade()
                    .and_then(|s| {
                        s.state
                            .lock()
                            .ok()
                            .map(|state| !state.rooms.contains_key(&command.room))
                    })
                    .unwrap_or(true)
            }) {
                if let Some(command) = pending.pop_front() {
                    let _ = command
                        .reply
                        .send(Err("El contacto IRC/Twitch ya no está vinculado".into()));
                }
            }
            if let Some(command) = pending.front_mut() {
                if let Some(line) = command.lines.pop_front() {
                    write_line(socket, &line)?;
                    next_send = Instant::now() + SEND_INTERVAL;
                }
                if command.lines.is_empty() {
                    if let Some(command) = pending.pop_front() {
                        let _ = command.reply.send(Ok(()));
                    }
                }
            }
        }
        if !cap_done && started.elapsed() > Duration::from_secs(5) {
            write_line(socket, "CAP END")?;
            cap_done = true;
        }
        if (!registered || !joined) && started.elapsed() > Duration::from_secs(30) {
            return Err("IRC/Twitch no confirmó el registro del bot o la entrada al canal".into());
        }
        if last_rx.elapsed() > Duration::from_secs(180) {
            return Err("IRC/Twitch dejó de responder; reconectando".into());
        }
        if last_rx.elapsed() > Duration::from_secs(60)
            && last_ping.elapsed() > Duration::from_secs(60)
        {
            write_line(socket, "PING :maquina")?;
            last_ping = Instant::now();
        }
        let mut chunk = [0u8; 4096];
        match socket.read(&mut chunk) {
                Ok(0) => return Err("El servidor cerró IRC/Twitch; los mensajes durante la desconexión no se pueden recuperar".into()),
                Ok(n) => { buffer.extend_from_slice(&chunk[..n]); last_rx = Instant::now(); }
                Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut | std::io::ErrorKind::Interrupted) => continue,
                Err(_) => return Err("Se perdió la conexión IRC/Twitch (red o TLS)".into()),
            }
        while let Some(pos) = buffer.iter().position(|b| *b == b'\n') {
            let raw: Vec<_> = buffer.drain(..=pos).collect();
            if raw.len() > 16384 {
                return Err("El servidor envió una línea IRC demasiado larga".into());
            }
            let line = String::from_utf8_lossy(&raw);
            let Some(message) = parse(&line) else {
                continue;
            };
            match message.command.as_str() {
                    "PING" => { let payload = message.params.first().map(String::as_str).unwrap_or(""); write_line(socket, &format!("PONG :{payload}"))?; }
                    "CAP" if !cap_done => {
                        if message.params.iter().any(|p| p == "ACK" || p == "NAK") { write_line(socket, "CAP END")?; cap_done = true; }
                        else if message.params.iter().any(|p| p == "LS") && !message.params.iter().skip(2).any(|p| p == "*") {
                            let offered = message.params.last().map(String::as_str).unwrap_or("");
                            let caps: Vec<_> = ["server-time", "message-tags"].into_iter().filter(|cap| offered.split_whitespace().any(|s| s.split('=').next() == Some(*cap))).collect();
                            if caps.is_empty() { write_line(socket, "CAP END")?; cap_done = true; }
                            else { write_line(socket, &format!("CAP REQ :{}", caps.join(" ")))?; }
                        }
                    }
                    "001" => {
                        if !message.params.first().is_some_and(|nick| fold(nick) == fold(&config.nick)) { return Err("El servidor cambió el apodo IRC/Twitch; revisa la cuenta configurada".into()); }
                        registered = true;
                        if let Some(channel) = &config.channel { write_line(socket, &format!("JOIN {channel}"))?; }
                        else { status(shared, true, None); }
                    }
                    "JOIN" if registered && config.twitch => {
                        if fold(message.prefix.split('!').next().unwrap_or("")) == fold(&config.nick)
                            && message.params.first() == config.channel.as_ref() { joined = true; status(shared, true, None); }
                    }
                    "366" | "ROOMSTATE" if registered && config.twitch => {
                        if message.params.iter().any(|p| Some(p) == config.channel.as_ref()) { joined = true; status(shared, true, None); }
                    }
                    "NOTICE" => {
                        let text = message.params.last().map(|s| s.to_ascii_lowercase()).unwrap_or_default();
                        let id = message.tags.get("msg-id").map(String::as_str).unwrap_or("");
                        if text.contains("authentication failed") || text.contains("improperly formatted auth")
                            || matches!(id, "msg_banned" | "msg_channel_suspended" | "no_permission" | "msg_room_not_found") {
                            return Err("IRC/Twitch rechazó la autenticación o el acceso al canal; revisa token, login y permisos".into());
                        }
                    }
                    "431" | "432" | "433" | "436" | "437" | "451" | "461" | "462" | "463" | "464" | "465" | "466" => return Err("IRC rechazó el apodo, la contraseña PASS o el registro; SASL no está disponible".into()),
                    "KICK" if config.twitch && message.params.get(1).is_some_and(|nick| fold(nick) == fold(&config.nick)) => return Err("El bot fue expulsado del canal de Twitch".into()),
                    "ERROR" | "RECONNECT" => return Err("IRC/Twitch solicitó una reconexión; no se puede recuperar el historial de la desconexión".into()),
                    _ => receive(config, shared, &message),
                }
        }
        if buffer.len() > 16384 {
            return Err("El servidor envió una línea IRC demasiado larga".into());
        }
    })();
    for command in pending {
        let _ = command.reply.send(Err(
            "Se interrumpió el envío IRC/Twitch; no se reintentará automáticamente".into(),
        ));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader},
        net::TcpListener,
    };

    fn local(twitch: bool, port: u16) -> Arc<Irc> {
        Arc::new(Irc {
            config: Config {
                twitch,
                host: "127.0.0.1".into(),
                port,
                tls: false,
                nick: "bot".into(),
                username: "botuser".into(),
                password: if twitch {
                    "oauth:fixture".into()
                } else {
                    "fixture".into()
                },
                channel: if twitch {
                    Some("#channel".into())
                } else {
                    None
                },
            },
            shared: Arc::new(Shared {
                state: Mutex::new(State::new()),
                changed: Condvar::new(),
            }),
            worker: Mutex::new(None),
        })
    }
    fn line(reader: &mut BufReader<TcpStream>) -> String {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        line.trim_end_matches(['\r', '\n']).into()
    }
    fn handshake(socket: &mut TcpStream, twitch: bool) -> BufReader<TcpStream> {
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut reader = BufReader::new(socket.try_clone().unwrap());
        assert_eq!(
            line(&mut reader),
            if twitch {
                "PASS oauth:fixture"
            } else {
                "PASS fixture"
            }
        );
        assert_eq!(
            line(&mut reader),
            if twitch {
                "CAP REQ :twitch.tv/membership twitch.tv/tags twitch.tv/commands"
            } else {
                "CAP LS 302"
            }
        );
        assert_eq!(line(&mut reader), "NICK bot");
        if twitch {
            socket
                .write_all(b":server CAP * ACK :twitch.tv/tags twitch.tv/commands\r\n")
                .unwrap();
        } else {
            assert_eq!(line(&mut reader), "USER botuser 0 * :Maquina");
            socket
                .write_all(b":server CAP * LS :server-time message-tags\r\n")
                .unwrap();
            assert_eq!(line(&mut reader), "CAP REQ :server-time message-tags");
            socket
                .write_all(b":server CAP * ACK :server-time message-tags\r\n")
                .unwrap();
        }
        assert_eq!(line(&mut reader), "CAP END");
        socket.write_all(b":server 001 bot :Welcome\r\n").unwrap();
        if twitch {
            assert_eq!(line(&mut reader), "JOIN #channel");
            socket
                .write_all(b":bot!bot@localhost JOIN #channel\r\n")
                .unwrap();
        }
        reader
    }
    fn wait_messages(c: &Irc, room: &str, cursor: &str, count: usize) -> Vec<DmMsg> {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let messages = c.fetch(room, cursor).unwrap();
            if messages.len() >= count {
                return messages;
            }
            assert!(Instant::now() < deadline, "timed out waiting for messages");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn irc_registers_handles_ping_filters_direct_messages_and_sends_text() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let c = local(false, listener.local_addr().unwrap().port());
        let (go_tx, go_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = handshake(&mut socket, false);
            go_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            socket.write_all(b"PING :fixture\r\n:ana!u@host PRIVMSG #public :ignore group\r\n:stranger!u@host PRIVMSG bot :ignore stranger\r\n:bot!u@host PRIVMSG bot :ignore self\r\n:ana!u@host PRIVMSG bot :hola\r\n:ana!u@host PRIVMSG bot :segundo\r\n").unwrap();
            assert_eq!(line(&mut reader), "PONG :fixture");
            assert_eq!(line(&mut reader), "PRIVMSG ana :Hola desde Maquina");
            done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        });
        assert_eq!(c.me().unwrap().0, "bot");
        assert!(c.ready());
        let room = c.open_dm("ana").unwrap();
        let baseline = c.latest(&room).unwrap();
        go_tx.send(()).unwrap();
        let messages = wait_messages(&c, &room, &baseline, 2);
        assert_eq!(
            messages.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(),
            vec!["hola", "segundo"]
        );
        assert!(messages.iter().all(|m| m.author == "ana"));
        assert!(c
            .fetch(&room, &messages.last().unwrap().id)
            .unwrap()
            .is_empty());
        c.send(&room, "Hola desde Maquina").unwrap();
        assert!(c.send_file(&room, Path::new("unused"), "file").is_err());
        done_tx.send(()).unwrap();
        drop(c);
        server.join().unwrap();
    }

    #[test]
    fn twitch_joins_public_channel_filters_paired_login_deduplicates_and_mentions_reply() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let c = local(true, listener.local_addr().unwrap().port());
        let (go_tx, go_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = handshake(&mut socket, true);
            go_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            socket.write_all(b"@id=a :ana!u@host PRIVMSG #channel :hola publico\r\n@id=a :ana!u@host PRIVMSG #channel :hola publico\r\n@id=b :stranger!u@host PRIVMSG #channel :ignore\r\n@id=c :ana!u@host PRIVMSG #other :ignore\r\n@batch=history;id=d :ana!u@host PRIVMSG #channel :ignore history\r\n@id=e :bot!u@host PRIVMSG #channel :ignore self\r\n").unwrap();
            assert_eq!(
                line(&mut reader),
                "PRIVMSG #channel :@ana respuesta publica"
            );
            done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        });
        c.me().unwrap();
        let room = c.open_dm("ana").unwrap();
        let cursor = c.latest(&room).unwrap();
        go_tx.send(()).unwrap();
        let messages = wait_messages(&c, &room, &cursor, 1);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text, "hola publico");
        c.send(&room, "respuesta publica").unwrap();
        done_tx.send(()).unwrap();
        drop(c);
        server.join().unwrap();
    }

    #[test]
    fn parser_keeps_tags_prefix_and_trailing_unicode_without_treating_events_as_text() {
        let message =
            parse("@id=abc;time=2026-01-01T00:00:00Z :ana!u@h PRIVMSG bot :hola mundo 🦀\r\n")
                .unwrap();
        assert_eq!(message.tags["id"], "abc");
        assert_eq!(message.command, "PRIVMSG");
        assert_eq!(message.prefix, "ana!u@h");
        assert_eq!(message.params, vec!["bot", "hola mundo 🦀"]);
        assert_eq!(
            parse("PING :hello world").unwrap().params,
            vec!["hello world"]
        );
        assert!(parse(":prefix").is_none());
    }

    #[test]
    fn registration_errors_are_real_failures_and_redact_remote_text() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let c = local(false, listener.local_addr().unwrap().port());
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            for _ in 0..4 {
                line(&mut reader);
            }
            socket
                .write_all(b":server 464 bot :bad password fixture\r\n")
                .unwrap();
        });
        let error = c.me().unwrap_err();
        assert!(!error.contains("fixture"));
        assert!(error.contains("PASS"));
        assert!(!c.ready());
        drop(c);
        server.join().unwrap();
    }

    #[test]
    fn restore_forget_baseline_overflow_and_restart_cursor_are_explicit() {
        let c = local(false, 1);
        let room = serde_json::to_string(&Room {
            user: "ana".into(),
            channel: None,
        })
        .unwrap();
        c.restore_room(&room, "ana", "old-epoch:999").unwrap();
        status(&Arc::downgrade(&c.shared), true, None);
        receive(
            &c.config,
            &Arc::downgrade(&c.shared),
            &parse(":ana!u@h PRIVMSG bot :old before baseline").unwrap(),
        );
        let baseline = c.latest(&room).unwrap();
        assert!(c.fetch(&room, &baseline).unwrap().is_empty());
        receive(
            &c.config,
            &Arc::downgrade(&c.shared),
            &parse(":ana!u@h PRIVMSG bot :new after restart").unwrap(),
        );
        assert_eq!(
            c.fetch(&room, "old-epoch:999").unwrap()[0].text,
            "new after restart"
        );
        for _ in 0..QUEUE_LIMIT {
            receive(
                &c.config,
                &Arc::downgrade(&c.shared),
                &parse(":ana!u@h PRIVMSG bot :overflow").unwrap(),
            );
        }
        assert!(c.fetch(&room, &baseline).err().unwrap().contains("cola"));
        let reset = c.latest(&room).unwrap();
        assert!(c.fetch(&room, &reset).unwrap().is_empty());
        c.forget_room(&room);
        receive(
            &c.config,
            &Arc::downgrade(&c.shared),
            &parse(":ana!u@h PRIVMSG bot :forgotten").unwrap(),
        );
        assert!(c.fetch(&room, &reset).is_err());
        assert!(c.shared.state.lock().unwrap().rooms.is_empty());
    }

    #[test]
    fn validates_tls_endpoint_nick_oauth_and_public_channel_configuration() {
        let settings = |endpoint: &str, account: &str| DmConnection {
            endpoint: endpoint.into(),
            account: account.into(),
            ..Default::default()
        };
        assert!(client("irc", "", &settings("ircs://irc.example.org:6697", "bot")).is_ok());
        assert!(client("irc", "", &settings("irc://127.0.0.1:6667", "bot")).is_ok());
        assert!(client("irc", "", &settings("irc://irc.example.org:6667", "bot")).is_err());
        assert!(client(
            "irc",
            "secret\r\nQUIT",
            &settings("ircs://irc.example.org", "bot")
        )
        .is_err());
        assert!(client("irc", "", &settings("ircs://irc.example.org", "#channel")).is_err());
        let mut twitch = settings("", "bot");
        twitch.options.insert("channel".into(), "#channel".into());
        assert!(client("twitch", "oauth:fixture", &twitch).is_ok());
        assert!(client("twitch", "", &twitch).is_err());
        twitch.endpoint = "ircs://attacker.example:6697".into();
        assert!(client("twitch", "oauth:fixture", &twitch).is_err());
        assert!(valid_user("irc", "Ana_[test]"));
        assert!(!valid_user("irc", "a b"));
        assert!(valid_user("twitch", "ana_123"));
        assert!(!valid_user("twitch", "Ana"));
    }
}
