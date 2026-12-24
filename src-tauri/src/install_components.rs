use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::{fs, path::Path};

#[cfg(windows)]
pub(crate) const FILE_NAME: &str = "maquina-components.json";

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(crate) struct InstallComponents {
    pub terminal: bool,
    pub spaces: bool,
    pub bots: bool,
}

impl Default for InstallComponents {
    fn default() -> Self {
        Self { terminal: true, spaces: true, bots: true }
    }
}

#[cfg(windows)]
impl InstallComponents {
    pub fn any(self) -> bool {
        self.terminal || self.spaces || self.bots
    }

    pub fn read_from(dir: &Path) -> Self {
        fs::read(dir.join(FILE_NAME))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|selection| selection.any())
            .unwrap_or_default()
    }
}
