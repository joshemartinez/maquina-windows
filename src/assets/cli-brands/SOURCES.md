# CLI brand marks

Colored variants from Lobe Icons (MIT), except the user-supplied Codex mark; other marks reuse the existing Maquina integration assets. Monochrome brands follow the application text color.

Grok reuses `src/assets/agents/grok.svg`. Hermes' XML namespace prefix is normalized for inline HTML SVG. The white-only Crush and Interpreter marks use `currentColor` to remain legible in both themes.

- claude: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/claude-color.svg
- codex: User-supplied `Codex Logo - Colored - zonalogo.com.svg`. Its CSS fill is inlined on the path to avoid global style collisions, and its inner `>_` prompt paths are filled `#ffffff` instead of left as transparent cutouts; geometry and gradient are unchanged. Also used in `public/integrations/clis/codex.svg`.
- deepseek-harness: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/deepseek-color.svg
- gemini: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/gemini-color.svg
- opencode: Existing Maquina asset: public/integrations/clis/opencode.svg
- pi: Existing Maquina asset: public/integrations/clis/pi.svg
- qwen: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/qwen-color.svg
- copilot: Existing Maquina asset: public/integrations/clis/githubcopilot.svg
- continue: Existing Maquina asset: public/integrations/clis/continue.svg
- cline: Existing Maquina asset: public/integrations/clis/cline.svg
- kilo: Existing Maquina asset: public/integrations/clis/kilo.svg
- amp: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/amp-color.svg
- crush: Existing Maquina asset: public/integrations/clis/crush.svg
- openclaw: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/openclaw-color.svg
- mistral: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/mistral-color.svg
- aider: Existing Maquina asset: public/integrations/clis/aider.svg
- openhands: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/openhands-color.svg
- kimi: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/kimi-color.svg
- hermes: Existing Maquina asset: public/integrations/clis/hermes.svg
- nanobot: Existing Maquina asset: public/integrations/clis/nanobot.svg
- interpreter: Existing Maquina asset: public/integrations/clis/interpreter.svg
- ollama: Existing Maquina asset: public/integrations/clis/ollama.svg
- lmstudio: Existing Maquina asset: public/integrations/clis/lmstudio.svg
- gh: Existing Maquina asset: public/integrations/clis/github.svg
- goose: Existing Maquina asset: public/integrations/clis/goose.svg
- cursor: Existing Maquina asset: public/integrations/clis/cursor.svg
- kiro: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/kiro-color.svg
- antigravity: https://raw.githubusercontent.com/lobehub/lobe-icons/master/packages/static-svg/icons/antigravity-color.svg

## Single-colour marks (`src/assets/agents`)

Used for compact agent logos (usage rings, the dynamic island). Most follow the text colour; Codex retains the user-supplied gradient in every placement.

Clawd, Claude Code's pixel mascot, is `src/assets/clawd-mark.svg`, drawn from Maquina's own Clawd silhouette (`src/lib/mascot/obaExtra.ts`) with the eyes cut out. The dynamic island and the terminal tabs use it for Claude Code (`CliMonoIcon mascot`); the usage rings keep Anthropic's mark (`agents/claude.svg`). Gemini, Qwen, DeepSeek Harness (`deepseek.svg`), Amp, OpenClaw, OpenHands, Kimi, Kilo (`kilocode.svg`) and Kiro come unchanged from Lobe Icons (MIT) `packages/static-svg/icons/<name>.svg`.
