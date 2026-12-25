// model-registry.js
// Shared declarative model registry for Sourceverse (Threads, Bookmarks, Experiment 2 & helpers).
// Add future models as a single entry below.

export const DEFAULT_GEMINI_MODEL = "gemini-helium";
export const DEFAULT_GROK_MODEL = "grok-4.7";

export const VALID_THINKING_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh"]);

export const GEMINI_SAFETY_BLOCK_NONE = [
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
];

export const MODEL_REGISTRY = {
  "gemini-helium": {
    provider: "gemini",
    label: "Gemini Helium",
    flags: ["--helium", "--4-helium", "--gemini"],
    generationConfig: {
      thinkingConfig: { thinkingLevel: "low" }
    }
  },
  "gemini-4-hydrogen": {
    provider: "gemini",
    label: "Gemini 4 Hydrogen",
    flags: ["--4-hydrogen", "--hydrogen"],
    generationConfig: {
      thinkingConfig: { thinkingLevel: "low" }
    }
  },
  "gemini-3.5-flash-lite": {
    provider: "gemini",
    label: "Gemini 3.5 Flash-Lite",
    flags: ["--3.5-lite", "--flash-lite"],
    generationConfig: {
      temperature: 0.8,
      thinkingConfig: { thinkingLevel: "minimal" }
    }
  },
  "gemini-3.8-flash": {
    provider: "gemini",
    label: "Gemini 3.8 Flash",
    flags: ["--3.8-flash"],
    generationConfig: {
      temperature: 0.8,
      thinkingConfig: { thinkingLevel: "low" }
    }
  },
  "gemini-4-argon": {
    provider: "gemini",
    label: "Gemini 4 Argon",
    flags: ["--4-argon", "--argon"],
    generationConfig: {
      thinkingConfig: { thinkingLevel: "low" }
    }
  },
  "gemini-4-neon": {
    provider: "gemini",
    label: "Gemini 4 Neon",
    flags: ["--4-neon", "--neon"],
    generationConfig: {
      thinkingConfig: { thinkingLevel: "low" }
    }
  },
  "grok-4.7": {
    provider: "xai",
    label: "Grok 4.7",
    flags: ["--grok"],
    generationConfig: {
      temperature: 0.85,
      reasoning_effort: "low"
    }
  },
  "gemma-12b": {
    provider: "local",
    label: "Gemma 4 12B (local)",
    apiModel: "unsloth/gemma-4-12b-it-GGUF:UD-Q4_K_XL",
    flags: ["--12b"],
    generationConfig: {
      temperature: 0.65
    }
  },
  "gemma-e4b": {
    provider: "local",
    label: "Gemma 4 E4B (local)",
    apiModel: "ggml-org/gemma-4-E4B-it-GGUF",
    flags: ["--e4b"],
    generationConfig: {
      temperature: 0.65
    }
  }
};

export function resolveThinkingLevelFromArgs(args = process.argv.slice(2)) {
  const eqArg = args.find(
    a => a.startsWith("--thinking=") || a.startsWith("--thinking-level=")
  );
  let raw = null;
  if (eqArg) {
    raw = eqArg.split("=").slice(1).join("=").trim().toLowerCase();
  } else {
    const idx = args.findIndex(a => a === "--thinking" || a === "--thinking-level");
    if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
      raw = args[idx + 1].trim().toLowerCase();
    }
  }
  return raw && VALID_THINKING_LEVELS.has(raw) ? raw : null;
}

export function getModelSpec(modelId) {
  if (modelId && MODEL_REGISTRY[modelId]) {
    const entry = MODEL_REGISTRY[modelId];
    return {
      id: modelId,
      ...entry,
      generationConfig: entry.generationConfig
        ? {
            ...entry.generationConfig,
            ...(entry.generationConfig.thinkingConfig
              ? { thinkingConfig: { ...entry.generationConfig.thinkingConfig } }
              : {})
          }
        : {}
    };
  }
  const cleanId = String(modelId || DEFAULT_GEMINI_MODEL).trim();
  if (cleanId.startsWith("grok")) {
    return {
      id: cleanId,
      provider: "xai",
      label: cleanId,
      flags: [],
      generationConfig: { temperature: 0.85, reasoning_effort: "low" }
    };
  }
  if (cleanId.startsWith("gemma")) {
    return {
      id: cleanId,
      provider: "local",
      label: cleanId,
      apiModel: cleanId,
      flags: [],
      generationConfig: { temperature: 0.65 }
    };
  }
  return {
    id: cleanId,
    provider: "gemini",
    label: cleanId,
    flags: [],
    generationConfig: { thinkingConfig: { thinkingLevel: "low" } }
  };
}

