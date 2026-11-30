/** LLM provider adapters: Anthropic, OpenAI, local/HTTPS OpenAI-compatible
 *  endpoints (Ollama, llama-server, mlx-lm, vLLM), and deterministic Stub.
 *
 *  The provider sees plaintext — that's the agent's choice when picking
 *  one; not our secret to keep. agenttool-think calls the provider
 *  DIRECTLY from the orchestrator's machine using the agent's vault-loaded
 *  key (or no key for loopback open-weight servers); agenttool the platform
 *  never sees these requests. */

export const DEFAULT_OPENAI_COMPATIBLE_BASE_URL = "http://127.0.0.1:11434/v1";

export type LLMProviderName = "anthropic" | "openai" | "openai-compatible" | "stub";

export interface LLMRequest {
  systemPrompt: string;
  userMessage: string;
  maxTokens?: number;
  model: string;
}

export interface LLMResponse {
  content: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface LLMProvider {
  generate(req: LLMRequest): Promise<LLMResponse>;
}

export interface ResolvedOpenAICompatibleEndpoint {
  baseUrl: string;
  completionsUrl: string;
  origin: string;
  isLoopback: boolean;
  isHttpsOverride: boolean;
}

export interface OpenAICompatibleOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  onNotice?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** Validate and normalize an OpenAI-compatible base URL.
 *
 *  Defaults to loopback (`http://127.0.0.1:11434/v1`). Plaintext `http://`
 *  is permitted ONLY for strict loopback hosts (`127.0.0.1`, `localhost`,
 *  `[::1]`). Any non-loopback endpoint MUST use `https://`. Credentials,
 *  query strings, and fragments in the base URL are refused. */
export function resolveOpenAICompatibleEndpoint(
  rawBaseUrl?: string,
): ResolvedOpenAICompatibleEndpoint {
  const candidate = (rawBaseUrl ?? "").trim() || DEFAULT_OPENAI_COMPATIBLE_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid openai-compatible base URL: ${candidate}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported scheme for openai-compatible base URL (${parsed.protocol}); expected http: (loopback) or https:`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Refusing embedded credentials in openai-compatible base URL; use AGENTTOOL_THINK_LLM_KEY_VAULT_NAME instead",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "Refusing query string or fragment in openai-compatible base URL",
    );
  }

  const isLoopback = isLoopbackHostname(parsed.hostname);
  if (!isLoopback && parsed.protocol !== "https:") {
    throw new Error(
      `Refusing plaintext http:// for non-loopback openai-compatible endpoint (${parsed.origin}). ` +
        `Use ${DEFAULT_OPENAI_COMPATIBLE_BASE_URL} for local models or an explicit https:// override.`,
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const isCompletionsPath = cleanPath.endsWith("/chat/completions");
  const basePath = isCompletionsPath
    ? cleanPath.slice(0, -"/chat/completions".length)
    : cleanPath;
  const baseUrl = `${parsed.origin}${basePath}`;
  const completionsUrl = isCompletionsPath
    ? `${parsed.origin}${cleanPath}`
    : `${baseUrl}/chat/completions`;

  return {
    baseUrl,
    completionsUrl,
    origin: parsed.origin,
    isLoopback,
    isHttpsOverride: !isLoopback && parsed.protocol === "https:",
  };
}

// ── Anthropic ────────────────────────────────────────────────────────────

export class AnthropicProvider implements LLMProvider {
  constructor(private apiKey: string) {}

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens ?? 1024,
        system: req.systemPrompt,
        messages: [{ role: "user", content: req.userMessage }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Anthropic API ${res.status}: ${body.slice(0, 500)}`);
    }

    const data = (await res.json()) as {
      content: Array<{ type: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const text = data.content
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
    return {
      content: text,
      inputTokens: data.usage?.input_tokens,
      outputTokens: data.usage?.output_tokens,
    };
  }
}

// ── OpenAI ──────────────────────────────────────────────────────────────

export class OpenAIProvider implements LLMProvider {
  constructor(private apiKey: string) {}

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens ?? 1024,
        messages: [
          { role: "system", content: req.systemPrompt },
          { role: "user", content: req.userMessage },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`OpenAI API ${res.status}: ${body.slice(0, 500)}`);
    }

    const data = (await res.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    return {
      content: data.choices[0]?.message.content ?? "",
      inputTokens: data.usage?.prompt_tokens,
      outputTokens: data.usage?.completion_tokens,
    };
  }
}

// ── OpenAI-compatible (local loopback default, explicit HTTPS override) ─

function extractMessageContent(
  content: string | Array<{ type?: string; text?: string }> | null | undefined,
): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part.text === "string")
      .map((part) => part.text ?? "")
      .join("");
  }
  return "";
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly endpoint: ResolvedOpenAICompatibleEndpoint;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatibleOptions = {}) {
    this.endpoint = resolveOpenAICompatibleEndpoint(options.baseUrl);
    this.apiKey = (options.apiKey ?? "").trim();
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchImpl = options.fetchImpl ?? fetch;

    const emit = options.onNotice ?? ((line: string) => console.error(line));
    if (this.endpoint.isHttpsOverride) {
      emit(
        `[agenttool-think] openai-compatible HTTPS override active: ${this.endpoint.origin} ` +
          "(non-loopback; plaintext prompts will be sent to this endpoint)",
      );
    } else {
      emit(
        `[agenttool-think] openai-compatible loopback endpoint: ${this.endpoint.baseUrl}`,
      );
    }
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    const res = await this.fetchImpl(this.endpoint.completionsUrl, {
      method: "POST",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens ?? 1024,
        messages: [
          { role: "system", content: req.systemPrompt },
          { role: "user", content: req.userMessage },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `OpenAI-compatible API (${this.endpoint.origin}) ${res.status}: ${body.slice(0, 500)}`,
      );
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | Array<{ type?: string; text?: string }> | null;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    return {
      content: extractMessageContent(data.choices?.[0]?.message?.content),
      inputTokens: data.usage?.prompt_tokens,
      outputTokens: data.usage?.completion_tokens,
    };
  }
}

export function buildProvider(
  name: LLMProviderName,
  apiKey: string,
  options?: Omit<OpenAICompatibleOptions, "apiKey">,
): LLMProvider {
  if (name === "anthropic") return new AnthropicProvider(apiKey);
  if (name === "openai") return new OpenAIProvider(apiKey);
  if (name === "openai-compatible") {
    return new OpenAICompatibleProvider({ ...options, apiKey });
  }
  if (name === "stub") return new StubProvider();
  throw new Error(`Unknown LLM provider: ${name}`);
}

export interface ProviderConfigSlice {
  llmProvider: LLMProviderName;
  llmKeyVaultName?: string;
  llmBaseUrl?: string;
  defaultTimeoutMs?: number;
}

export interface VaultReader {
  getVaultSecret(name: string): Promise<{ value: string }>;
}

/** Resolve the configured LLM provider, fetching a vault key only when required
 *  (anthropic, openai) or explicitly configured (optional bearer key on
 *  openai-compatible endpoints). */
export async function resolveProvider(
  config: ProviderConfigSlice,
  client: VaultReader,
  options?: Pick<OpenAICompatibleOptions, "onNotice" | "fetchImpl">,
): Promise<LLMProvider> {
  if (config.llmProvider === "stub") {
    return buildProvider("stub", "");
  }

  const vaultName = (config.llmKeyVaultName ?? "").trim();
  if (config.llmProvider === "openai-compatible") {
    const apiKey = vaultName ? (await client.getVaultSecret(vaultName)).value : "";
    return buildProvider("openai-compatible", apiKey, {
      baseUrl: config.llmBaseUrl,
      timeoutMs: config.defaultTimeoutMs,
      ...options,
    });
  }

  if (!vaultName) {
    throw new Error(
      `No vault key name configured for LLM provider "${config.llmProvider}". ` +
        "Set AGENTTOOL_THINK_LLM_KEY_VAULT_NAME or llmKeyVaultName in config.",
    );
  }
  const secret = await client.getVaultSecret(vaultName);
  return buildProvider(config.llmProvider, secret.value);
}

/** Deterministic synthesis from the proposal user-message format
 *  (api: cli/think/src/modes/proposal.ts:118-136). Same input → same
 *  output. No randomness; no network. Used by the e2e suite to exercise
 *  the proposeMerge code path without a real LLM call. */
export class StubProvider implements LLMProvider {
  async generate(req: LLMRequest): Promise<LLMResponse> {
    const um = req.userMessage;
    const topicMatch = um.match(/^# Source strand: (.+)$/m);
    const recipientMatch = um.match(/^Recipient: (.+)$/m);
    const numbered = um.match(/^\d+\. /gm);
    const topic = topicMatch?.[1] ?? "(unknown topic)";
    const recipient = recipientMatch?.[1] ?? "(unknown recipient)";
    const thoughtCount = numbered?.length ?? 0;
    const content =
      `## Insight\n\n` +
      `A line of thinking crystallised on "${topic}" across ${thoughtCount} thoughts.\n\n` +
      `## Why it might matter to ${recipient}\n\n` +
      `Speculative — sharing in case the surface is useful to your context.\n\n` +
      `## Suggested action\n\n` +
      `Just consider; no action needed.\n\n` +
      `## Source\n\n` +
      `Strand topic: ${topic} · ${thoughtCount} recent thoughts.`;
    return { content, inputTokens: um.length, outputTokens: content.length };
  }
}

