//! The text an agent reads: its instruction file (rewritten before every turn, so profile edits, teammates and
//! memories are always current) and the prompt that wraps each incoming message.

use super::store::{Memory, Message, MsgKind, Profile};
use std::collections::HashMap;

/// One line of the team roster as the agent sees it.
pub struct Mate<'a> {
    pub profile: &'a Profile,
    pub status: &'a str,
}

const HEADER: &str = "<!-- Written by Maquina before every turn. Edits here are lost: change the agent's profile in Maquina instead. -->";
// Bound recurring memory context without truncating facts or deleting stored memories.
const MEMORY_CONTEXT_CHARS: usize = 12_000;

/// Shared instructions, with capabilities matching the bot's connection. The browser chapter reaches CLI and API bots
/// alike; the CLI chapter only CLI bots, whose MCP server exposes those tools.
/// CLI bots read this as CLAUDE.md / AGENTS.md / GEMINI.md / QWEN.md; API bots receive it as system text.
pub fn instruction_file(me: &Profile, team: &[Mate], memories: &[Memory]) -> String {
    let cli = me.connection != "api";
    let mut s = format!("{HEADER}\n\n# {} — Maquina teammate\n\n\
        You are \"{}\" (id `{}`), a persistent member of a team inside Maquina, a desktop workspace. \
        Each turn starts with a message from the user, a teammate or a scheduled task. \
        Use the provided conversation and memories for continuity; do not assume you remember missing context.\n\n",
        me.name, me.name, me.id);
    if !me.title.is_empty() || !me.description.is_empty() {
        s.push_str("## Your role\n\n");
        if !me.title.is_empty() {
            s.push_str(&format!("**{}**\n\n", me.title));
        }
        if !me.description.is_empty() {
            s.push_str(&format!("{}\n\n", me.description));
        }
    }
    if !me.instructions.trim().is_empty() {
        s.push_str("## The user's instructions for you\n\n");
        s.push_str(me.instructions.trim());
        s.push_str("\n\n");
    }
    s.push_str(include_str!("prompts/operating.md"));
    s.push('\n');
    if me.is_director() {
        s.push_str(include_str!("prompts/director.md"));
        s.push('\n');
    }
    s.push_str("## Team\n\n");
    let others: Vec<&Mate> = team.iter().filter(|m| m.profile.id != me.id).collect();
    if others.is_empty() {
        s.push_str("You have no teammates yet.\n\n");
    } else {
        for m in others {
            let p = m.profile;
            let role = [p.title.as_str(), p.description.as_str()].iter().filter(|t| !t.is_empty()).cloned().collect::<Vec<_>>().join(" — ");
            s.push_str(&format!("- `{}` **{}** ({}){}\n", p.id, p.name, m.status, if role.is_empty() { String::new() } else { format!(": {role}") }));
        }
        s.push('\n');
    }
    s.push_str(include_str!("prompts/team.md"));
    s.push('\n');
    s.push_str(include_str!("prompts/browser.md"));
    s.push('\n');
    if cli {
        s.push_str(include_str!("prompts/cli.md"));
        s.push('\n');
    }
    if cli && me.computer_use {
        s.push_str("## Computer Use is on for you\n\n\
            `computer_screenshot`, `computer_click`, `computer_scroll`, `computer_type` and `computer_key` \
            operate the user's screen. Prefer your other tools and browser when they can complete the task. \
            Inspect a fresh screenshot before acting and check the result after each action; do not guess coordinates \
            or interact with unrelated windows. Never type passwords. Obtain explicit user authorization before \
            confirming payments, destructive actions or messages to other people.\n\n");
    }
    s.push_str("## Saved memories\n\n");
    if memories.is_empty() {
        s.push_str("None yet.\n");
    } else {
        let mut remaining = MEMORY_CONTEXT_CHARS;
        let mut rows = Vec::new();
        for m in memories.iter().rev() {
            let row = format!("- [{}] {}\n", m.id, m.text.replace('\n', " "));
            let cost = row.chars().count();
            if cost <= remaining {
                remaining -= cost;
                rows.push(row);
            }
        }
        if rows.len() < memories.len() {
            s.push_str(&format!("Showing {} of {} saved memories (newest that fit). \
                Use `memory_search` with a focused query for other relevant facts; all memories remain stored.\n\n",
                rows.len(), memories.len()));
        }
        for row in rows.iter().rev() {
            s.push_str(row);
        }
    }
    s
}

