//! Maquina's HTTP transports for self-hosted messaging services.
//! No third-party agent runtime is involved; incoming messages use the same paired-user routing as Discord.
use super::dm::{DmClient, DmConnection, DmMsg};
use super::messaging::split_text;
use reqwest::blocking::{Client, RequestBuilder};
use reqwest::Method;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};

pub(super) fn client(platform: &str, token: &str, config: &DmConnection) -> Result<Arc<dyn DmClient>, String> {
    if !["matrix", "mattermost", "nextcloud-talk"].contains(&platform) { return Err("Conexión desconocida".into()); }
    let base = validate_endpoint(&config.endpoint)?;
    if platform == "nextcloud-talk" && config.account.trim().is_empty() { return Err("Escribe la cuenta de Nextcloud".into()); }
    let http = Client::builder().timeout(Duration::from_secs(35)).redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
    Ok(Arc::new(HttpDm { platform: platform.into(), base, token: token.into(), account: config.account.trim().into(), http }))
}

fn validate_endpoint(raw: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "Escribe una URL HTTP o HTTPS válida")?;
    if !["http", "https"].contains(&url.scheme()) || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err("Usa la URL del servidor, sin credenciales, parámetros ni fragmentos".into());
    }
    Ok(url.as_str().trim_end_matches('/').into())
}

fn segment(value: &str) -> String {
    value.as_bytes().iter().map(|byte| if byte.is_ascii_alphanumeric() || b"-._~".contains(byte) { (*byte as char).to_string() } else { format!("%{byte:02X}") }).collect()
}
fn string(v: &Value, key: &str) -> Result<String, String> {
    v[key].as_str().filter(|s| !s.is_empty()).map(str::to_string).ok_or_else(|| format!("Respuesta incompleta: falta {key}"))
}
fn net(e: reqwest::Error) -> String { format!("No se pudo contactar con el servidor: {}", e.without_url()) }

struct HttpDm { platform: String, base: String, token: String, account: String, http: Client }
impl HttpDm {
    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        let request = self.http.request(method, format!("{}{path}", self.base)).header("Accept", "application/json");
        if self.platform == "nextcloud-talk" { request.basic_auth(&self.account, Some(&self.token)).header("OCS-APIRequest", "true") }
        else { request.bearer_auth(&self.token) }
    }
    fn response(&self, request: RequestBuilder) -> Result<Value, String> {
        let response = request.send().map_err(net)?;
        let status = response.status();
        if status == reqwest::StatusCode::NOT_MODIFIED { return Ok(json!([])); }
        let body: Value = response.json().map_err(|_| format!("El servidor devolvió una respuesta no válida ({status})"))?;
        if !status.is_success() { return Err(format!("{}: {}", self.platform, body["error"].as_str().or(body["message"].as_str()).or(body["ocs"]["meta"]["message"].as_str()).unwrap_or(status.as_str()))); }
        if self.platform == "nextcloud-talk" {
            if ![100, 200].contains(&body["ocs"]["meta"]["statuscode"].as_i64().unwrap_or(0)) { return Err("Nextcloud rechazó la petición".into()); }
            Ok(body["ocs"]["data"].clone())
        } else { Ok(body) }
    }
    fn call(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value, String> {
        let request = self.request(method, path);
        self.response(if let Some(body) = body { request.json(&body) } else { request })
    }
    fn sync(&self, room: &str, since: Option<&str>) -> Result<Value, String> {
        let filter = json!({"room":{"rooms":[room],"timeline":{"limit":1000},"state":{"types":["m.room.encryption"]}},"presence":{"types":[]},"account_data":{"types":[]}}).to_string();
        let mut request = self.request(Method::GET, "/_matrix/client/v3/sync").query(&[("timeout", "0"), ("filter", &filter)]);
        if let Some(since) = since { request = request.query(&[("since", since)]); }
        self.response(request)
    }
    fn matrix_send(&self, room: &str, content: Value) -> Result<(), String> {
        // This lightweight transport intentionally uses unencrypted rooms; never send plaintext into an encrypted room.
        let state = self.call(Method::GET, &format!("/_matrix/client/v3/rooms/{}/state", segment(room)), None)?;
        if state.as_array().is_some_and(|events| events.iter().any(|e| e["type"] == "m.room.encryption")) { return Err("Esta conexión de Matrix necesita una sala sin cifrado; el cifrado de extremo a extremo todavía no está disponible".into()); }
        self.call(Method::PUT, &format!("/_matrix/client/v3/rooms/{}/send/m.room.message/{}", segment(room), uuid::Uuid::new_v4().simple()), Some(content))?;
        Ok(())
    }
}

