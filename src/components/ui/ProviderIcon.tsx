import React from "react";
import type { ProviderId } from "../../lib/aiProviders";
import { catalogProvider } from "../../lib/providerCatalog";
import { useSettingsStore } from "../../store/useSettingsStore";
import ollama from "../../assets/providers/ollama.svg?raw";
import lmstudio from "../../assets/providers/lmstudio.svg?raw";
import openrouter from "../../assets/providers/openrouter.svg?raw";
import anthropic from "../../assets/providers/anthropic.svg?raw";
import openai from "../../assets/providers/openai.svg?raw";
import opencode from "../../assets/providers/opencode.svg?raw";
import gemini from "../../assets/providers/gemini.svg?raw";

/** The brands' own single-colour marks: they take the text colour of whatever they sit in. */
const bare = (svg: string) => svg.replace(/<title>.*?<\/title>/, "");
const MARKS: Record<ProviderId, string> = {
  ollama: bare(ollama),
  lmstudio: bare(lmstudio),
  openrouter: bare(openrouter),
  anthropic: bare(anthropic),
  openai: bare(openai),
  opencode: bare(opencode),
  gemini: bare(gemini),
};

export const ProviderIcon: React.FC<{ provider: ProviderId; className?: string }> = ({ provider, className = "h-3.5 w-3.5" }) => {
  const custom = useSettingsStore(state => state.providers.customProviders);
  const icon = catalogProvider(provider, custom)?.icon;
  if (!MARKS[provider] && icon) return <span aria-hidden className={`inline-block shrink-0 ${className}`} style={{ backgroundColor: "currentColor", maskImage: `url("${icon}")`, maskSize: "contain", maskPosition: "center", maskRepeat: "no-repeat", WebkitMaskImage: `url("${icon}")`, WebkitMaskSize: "contain", WebkitMaskPosition: "center", WebkitMaskRepeat: "no-repeat" }} />;
  return (
  <span
    aria-hidden
    className={`inline-flex shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full ${className}`}
    dangerouslySetInnerHTML={{ __html: MARKS[provider] }}
  />
  );
};

/** Icon and name side by side, for option rows and labels. A plain function (not a component) so a Select can read the text. */
export const providerName = (provider: ProviderId, label: string): React.ReactElement => (
  <span className="inline-flex items-center gap-2">
    <ProviderIcon provider={provider} />
    {label}
  </span>
);
