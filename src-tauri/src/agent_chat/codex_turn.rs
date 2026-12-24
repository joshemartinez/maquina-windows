/// The UI may request cancellation before app-server assigns its turn ID.
#[derive(Default)]
pub struct CodexTurn {
    id: Option<String>,
    stopping: bool,
    sent: bool,
}

impl CodexTurn {
    pub fn accepts(&self, incoming: Option<&str>) -> bool {
        !matches!((self.id.as_deref(), incoming), (Some(a), Some(b)) if a != b)
    }

    pub fn bind(&mut self, id: &str) -> Option<&str> {
        if !self.accepts(Some(id)) {
            return None;
        }
        self.id.get_or_insert_with(|| id.to_owned());
        self.interrupt()
    }

    pub fn stop(&mut self) -> Option<&str> {
        self.stopping = true;
        self.interrupt()
    }

    pub fn interrupt_failed(&mut self) {
        self.sent = false;
        self.stopping = false;
    }

    fn interrupt(&mut self) -> Option<&str> {
        let id = self.id.as_deref()?;
        if !self.stopping || self.sent {
            return None;
        }
        self.sent = true;
        Some(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn early_stop_waits_for_id_and_interrupts_once() {
        let mut turn = CodexTurn::default();
        assert_eq!(turn.stop(), None);
        assert_eq!(turn.bind("first"), Some("first"));
        assert_eq!(turn.bind("first"), None);
        assert_eq!(turn.stop(), None);
        turn.interrupt_failed();
        assert_eq!(turn.stop(), Some("first"));
    }

    #[test]
    fn stale_completion_cannot_finish_new_turn() {
        let mut turn = CodexTurn::default();
        turn.bind("second");
        assert!(!turn.accepts(Some("first")));
        assert_eq!(turn.stop(), Some("second"));
        assert!(turn.accepts(Some("second")));
        assert!(turn.accepts(None));
    }
}