impl DmClient for HttpDm {
    fn me(&self) -> Result<(String, String), String> {
        match self.platform.as_str() {
            "matrix" => { let v = self.call(Method::GET, "/_matrix/client/v3/account/whoami", None)?; let id = string(&v, "user_id")?; Ok((id.clone(), id)) }
            "mattermost" => { let v = self.call(Method::GET, "/api/v4/users/me", None)?; Ok((string(&v,"id")?, string(&v,"username")?)) }
            _ => { let v = self.call(Method::GET, "/ocs/v2.php/cloud/user", None)?; Ok((string(&v,"id")?, v["display-name"].as_str().or(v["displayname"].as_str()).unwrap_or(&self.account).into())) }
        }
    }
    fn open_dm(&self, user: &str) -> Result<String, String> {
        match self.platform.as_str() {
            "matrix" => string(&self.call(Method::POST, "/_matrix/client/v3/createRoom", Some(json!({"preset":"private_chat","is_direct":true,"invite":[user]})))?, "room_id"),
            "mattermost" => { let (id, _) = self.me()?; string(&self.call(Method::POST, "/api/v4/channels/direct", Some(json!([id,user])))?, "id") }
            _ => string(&self.response(self.request(Method::POST, "/ocs/v2.php/apps/spreed/api/v4/room").form(&[("roomType","1"),("invite",user)]))?, "token"),
        }
    }
    fn user_name(&self, user: &str) -> Result<String, String> {
        match self.platform.as_str() {
            "matrix" => { let v = self.call(Method::GET, &format!("/_matrix/client/v3/profile/{}/displayname",segment(user)),None)?; Ok(v["displayname"].as_str().unwrap_or(user).into()) }
            "mattermost" => string(&self.call(Method::GET, &format!("/api/v4/users/{}",segment(user)),None)?,"username"),
            _ => Ok(user.into()),
        }
    }
    fn latest(&self, room: &str) -> Result<String, String> {
        match self.platform.as_str() {
            "matrix" => string(&self.sync(room,None)?,"next_batch"),
            "mattermost" => {
                let v = self.call(Method::GET,&format!("/api/v4/channels/{}/posts?per_page=1",segment(room)),None)?;
                Ok(v["order"][0].as_str().unwrap_or("").into())
            }
            _ => {
                let v = self.response(self.request(Method::GET,&format!("/ocs/v2.php/apps/spreed/api/v1/chat/{}",segment(room))).query(&[("lookIntoFuture","0"),("limit","1"),("setReadMarker","0")]))?;
                Ok(v[0]["id"].as_i64().unwrap_or(0).to_string())
            }
        }
    }
    fn fetch(&self, room: &str, after: &str) -> Result<Vec<DmMsg>, String> {
        match self.platform.as_str() {
            "matrix" => {
                let v = self.sync(room,Some(after))?;
                let cursor = string(&v,"next_batch")?;
                let timeline = &v["rooms"]["join"][room]["timeline"];
                if timeline["limited"] == true { return Err("Hay demasiados mensajes pendientes en Matrix; vuelve a vincular la conversación".into()); }
                let mut out = vec![];
                for event in timeline["events"].as_array().into_iter().flatten() {
                    if event["type"] == "m.room.encrypted" { return Err("No se pueden leer salas cifradas con esta conexión de Matrix".into()); }
                    if event["type"] != "m.room.message" || event["content"]["m.relates_to"]["rel_type"] == "m.replace" { continue; }
                    let content = &event["content"];
                    let files = content["url"].as_str().filter(|url| url.starts_with("mxc://")).map(|url| vec![(url.into(),content["body"].as_str().unwrap_or("archivo").into())]).unwrap_or_default();
                    out.push(DmMsg { id:cursor.clone(),author:event["sender"].as_str().unwrap_or("").into(),text:content["body"].as_str().unwrap_or("").into(),files });
                }
                // Persist sync progress even when the batch contains no messages.
                out.push(DmMsg { id:cursor,author:String::new(),text:String::new(),files:vec![] });
                Ok(out)
            }
            "mattermost" => {
                let mut page = 0;
                let mut out = vec![];
                loop {
                    let v = self.response(self.request(Method::GET,&format!("/api/v4/channels/{}/posts",segment(room))).query(&[("after",after),("per_page","200"),("page",&page.to_string())]))?;
                    let ids = v["order"].as_array().ok_or("Mattermost no devolvió la lista de mensajes")?;
                    for id in ids {
                        let post = &v["posts"][id.as_str().unwrap_or("")];
                        let files = post["file_ids"].as_array().into_iter().flatten().filter_map(|id| id.as_str()).map(|id|(format!("{}/api/v4/files/{}",self.base,segment(id)),format!("archivo-{id}"))).collect();
                        out.push((post["create_at"].as_u64().unwrap_or(0),DmMsg {id:string(post,"id")?,author:if post["type"].as_str().unwrap_or("").is_empty() && post["delete_at"].as_u64().unwrap_or(0)==0 {post["user_id"].as_str().unwrap_or("").into()} else {String::new()},text:post["message"].as_str().unwrap_or("").into(),files}));
                    }
                    if ids.len() < 200 { break; }
                    page += 1;
                    if page > 50 { return Err("Demasiados mensajes pendientes en Mattermost".into()); }
                }
                out.sort_by(|a,b|a.0.cmp(&b.0).then(a.1.id.cmp(&b.1.id)));
                Ok(out.into_iter().map(|(_,m)|m).collect())
            }
            _ => {
                let v = self.response(self.request(Method::GET,&format!("/ocs/v2.php/apps/spreed/api/v1/chat/{}",segment(room))).query(&[("lookIntoFuture","1"),("timeout","0"),("lastKnownMessageId",after),("includeLastKnown","0"),("limit","200"),("setReadMarker","0")]))?;
                let mut out:Vec<_> = v.as_array().ok_or("Nextcloud no devolvió una lista de mensajes")?.iter().map(|m| {
                    let mut text = m["message"].as_str().unwrap_or("").to_string();
                    if let Some(params) = m["messageParameters"].as_object() { for (key,value) in params { text = text.replace(&format!("{{{key}}}"),value["name"].as_str().unwrap_or(key)); } }
                    DmMsg {id:m["id"].as_i64().unwrap_or(0).to_string(),author:if m["actorType"]=="users" && m["messageType"]=="comment" {m["actorId"].as_str().unwrap_or("").into()} else {String::new()},text,files:vec![]}
                }).collect();
                out.sort_by_key(|m|m.id.parse::<u64>().unwrap_or(0));
                Ok(out)
            }
        }
    }
    fn send(&self, room: &str, text: &str) -> Result<(), String> {
        for part in split_text(text) {
            match self.platform.as_str() {
                "matrix" => self.matrix_send(room,json!({"msgtype":"m.text","body":part}))?,
                "mattermost" => { self.call(Method::POST,"/api/v4/posts",Some(json!({"channel_id":room,"message":part})))?; }
                _ => { self.response(self.request(Method::POST,&format!("/ocs/v2.php/apps/spreed/api/v1/chat/{}",segment(room))).form(&[("message",part)]))?; }
            }
        }
        Ok(())
    }
    fn send_file(&self, room: &str, path: &Path, name: &str) -> Result<(), String> {
        let safe = super::files::safe_name(name);
        match self.platform.as_str() {
            "matrix" => {
                let bytes = std::fs::read(path).map_err(|e|e.to_string())?;
                let size = bytes.len();
                let v = self.response(self.request(Method::POST,"/_matrix/media/v3/upload").query(&[("filename",&safe)]).header("Content-Type","application/octet-stream").body(bytes))?;
                self.matrix_send(room,json!({"msgtype":"m.file","body":safe,"url":string(&v,"content_uri")?,"info":{"size":size,"mimetype":"application/octet-stream"}}))
            }
            "mattermost" => {
                let bytes = std::fs::read(path).map_err(|e|e.to_string())?;
                let boundary = format!("maquina{}",uuid::Uuid::new_v4().simple());
                let mut body = format!("--{boundary}\r\nContent-Disposition: form-data; name=\"channel_id\"\r\n\r\n{room}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"{}\"\r\nContent-Type: application/octet-stream\r\n\r\n",safe.replace('"',"")).into_bytes();
                body.extend(bytes); body.extend(format!("\r\n--{boundary}--\r\n").as_bytes());
                let v = self.response(self.request(Method::POST,"/api/v4/files").header("Content-Type",format!("multipart/form-data; boundary={boundary}")).body(body))?;
                let ids:Vec<_> = v["file_infos"].as_array().into_iter().flatten().filter_map(|f|f["id"].as_str()).collect();
                if ids.is_empty() { return Err("Mattermost no confirmó la subida del archivo".into()); }
                self.call(Method::POST,"/api/v4/posts",Some(json!({"channel_id":room,"message":"","file_ids":ids})))?;
                Ok(())
            }
            _ => Err("Esta conexión de Nextcloud Talk admite mensajes de texto; comparte los archivos desde Nextcloud".into()),
        }
    }
    fn download(&self, url: &str) -> Result<Vec<u8>, String> {
        let path = if self.platform == "matrix" {
            let (server,id) = url.strip_prefix("mxc://").and_then(|u|u.split_once('/')).ok_or("Archivo de Matrix no válido")?;
            format!("/_matrix/client/v1/media/download/{}/{}",segment(server),segment(id))
        } else {
            url.strip_prefix(&self.base).filter(|p| p.starts_with("/api/v4/files/") && !p.contains('?') && !p.contains('#')).ok_or("Dirección de archivo inesperada")?.into()
        };
        let response = self.request(Method::GET,&path).send().map_err(net)?.error_for_status().map_err(net)?;
        if response.content_length().is_some_and(|len|len > 25*1024*1024) { return Err("El archivo supera 25 MB".into()); }
        use std::io::Read;
        let mut bytes = Vec::new();
        response.take(25*1024*1024+1).read_to_end(&mut bytes).map_err(|_|"No se pudo descargar el archivo")?;
        if bytes.len() > 25*1024*1024 { return Err("El archivo supera 25 MB".into()); }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::{Read, Write}, net::TcpListener, sync::Mutex, thread};