export function resolveModelFromArgs(args = process.argv.slice(2), defaultModelId = DEFAULT_GEMINI_MODEL) {
  const cliThinking = resolveThinkingLevelFromArgs(args);

  const attachThinking = (spec) => {
    if (cliThinking && spec.provider === "gemini") {
      return {
        ...spec,
        generationConfig: {
          ...(spec.generationConfig || {}),
          thinkingConfig: {
            ...(spec.generationConfig?.thinkingConfig || {}),
            thinkingLevel: cliThinking
          }
        }
      };
    }
    return spec;
  };

  // 1. Explicit --model=<id> or --model <id> takes highest priority
  const eqArg = args.find(a => a.startsWith("--model="));
  if (eqArg) {
    const id = eqArg.split("=").slice(1).join("=").trim();
    if (id) return attachThinking(getModelSpec(id));
  }
  const idx = args.indexOf("--model");
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return attachThinking(getModelSpec(args[idx + 1].trim()));
  }

  // 2. Check provider switches (--gemini / --grok) and registered flag aliases (last wins)
  let matchedId = null;
  for (const arg of args) {
    if (arg === "--gemini" || arg === "--use-gemini") {
      matchedId = DEFAULT_GEMINI_MODEL;
      continue;
    }
    if (arg === "--grok" || arg === "--use-grok") {
      matchedId = DEFAULT_GROK_MODEL;
      continue;
    }
    for (const [id, spec] of Object.entries(MODEL_REGISTRY)) {
      if (Array.isArray(spec.flags) && spec.flags.includes(arg)) {
        matchedId = id;
      }
    }
  }

  return attachThinking(getModelSpec(matchedId || defaultModelId));
}

export async function callGeminiText(
  modelId,
  {
    systemInstruction = null,
    prompt,
    responseMimeType = null,
    maxOutputTokens = 8192,
    temperature = undefined,
    thinkingLevel = undefined,
    timeoutMs = 90000
  }
) {
  const apiKey = process.env.GEMINI_API_KEY1 || process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY1 missing in environment.");

  const spec = getModelSpec(modelId || DEFAULT_GEMINI_MODEL);
  const effectiveThinking =
    (typeof thinkingLevel === "string" && VALID_THINKING_LEVELS.has(thinkingLevel.toLowerCase())
      ? thinkingLevel.toLowerCase()
      : null) ||
    resolveThinkingLevelFromArgs() ||
    spec.generationConfig?.thinkingConfig?.thinkingLevel ||
    null;

  // Ensure higher thinking levels have enough headroom so thought tokens do not starve output
  const effectiveMaxOutputTokens =
    effectiveThinking && ["medium", "high", "xhigh"].includes(effectiveThinking)
      ? Math.max(maxOutputTokens, 16384)
      : maxOutputTokens;

  const generationConfig = {
    ...(spec.generationConfig || {}),
    maxOutputTokens: effectiveMaxOutputTokens
  };

  if (effectiveThinking) {
    generationConfig.thinkingConfig = {
      ...(spec.generationConfig?.thinkingConfig || {}),
      thinkingLevel: effectiveThinking
    };
  }

  if (typeof temperature === "number") {
    generationConfig.temperature = temperature;
  }
  if (responseMimeType) {
    generationConfig.responseMimeType = responseMimeType;
  }

  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    safetySettings: GEMINI_SAFETY_BLOCK_NONE,
    generationConfig
  };

  if (systemInstruction) {
    body.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${spec.id}:generateContent?key=${apiKey}`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    throw new Error(`Gemini API (${spec.id}) Status ${res.status}: ${await res.text()}`);
  }

  const data = await res.json();
  const candidate = data.candidates?.[0];
  if (candidate?.finishReason === "SAFETY") {
    throw new Error(`Gemini (${spec.id}) blocked output due to core platform safety.`);
  }

  const text = (candidate?.content?.parts || [])
    .filter(p => !p.thought && typeof p.text === "string")
    .map(p => p.text)
    .join("")
    .trim();

  if (!text) {
    throw new Error(
      `Empty response from Gemini (${spec.id}) (finishReason: ${candidate?.finishReason || "UNKNOWN"}).`
    );
  }

  return text;
}