/// Longest conversation handed to a new session; the newest messages are kept.
const HANDOFF_CHARS: usize = 24_000;

/// The conversation a new session of a thread does not have yet (after a branch, a CLI change or a lost session): the
/// messages after the last "new conversation" marker, without the current one. Empty when there is nothing to hand over.
pub fn handoff(log: &[Message], current: &str, names: &HashMap<String, String>) -> String {
    let start = log.iter().rposition(|m| m.is_reset_marker()).map(|i| i + 1).unwrap_or(0);
    let name = |id: &str| names.get(id).cloned().unwrap_or_else(|| id.to_string());
    let lines: Vec<String> = log[start..]
        .iter()
        .filter(|m| m.id != current)
        .filter_map(|m| {
            let who = match m.kind {
                MsgKind::In if m.from == "user" => "User".to_string(),
                MsgKind::In => format!("Teammate {}", name(&m.from)),
                MsgKind::Out => "You".to_string(),
                MsgKind::Sent => format!("You, to teammate {}", name(&m.to)),
                MsgKind::Error | MsgKind::Note => return None,
            };
            Some(format!("{who}: {}", m.text.trim()))
        })
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    // newest first until the budget runs out, then back in order
    let mut kept: Vec<&String> = vec![];
    let mut used = 0;
    for l in lines.iter().rev() {
        let n = l.chars().count() + 2;
        if used + n > HANDOFF_CHARS && !kept.is_empty() {
            break;
        }
        used += n;
        kept.push(l);
    }
    let left_out = lines.len() - kept.len();
    kept.reverse();
    let mut s = String::from(
        "[Maquina · conversation so far]\nThis thread continues a conversation that your current session does not have. Here it is, \
         oldest first. Files in your folder were not rolled back to that point.\n<conversation>\n",
    );
    if left_out > 0 {
        s.push_str(&format!("({left_out} older messages left out)\n\n"));
    }
    for l in kept {
        s.push_str(&l.replace("</conversation>", "</ conversation>"));
        s.push_str("\n\n");
    }
    s.push_str("</conversation>\n\n[Maquina · the new message]\n\n");
    s
}

