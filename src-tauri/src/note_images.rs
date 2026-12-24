use std::{fs, path::PathBuf};
use tauri::{
    http::{Request, Response},
    AppHandle, Manager,
};

const MAX_BYTES: usize = 25 * 1024 * 1024;

fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|err| err.to_string())?
        .join("note-images"))
}

fn mime(id: &str) -> Option<&'static str> {
    let (name, extension) = id.split_once('.')?;
    if name.len() != 32
        || !name
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    match extension {
        "png" => Some("image/png"),
        "jpg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

pub fn save(app: &AppHandle, bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_BYTES {
        return Err("La imagen debe ocupar como máximo 25 MB.".into());
    }
    let extension = crate::fs_ops::image_extension(bytes)
        .ok_or("Selecciona una imagen PNG, JPEG, WebP o GIF.")?;
    let directory = directory(app)?;
    fs::create_dir_all(&directory).map_err(|err| err.to_string())?;
    let id = format!("{}.{extension}", uuid::Uuid::new_v4().simple());
    fs::write(directory.join(&id), bytes).map_err(|err| err.to_string())?;
    Ok(id)
}

pub fn serve(app: &AppHandle, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let id = request.uri().path().trim_start_matches('/');
    if request.method() == tauri::http::Method::GET {
        if let (Some(content_type), Ok(directory)) = (mime(id), directory(app)) {
            let path = directory.join(id);
            if let Ok(metadata) = fs::symlink_metadata(&path) {
                if metadata.is_file() && metadata.len() <= MAX_BYTES as u64 {
                    if let Ok(bytes) = fs::read(&path) {
                        return Response::builder()
                            .header("Content-Type", content_type)
                            .header("X-Content-Type-Options", "nosniff")
                            .header("Cache-Control", "private, max-age=31536000, immutable")
                            .body(bytes)
                            .unwrap();
                    }
                }
            }
        }
    }
    Response::builder().status(404).body(Vec::new()).unwrap()
}

#[tauri::command]
pub async fn note_image_save(app: AppHandle, bytes: Vec<u8>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || save(&app, &bytes))
        .await
        .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::mime;

    #[test]
    fn only_generated_image_ids_are_served() {
        assert_eq!(
            mime("9c57acb7aa854fbcbecbb32c55b6b110.png"),
            Some("image/png")
        );
        for invalid in [
            "../../private.png",
            "foo.exe",
            "/foo.gif",
            "9c57acb7aa854fbcbecbb32c55b6b110.svg",
        ] {
            assert_eq!(mime(invalid), None);
        }
    }
}
