//! Dedicated messaging webhook listener. It exposes no MCP, terminal or filesystem APIs.
//! Each provider verifies its own signature before it can accept an event.
use super::Team;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Weak, atomic::{AtomicBool, AtomicUsize, Ordering}};
use std::time::Duration;

pub struct WebhookResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub body: String,
}
impl WebhookResponse {
    pub fn json(status:u16, body:&str) -> Self { Self {status,content_type:"application/json",body:body.into()} }
}
pub(super) struct Ingress { pub port:u16, stop:Arc<AtomicBool> }
impl Drop for Ingress { fn drop(&mut self) { self.stop.store(true,Ordering::SeqCst); } }

struct Request { method:String,path:String,query:String,headers:Vec<(String,String)>,body:Vec<u8> }
fn read_request(stream:&mut TcpStream)->Result<Request,u16> {
    stream.set_nonblocking(false).map_err(|_|400u16)?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).map_err(|_|400u16)?;
    let mut data=Vec::new();
    let mut chunk=[0u8;4096];
    let end=loop {
        if let Some(end)=data.windows(4).position(|w|w==b"\r\n\r\n") {break end;}
        if data.len()>16*1024 {return Err(413);}
        let n=stream.read(&mut chunk).map_err(|_|400u16)?;
        if n==0 {return Err(400);}
        data.extend_from_slice(&chunk[..n]);
    };
    if end>16*1024 {return Err(413);}
    let head=std::str::from_utf8(&data[..end]).map_err(|_|400u16)?;
    let mut lines=head.split("\r\n");
    let parts:Vec<_>=lines.next().unwrap_or("").split_whitespace().collect();
    if parts.len()!=3 || !parts[2].starts_with("HTTP/1.") {return Err(400);}
    let method=parts[0].to_string();
    if method!="GET" && method!="POST" {return Err(405);}
    let (path,query)=parts[1].split_once('?').unwrap_or((parts[1],""));
    let path=path.to_string(); let query=query.to_string();
    let mut headers=Vec::new();
    let mut length=None;
    for line in lines {
        let (name,value)=line.split_once(':').ok_or(400u16)?;
        let name=name.to_ascii_lowercase(); let value=value.trim().to_string();
        if name=="transfer-encoding" || name=="origin" {return Err(403);}
        if name=="content-length" {
            if length.is_some() {return Err(400);}
            length=Some(value.parse::<usize>().map_err(|_|400u16)?);
        }
        headers.push((name,value));
    }
    let length=length.unwrap_or(0);
    if length>1024*1024 {return Err(413);}
    let mut body=data[end+4..].to_vec();
    while body.len()<length {
        let n=stream.read(&mut chunk).map_err(|_|400u16)?;
        if n==0 {return Err(400);}
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(length);
    Ok(Request {method,path,query,headers,body})
}
fn write_response(stream:&mut TcpStream,response:WebhookResponse) {
    let phrase=match response.status {200=>"OK",202=>"Accepted",204=>"No Content",400=>"Bad Request",401=>"Unauthorized",403=>"Forbidden",404=>"Not Found",405=>"Method Not Allowed",413=>"Content Too Large",429=>"Too Many Requests",_=>"Internal Server Error"};
    let _=stream.set_write_timeout(Some(Duration::from_secs(5)));
    let _=write!(stream,"HTTP/1.1 {} {phrase}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{}",response.status,response.content_type,response.body.len(),response.body);
}
fn handle(mut stream:TcpStream,team:&Weak<Team>) {
    let response=match read_request(&mut stream) {
        Err(status)=>WebhookResponse::json(status,"{}"),
        Ok(request)=>{
            let platform=request.path.strip_prefix("/connections/").filter(|p|!p.is_empty() && p.len()<40 && p.bytes().all(|b|b.is_ascii_lowercase() || b==b'-'));
            let client=team.upgrade().and_then(|team|{
                let data=team.data.lock();
                platform.filter(|p|data.dm.settings.get(*p).is_some_and(|s|s.enabled)).and_then(|p|data.dm.clients.get(p).cloned())
            });
            match client.filter(|c|c.webhook_enabled()) {
                Some(client)=>client.webhook(&request.method,&request.query,&request.headers,&request.body),
                None=>WebhookResponse::json(404,"{}"),
            }
        }
    };
    write_response(&mut stream,response);
}

impl Team {
    pub(super) fn dm_ensure_ingress(self:&Arc<Self>)->Result<u16,String> {
        let mut state=self.dm_ingress.lock();
        if let Some(ingress)=state.as_ref() {return Ok(ingress.port);}
        let listener=TcpListener::bind(("127.0.0.1",47617)).or_else(|_|TcpListener::bind(("127.0.0.1",0))).map_err(|_|"No se pudo iniciar el receptor de conexiones")?;
        listener.set_nonblocking(true).map_err(|_|"No se pudo iniciar el receptor de conexiones")?;
        let port=listener.local_addr().map_err(|_|"No se pudo obtener el puerto de conexiones")?.port();
        let stop=Arc::new(AtomicBool::new(false));
        *state=Some(Ingress {port,stop:stop.clone()});
        let team=Arc::downgrade(self);
        std::thread::spawn(move || {
            let active=Arc::new(AtomicUsize::new(0));
            while !stop.load(Ordering::SeqCst) && team.strong_count()>0 {
                match listener.accept() {
                    Ok((mut stream,_))=>{
                        if active.fetch_add(1,Ordering::SeqCst)>=16 {active.fetch_sub(1,Ordering::SeqCst);write_response(&mut stream,WebhookResponse::json(429,"{}"));continue;}
                        let team=team.clone();let active=active.clone();
                        std::thread::spawn(move || {handle(stream,&team);active.fetch_sub(1,Ordering::SeqCst);});
                    }
                    Err(error) if error.kind()==std::io::ErrorKind::WouldBlock=>std::thread::sleep(Duration::from_millis(30)),
                    Err(_)=>break,
                }
            }
        });
        Ok(port)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn exchange(raw:&str)->Result<Request,u16> {
        let listener=TcpListener::bind("127.0.0.1:0").unwrap();
        let mut socket=TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        socket.write_all(raw.as_bytes()).unwrap();
        socket.shutdown(std::net::Shutdown::Write).unwrap();
        let (mut incoming,_)=listener.accept().unwrap();
        read_request(&mut incoming)
    }
    #[test]
    fn messaging_listener_rejects_ambiguous_or_browser_requests() {
        assert_eq!(exchange("POST /connections/line HTTP/1.1\r\nContent-Length: 0\r\nContent-Length: 4\r\n\r\n").err(),Some(400));
        assert_eq!(exchange("POST /connections/line HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n").err(),Some(403));
        assert_eq!(exchange("POST /connections/line HTTP/1.1\r\nOrigin: https://evil.example\r\n\r\n").err(),Some(403));
        assert_eq!(exchange("POST /connections/line HTTP/1.1\r\nContent-Length: 2097152\r\n\r\n").err(),Some(413));
    }
    #[test]
    fn messaging_listener_preserves_signature_input_and_query() {
        let request=exchange("POST /connections/whatsapp?key=abc HTTP/1.1\r\nX-Hub-Signature-256: sha256=abc\r\nContent-Length: 2\r\n\r\n{}").unwrap();
        assert_eq!(request.path,"/connections/whatsapp");assert_eq!(request.query,"key=abc");assert_eq!(request.body,b"{}");
        assert!(request.headers.contains(&("x-hub-signature-256".into(),"sha256=abc".into())));
    }
}