    fn server(responses: Vec<Value>) -> (String, Arc<Mutex<Vec<String>>>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}",listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let seen = Arc::new(Mutex::new(vec![]));
        let captured = seen.clone();
        let handle = thread::spawn(move || {
            for response in responses {
                let start = std::time::Instant::now();
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream,_)) => break stream,
                        Err(e) if e.kind()==std::io::ErrorKind::WouldBlock && start.elapsed()<Duration::from_secs(8) => thread::sleep(Duration::from_millis(5)),
                        Err(e) => panic!("fixture expected a request: {e}"),
                    }
                };
                // on Windows the connection inherits the listener's non-blocking mode
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = vec![];
                let mut buffer = [0;4096];
                loop {
                    let n=stream.read(&mut buffer).unwrap();
                    if n==0 { break; }
                    request.extend_from_slice(&buffer[..n]);
                    if let Some(end)=request.windows(4).position(|w|w==b"\r\n\r\n") {
                        let header=String::from_utf8_lossy(&request[..end]);
                        let len=header.lines().find_map(|line|line.to_lowercase().strip_prefix("content-length:").and_then(|v|v.trim().parse::<usize>().ok())).unwrap_or(0);
                        if request.len()>=end+4+len { break; }
                    }
                }
                captured.lock().unwrap().push(String::from_utf8_lossy(&request).into_owned());
                let body=response.to_string();
                write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
        });
        (url,seen,handle)
    }
    fn config(endpoint: String) -> DmConnection { DmConnection { endpoint, account:"bot".into(), ..Default::default() } }
    fn ocs(data: Value) -> Value { json!({"ocs":{"meta":{"statuscode":200},"data":data}}) }

    #[test]
    fn endpoint_validation_and_path_segments_do_not_smuggle_credentials_or_routes() {
        for bad in ["file:///tmp/key","https://user:password@example.org","https://example.org/?token=x","https://example.org/#x",""] { assert!(validate_endpoint(bad).is_err(),"{bad}"); }
        assert_eq!(validate_endpoint("https://example.org/nextcloud/").unwrap(),"https://example.org/nextcloud");
        assert_eq!(segment("@ana:server/evil?x"),"%40ana%3Aserver%2Fevil%3Fx");
        assert!(client("unknown","secret",&config("https://example.org".into())).is_err());
    }

    #[test]
    fn matrix_auth_pair_sync_and_reply_follow_the_client_server_protocol() {
        let (url,seen,handle)=server(vec![
            json!({"user_id":"@bot:example.org"}),json!({"room_id":"!room:example.org"}),json!({"next_batch":"baseline"}),
            json!({"next_batch":"next","rooms":{"join":{"!room:example.org":{"timeline":{"events":[{"type":"m.room.message","sender":"@ana:example.org","content":{"msgtype":"m.text","body":"hola"}},{"type":"m.room.message","sender":"@other:example.org","content":{"body":"ajeno"}}]}}}}}),
            json!([]),json!({"event_id":"$reply"}),
        ]);
        let c=client("matrix","private-token",&config(url)).unwrap();
        assert_eq!(c.me().unwrap().0,"@bot:example.org");
        let room=c.open_dm("@ana:example.org").unwrap();
        assert_eq!(c.latest(&room).unwrap(),"baseline");
        let messages=c.fetch(&room,"baseline").unwrap();
        assert_eq!(messages[0].author,"@ana:example.org");
        assert_eq!(messages[0].text,"hola");
        assert_eq!(messages[0].id,"next");
        assert!(messages.last().unwrap().author.is_empty());
        c.send(&room,"respuesta").unwrap();
        handle.join().unwrap();
        let requests=seen.lock().unwrap();
        assert!(requests.iter().all(|r|r.to_lowercase().contains("authorization: bearer private-token")));
        assert!(requests[1].contains("\"invite\":[\"@ana:example.org\"]"));
        assert!(requests[3].contains("since=baseline"));
        assert!(requests[5].starts_with("PUT /_matrix/client/v3/rooms/%21room%3Aexample.org/send/m.room.message/"));
        assert!(requests[5].contains("\"body\":\"respuesta\""));
    }

    #[test]
    fn matrix_refuses_plaintext_delivery_to_encrypted_rooms() {
        let (url,_,handle)=server(vec![json!([{"type":"m.room.encryption","content":{"algorithm":"m.megolm.v1.aes-sha2"}}])]);
        let c=client("matrix","token",&config(url)).unwrap();
        assert!(c.send("!room:server","private message").unwrap_err().contains("cifrado"));
        handle.join().unwrap();
    }

    #[test]
    fn mattermost_opens_direct_rooms_preserves_order_and_sends_replies() {
        let (url,seen,handle)=server(vec![json!({"id":"bot-id","username":"bot"}),json!({"id":"dm-room"}),json!({"order":["old"],"posts":{}}),
            json!({"order":["newer","older"],"posts":{"newer":{"id":"newer","user_id":"ana-id","message":"segundo","create_at":20},"older":{"id":"older","user_id":"ana-id","message":"primero","create_at":10}}}),json!({"id":"reply"})]);
        let c=client("mattermost","token",&config(url)).unwrap();
        let room=c.open_dm("ana-id").unwrap();
        assert_eq!(c.latest(&room).unwrap(),"old");
        let messages=c.fetch(&room,"old").unwrap();
        assert_eq!(messages.iter().map(|m|m.text.as_str()).collect::<Vec<_>>(),vec!["primero","segundo"]);
        c.send(&room,"respuesta").unwrap();
        handle.join().unwrap();
        let requests=seen.lock().unwrap();
        assert!(requests[1].contains("[\"bot-id\",\"ana-id\"]"));
        assert!(requests[3].contains("after=old"));
        assert!(requests[4].contains("\"channel_id\":\"dm-room\""));
    }

    #[test]
    fn nextcloud_uses_app_password_and_reads_only_new_comments() {
        let (url,seen,handle)=server(vec![ocs(json!({"id":"bot","display-name":"Bot"})),ocs(json!({"token":"room-token"})),ocs(json!([{"id":12}])),
            ocs(json!([{"id":14,"actorId":"ana","actorType":"users","messageType":"comment","message":"Hola {user1}","messageParameters":{"user1":{"name":"Bot"}}},{"id":13,"actorId":"ana","actorType":"users","messageType":"system","message":"joined"}])),ocs(json!({"id":15}))]);
        let c=client("nextcloud-talk","app-password",&config(url)).unwrap();
        assert_eq!(c.me().unwrap().0,"bot");
        let room=c.open_dm("ana").unwrap();
        assert_eq!(c.latest(&room).unwrap(),"12");
        let messages=c.fetch(&room,"12").unwrap();
        assert!(messages[0].author.is_empty(),"system events must not be delivered");
        assert_eq!(messages[1].text,"Hola Bot");
        assert_eq!(messages[1].author,"ana");
        c.send(&room,"respuesta").unwrap();
        handle.join().unwrap();
        let requests=seen.lock().unwrap();
        assert!(requests.iter().all(|r|r.to_lowercase().contains("authorization: basic ") && r.to_lowercase().contains("ocs-apirequest: true")));
        assert!(requests[1].contains("roomType=1&invite=ana"));
        assert!(requests[3].contains("lookIntoFuture=1") && requests[3].contains("lastKnownMessageId=12"));
        assert!(requests[4].contains("message=respuesta"));
    }
}
