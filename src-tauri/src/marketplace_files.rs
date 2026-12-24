//! Transactional, non-executable skill packages. Also tested standalone with rustc --test.
use std::{collections::{BTreeMap, BTreeSet}, fs, path::Path, sync::atomic::{AtomicU64, Ordering}};

type Files = BTreeMap<String, String>;
static SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn fail(e: impl std::fmt::Display) -> String { e.to_string() }
fn safe_path(path: &str) -> bool {
    !path.is_empty() && path.len() <= 220 && path.split('/').all(|part| {
        let stem = part.split('.').next().unwrap_or("").to_ascii_uppercase();
        !part.is_empty() && part != "." && part != ".." && !part.ends_with('.')
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"_- .".contains(&b))
            && !part.ends_with(' ') && !["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"].contains(&stem.as_str())
    })
}
fn no_links(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) if meta.file_type().is_symlink() => return Err("Una ruta de instalación contiene un enlace simbólico".into()),
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(fail(e)),
        }
    }
    Ok(())
}
fn tree(dir: &Path) -> Result<Files, String> {
    fn walk(base: &Path, path: &Path, out: &mut Files) -> Result<(), String> {
        no_links(path)?;
        for entry in fs::read_dir(path).map_err(fail)? {
            let entry = entry.map_err(fail)?; let p = entry.path(); no_links(&p)?;
            if entry.file_type().map_err(fail)?.is_dir() { walk(base, &p, out)?; }
            else { out.insert(p.strip_prefix(base).map_err(fail)?.to_string_lossy().replace('\\', "/"), fs::read_to_string(&p).map_err(fail)?); }
        }
        Ok(())
    }
    let mut out = Files::new();
    if dir.exists() { walk(dir, dir, &mut out)?; }
    Ok(out)
}
fn write_tree(dir: &Path, files: &Files) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(fail)?;
    for (path, content) in files {
        let path = dir.join(path);
        fs::create_dir_all(path.parent().ok_or("Ruta sin carpeta")?).map_err(fail)?;
        fs::write(path, content).map_err(fail)?;
    }
    Ok(())
}
/// A duplicated bot needs complete skill trees, including package ownership and auxiliary files.
pub fn copy_skills(from: &Path, to: &Path) -> Result<(), String> {
    no_links(to)?;
    if !tree(to)?.is_empty() { return Err("El bot de destino ya tiene skills".into()); }
    write_tree(to, &tree(from)?)
}
fn package_dirs(files: &Files) -> BTreeSet<String> { files.keys().filter_map(|p| p.split('/').next().map(str::to_string)).collect() }