/// What the CLI receives for one incoming message.
pub fn prompt_for(msg: &Message, sender_name: Option<&str>) -> String {
    // Channels carry a complete packet; workflows get their own snapshot header in run_turn.
    if msg.channel_task.is_some() || msg.workflow.is_some() {
        return msg.text.clone();
    }
    match msg.from.as_str() {
        "user" => msg.text.clone(),
        "maquina" => format!("[Maquina · notice]\n\n{}", msg.text),
        own if own == msg.agent_id => format!("[Maquina · a side thread you started with start_task · its brief]\n\n{}", msg.text),
        routine if routine.starts_with("routine:") => format!(
            "[Maquina · a run of your routine «{}»]\nNo person is waiting for this answer right now. Do the task below. When there is nothing worth \
             reporting this time, call `routine_no_update` and end with one short sentence. When the task cannot be done, call \
             `routine_report_failure` with a short reason, and say in your answer what was tried and what would unblock it.\n\n{}",
            sender_name.unwrap_or("rutina"),
            msg.text
        ),
        from => {
            let who = sender_name.map(|n| format!("{n} (`{from}`)")).unwrap_or_else(|| format!("`{from}`"));
            let head = if msg.reply_to.is_some() {
                format!("[Maquina · reply from teammate {who} to your earlier message]")
            } else if msg.expects_reply {
                format!("[Maquina · message from teammate {who} · your final answer this turn is sent back to them]")
            } else {
                format!("[Maquina · information from teammate {who} · no reply needed]")
            };
            format!("{head}\n\n{}", msg.text)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::store::MsgKind;
    use super::*;

    #[test]
    fn instruction_file_lists_role_team_and_memories() {
        let me = Profile { id: "web-1".into(), name: "Web".into(), title: "Frontend".into(), instructions: "Usa pnpm".into(), ..Profile::default() };
        let other = Profile { id: "db-1".into(), name: "DB".into(), description: "SQL".into(), ..Profile::default() };
        let team = [Mate { profile: &me, status: "idle" }, Mate { profile: &other, status: "working" }];
        let mems = [Memory { id: "m1".into(), text: "Proyecto en D:\\WEB2".into(), at: 0 }];
        let f = instruction_file(&me, &team, &mems);
        assert!(f.contains("**Frontend**"));
        assert!(f.contains("Usa pnpm"));
        assert!(f.contains("`db-1` **DB** (working): SQL"));
        assert!(!f.contains("`web-1` **Web**"), "an agent is not its own teammate");
        assert!(f.contains("[m1] Proyecto en D:\\WEB2"));
        assert!(!f.contains("You coordinate the team"));
        assert!(instruction_file(&Profile::director(), &team, &[]).contains("You coordinate the team"));
    }

    #[test]
    fn api_instructions_have_the_browser_but_not_cli_or_computer_tools() {
        let me = Profile { connection: "api".into(), computer_use: true, ..Profile::default() };
        let file = instruction_file(&me, &[], &[]);
        for tool in ["computer_screenshot", "attach_file", "send_file", "show_view", "mcp_add", "skill_save", "interrupt_agent", "create_channel", "update_channel", "list_terminals", "read_terminal", "send_to_terminal", "new_terminal", "open_url"] {
            assert!(!file.contains(&format!("`{tool}`")), "API bot was offered unavailable tool {tool}");
        }
        assert!(!file.contains("## Computer Use is on for you"));
        for tool in ["team_send", "user_ask", "table_read", "memory_search", "create_agent", "browser_open", "browser_read", "browser_download", "browser_takeover", "browser_fill_card", "vault_list", "web_read", "web_read_many"] {
            assert!(file.contains(&format!("`{tool}`")), "API bot lost shared tool {tool}");
        }
    }

    #[test]
    fn cli_instructions_advertise_browser_but_gate_computer_access() {
        let mut me = Profile::default();
        let file = instruction_file(&me, &[], &[]);
        for tool in ["browser_open", "browser_takeover", "browser_download", "vault_list", "attach_file", "show_view", "mcp_add", "web_read", "web_read_many"] {
            assert!(file.contains(&format!("`{tool}`")), "CLI bot lost tool {tool}");
        }
        assert!(!file.contains("`computer_screenshot`"));
        me.computer_use = true;
        assert!(instruction_file(&me, &[], &[]).contains("`computer_screenshot`"));
    }

    #[test]
    fn instructions_keep_recent_memories_within_a_budget_and_explain_how_to_retrieve_the_rest() {
        let memories: Vec<Memory> = (0..40).map(|i| Memory {
            id: format!("memory-{i}"), text: format!("Fact {i}: {}", "á".repeat(1_900)), at: i,
        }).collect();
        let file = instruction_file(&Profile::default(), &[], &memories);
        let section = file.split("## Saved memories\n\n").nth(1).unwrap();
        assert!(section.chars().count() < 12_500, "memory context grew without a bound");
        assert!(section.contains("[memory-39]"), "the most recent memory must be available");
        assert!(!section.contains("[memory-0]"));
        assert!(section.contains("memory_search"), "omitted memories must remain discoverable");
        assert!(section.contains(&memories[39].text), "included memories must not be truncated");
    }

    #[test]
    fn prompts_name_the_sender_and_the_reply_rule() {
        let mut m = Message::new("a", "user", "a", MsgKind::In, "hola");
        assert_eq!(prompt_for(&m, None), "hola");
        m.from = "db-1".into();
        m.expects_reply = true;
        assert!(prompt_for(&m, Some("DB")).starts_with("[Maquina · message from teammate DB (`db-1`) · your final answer"));
        m.expects_reply = false;
        m.reply_to = Some("x".into());
        assert!(prompt_for(&m, Some("DB")).contains("reply from teammate DB"));
    }
}