pub fn install(root: &Path, package: &str, input: &[(String, String)]) -> Result<(), String> {
    if package.len() > 80 || package.is_empty() || !package.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') {
        return Err("Identificador de paquete no válido".into());
    }
    if input.is_empty() || input.len() > 400 || input.iter().map(|(_, s)| s.len()).sum::<usize>() > 16 * 1024 * 1024 {
        return Err("El paquete está vacío o supera el límite de tamaño".into());
    }
    let mut names = BTreeSet::new(); let mut files = Files::new();
    for (path, text) in input {
        if !safe_path(path) || !path.contains('/') || path.starts_with('.') || !names.insert(path.to_ascii_lowercase()) {
            return Err(format!("Ruta de paquete no válida o duplicada: {path}"));
        }
        let first = path.split('/').next().unwrap_or("");
        if first.len() > 80 || !first.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_') {
            return Err("Nombre de skill no válido".into());
        }
        files.insert(path.clone(), text.clone());
    }
    for dir in package_dirs(&files) {
        if !files.contains_key(&format!("{dir}/SKILL.md")) { return Err(format!("Falta SKILL.md en {dir}")); }
    }
    replace(root, package, files)
}
pub fn remove(root: &Path, package: &str) -> Result<(), String> {
    if package.len() > 80 || package.is_empty() || !package.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') { return Err("Identificador de paquete no válido".into()); }
    no_links(&root.join(".maquina-packages").join(package))?;
    if !root.join(".maquina-packages").join(package).is_dir() { return Err("Ese paquete no está instalado".into()); }
    replace(root, package, Files::new())
}
fn replace(root: &Path, package: &str, files: Files) -> Result<(), String> {
    no_links(root)?;
    let receipts = root.join(".maquina-packages"); let receipt = receipts.join(package);
    no_links(&receipt)?;
    let old = tree(&receipt)?;
    let dirs: BTreeSet<String> = package_dirs(&old).union(&package_dirs(&files)).cloned().collect();
    for dir in &dirs {
        let dest = root.join(dir); no_links(&dest)?;
        let expected: Files = old.iter().filter_map(|(p, c)| p.strip_prefix(&format!("{dir}/")).map(|p| (p.to_string(), c.clone()))).collect();
        if dest.exists() && expected.is_empty() { return Err(format!("La skill «{dir}» ya existe fuera de este paquete")); }
        if tree(&dest)? != expected { return Err(format!("«{dir}» tiene cambios locales. Consérvalos antes de actualizar o quitar el paquete")); }
    }
    fs::create_dir_all(&receipts).map_err(fail)?;
    let stage = root.join(format!(".maquina-stage-{}-{}", std::process::id(), SEQUENCE.fetch_add(1, Ordering::Relaxed)));
    fs::create_dir(&stage).map_err(fail)?;
    let prepared = write_tree(&stage.join("new"), &files).and_then(|_| write_tree(&stage.join("receipt"), &files));
    if let Err(e) = prepared { let _ = fs::remove_dir_all(&stage); return Err(e); }
    fs::create_dir(stage.join("old")).map_err(fail)?;
    let mut moved_old = Vec::new(); let mut moved_new = Vec::new(); let mut moved_receipt = false;
    let result = (|| {
        for dir in &dirs {
            let dest = root.join(dir);
            if dest.exists() { fs::rename(&dest, stage.join("old").join(dir)).map_err(fail)?; moved_old.push(dir.clone()); }
            let new = stage.join("new").join(dir);
            if new.exists() { fs::rename(new, &dest).map_err(fail)?; moved_new.push(dir.clone()); }
        }
        if receipt.exists() { fs::rename(&receipt, stage.join("old-receipt")).map_err(fail)?; moved_receipt = true; }
        if !files.is_empty() { fs::rename(stage.join("receipt"), &receipt).map_err(fail)?; }
        Ok::<(), String>(())
    })();
    if let Err(e) = result {
        let mut rollback_errors = Vec::new();
        for dir in moved_new.iter().rev() { if let Err(e) = fs::remove_dir_all(root.join(dir)) { rollback_errors.push(fail(e)); } }
        for dir in moved_old.iter().rev() { if let Err(e) = fs::rename(stage.join("old").join(dir), root.join(dir)) { rollback_errors.push(fail(e)); } }
        if moved_receipt { if let Err(e) = fs::rename(stage.join("old-receipt"), &receipt) { rollback_errors.push(fail(e)); } }
        if !rollback_errors.is_empty() { return Err(format!("{e}. Recuperación pendiente en {}: {}", stage.display(), rollback_errors.join("; "))); }
        let _ = fs::remove_dir_all(&stage); return Err(e);
    }
    // A failed cleanup leaves only backups; the installed package and its receipt are already committed.
    let _ = fs::remove_dir_all(stage);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    fn sandbox() -> PathBuf {
        let p = std::env::temp_dir().join(format!("maquina-marketplace-{}-{}", std::process::id(), SEQUENCE.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&p).unwrap(); p
    }
    fn package(text: &str) -> Vec<(String, String)> {
        vec![("research/SKILL.md".into(), text.into()), ("research/references/guide.md".into(), "reference".into())]
    }
    #[test]
    fn installs_updates_and_removes_auxiliary_files() {
        let root = sandbox();
        install(&root, "research", &package("v1")).unwrap();
        assert_eq!(fs::read_to_string(root.join("research/references/guide.md")).unwrap(), "reference");
        install(&root, "research", &package("v2")).unwrap();
        assert_eq!(fs::read_to_string(root.join("research/SKILL.md")).unwrap(), "v2");
        remove(&root, "research").unwrap();
        assert!(!root.join("research").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn refuses_traversal_reserved_names_and_case_collisions_before_writing() {
        let root = sandbox();
        for path in ["../escape/SKILL.md", "research/../../escape", "C:/escape/SKILL.md", "research\\escape", "research/CON", "research/x:stream", "research/../x", "research/a.", "/research/SKILL.md"] {
            let mut files = package("new"); files.push((path.into(), "bad".into()));
            assert!(install(&root, "research", &files).is_err(), "{path}");
            assert!(!root.join("research").exists());
        }
        let mut files = package("new"); files.push(("research/skill.md".into(), "collision".into()));
        assert!(install(&root, "research", &files).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn never_overwrites_custom_skills_or_locally_edited_packages() {
        let root = sandbox();
        fs::create_dir(root.join("research")).unwrap();
        fs::write(root.join("research/SKILL.md"), "custom").unwrap();
        assert!(install(&root, "research", &package("v1")).is_err());
        fs::remove_dir_all(root.join("research")).unwrap();
        install(&root, "research", &package("v1")).unwrap();
        fs::write(root.join("research/SKILL.md"), "local edit").unwrap();
        assert!(install(&root, "research", &package("v2")).is_err());
        assert!(remove(&root, "research").is_err());
        assert_eq!(fs::read_to_string(root.join("research/SKILL.md")).unwrap(), "local edit");
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn preflights_every_directory_in_a_multi_skill_package() {
        let root = sandbox();
        fs::create_dir(root.join("other")).unwrap();
        fs::write(root.join("other/SKILL.md"), "mine").unwrap();
        let mut files = package("v1"); files.push(("other/SKILL.md".into(), "collision".into()));
        assert!(install(&root, "research", &files).is_err());
        assert!(!root.join("research").exists());
        assert_eq!(fs::read_to_string(root.join("other/SKILL.md")).unwrap(), "mine");
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn refuses_symlinked_package_directories() {
        let root = sandbox(); let outside = sandbox();
        #[cfg(windows)] let linked = std::os::windows::fs::symlink_dir(&outside, root.join("research"));
        #[cfg(unix)] let linked = std::os::unix::fs::symlink(&outside, root.join("research"));
        if linked.is_ok() {
            assert!(install(&root, "research", &package("v1")).is_err());
            assert!(!outside.join("SKILL.md").exists());
            fs::remove_dir(root.join("research")).or_else(|_| fs::remove_file(root.join("research"))).unwrap();
        }
        fs::remove_dir_all(root).unwrap(); fs::remove_dir_all(outside).unwrap();
    }
}
