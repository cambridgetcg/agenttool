import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import {
  DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
  OpenAICompatibleProvider,
  buildProvider,
  isLoopbackHostname,
  resolveOpenAICompatibleEndpoint,
  resolveProvider,
} from "../src/llm";

describe("resolveOpenAICompatibleEndpoint", () => {
  test("defaults to 127.0.0.1 loopback when baseUrl is omitted or blank", () => {
    for (const input of [undefined, "", "   "]) {
      const ep = resolveOpenAICompatibleEndpoint(input);
      expect(ep.baseUrl).toBe(DEFAULT_OPENAI_COMPATIBLE_BASE_URL);
      expect(ep.completionsUrl).toBe("http://127.0.0.1:11434/v1/chat/completions");
      expect(ep.origin).toBe("http://127.0.0.1:11434");
      expect(ep.isLoopback).toBe(true);
      expect(ep.isHttpsOverride).toBe(false);
    }
  });

  test("accepts strict loopback hosts over http or https and strips trailing slashes", () => {
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("0.0.0.0")).toBe(false);
    expect(isLoopbackHostname("192.168.1.10")).toBe(false);

    const v6 = resolveOpenAICompatibleEndpoint("http://[::1]:8080/v1///");
    expect(v6.baseUrl).toBe("http://[::1]:8080/v1");
    expect(v6.completionsUrl).toBe("http://[::1]:8080/v1/chat/completions");
    expect(v6.isLoopback).toBe(true);
    expect(v6.isHttpsOverride).toBe(false);

    const localFull = resolveOpenAICompatibleEndpoint(
      "http://localhost:8000/v1/chat/completions",
    );
    expect(localFull.baseUrl).toBe("http://localhost:8000/v1");
    expect(localFull.completionsUrl).toBe("http://localhost:8000/v1/chat/completions");
  });

  test("permits non-loopback endpoints only over https:// and flags isHttpsOverride", () => {
    const remote = resolveOpenAICompatibleEndpoint("https://models.example.net/v1/");
    expect(remote.baseUrl).toBe("https://models.example.net/v1");
    expect(remote.completionsUrl).toBe("https://models.example.net/v1/chat/completions");
    expect(remote.origin).toBe("https://models.example.net");
    expect(remote.isLoopback).toBe(false);
    expect(remote.isHttpsOverride).toBe(true);
  });

  test("refuses plaintext http:// to non-loopback hosts, non-http schemes, credentials, and query/hash", () => {
    expect(() =>
      resolveOpenAICompatibleEndpoint("http://192.168.50.10:11434/v1"),
    ).toThrow(/Refusing plaintext http:\/\//);
    expect(() =>
      resolveOpenAICompatibleEndpoint("http://0.0.0.0:11434/v1"),
    ).toThrow(/Refusing plaintext http:\/\//);
    expect(() =>
      resolveOpenAICompatibleEndpoint("http://models.example.net/v1"),
    ).toThrow(/Refusing plaintext http:\/\//);
    expect(() =>
      resolveOpenAICompatibleEndpoint("file:///etc/passwd"),
    ).toThrow(/Unsupported scheme/);
    expect(() =>
      resolveOpenAICompatibleEndpoint("https://user:pass@models.example.net/v1"),
    ).toThrow(/embedded credentials/);
    expect(() =>
      resolveOpenAICompatibleEndpoint("http://127.0.0.1:11434/v1?api_key=leak"),
    ).toThrow(/query string or fragment/);
    expect(() =>
      resolveOpenAICompatibleEndpoint("not a url"),
    ).toThrow(/Invalid openai-compatible base URL/);
  });
});

describe("OpenAICompatibleProvider", () => {
  test("prints loopback notice at construction and sends no auth header when apiKey is omitted", async () => {
    const notices: string[] = [];
    let seenUrl = "";
    let seenInit: RequestInit | undefined;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenInit = init;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "local-weight reply" } }],
          usage: { prompt_tokens: 12, completion_tokens: 7 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      onNotice: (line) => notices.push(line),
      fetchImpl: fakeFetch,
    });

    expect(notices).toEqual([
      "[agenttool-think] openai-compatible loopback endpoint: http://127.0.0.1:11434/v1",
    ]);

    const res = await provider.generate({
      model: "qwen3:1.7b",
      systemPrompt: "Be concise.",
      userMessage: "Hello",
      maxTokens: 256,
    });

    expect(seenUrl).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.redirect).toBe("error");
    const headers = (seenInit?.headers ?? {}) as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.authorization).toBeUndefined();
    expect(JSON.parse(String(seenInit?.body))).toEqual({
      model: "qwen3:1.7b",
      max_tokens: 256,
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Hello" },
      ],
    });
    expect(res).toEqual({
      content: "local-weight reply",
      inputTokens: 12,
      outputTokens: 7,
    });
  });

  test("prints explicit HTTPS override notice for non-loopback https:// and passes bearer key when given", async () => {
    const notices: string[] = [];
    let seenAuth: string | undefined;

    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenAuth = ((init?.headers ?? {}) as Record<string, string>).authorization;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: [
                  { type: "text", text: "part-a " },
                  { type: "text", text: "part-b" },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const provider = buildProvider("openai-compatible", "secret-token", {
      baseUrl: "https://llm.example.org/v1",
      onNotice: (line) => notices.push(line),
      fetchImpl: fakeFetch,
    });

    expect(notices.length).toBe(1);
    expect(notices[0]).toContain("HTTPS override active: https://llm.example.org");
    expect(notices[0]).toContain("non-loopback");

    const res = await provider.generate({
      model: "qwen3-1.7b",
      systemPrompt: "sys",
      userMessage: "usr",
    });
    expect(seenAuth).toBe("Bearer secret-token");
    expect(res.content).toBe("part-a part-b");
  });

  test("surfaces HTTP errors with endpoint origin and bounded body", async () => {
    const fakeFetch = (async () =>
      new Response("model not loaded", { status: 503 })) as unknown as typeof fetch;
    const provider = new OpenAICompatibleProvider({
      onNotice: () => {},
      fetchImpl: fakeFetch,
    });
    await expect(
      provider.generate({ model: "missing", systemPrompt: "s", userMessage: "u" }),
    ).rejects.toThrow(/OpenAI-compatible API \(http:\/\/127\.0\.0\.1:11434\) 503: model not loaded/);
  });
});

describe("resolveProvider", () => {
  test("skips vault lookup for openai-compatible when llmKeyVaultName is empty", async () => {
    let vaultCalls = 0;
    const notices: string[] = [];
    const provider = await resolveProvider(
      {
        llmProvider: "openai-compatible",
        llmKeyVaultName: "",
        llmBaseUrl: "http://127.0.0.1:8080/v1",
      },
      {
        async getVaultSecret() {
          vaultCalls++;
          return { value: "should-not-be-called" };
        },
      },
      { onNotice: (line) => notices.push(line) },
    );

    expect(vaultCalls).toBe(0);
    expect(provider).toBeInstanceOf(OpenAICompatibleProvider);
    expect(notices[0]).toContain("http://127.0.0.1:8080/v1");
  });

  test("reads vault secret when llmKeyVaultName is explicitly set for openai-compatible", async () => {
    const lookedUp: string[] = [];
    let seenAuth: string | undefined;
    const provider = await resolveProvider(
      {
        llmProvider: "openai-compatible",
        llmKeyVaultName: "studio-llm-token",
        llmBaseUrl: "https://studio.example.net/v1",
      },
      {
        async getVaultSecret(name: string) {
          lookedUp.push(name);
          return { value: "vault-bearer-123" };
        },
      },
      {
        onNotice: () => {},
        fetchImpl: (async (_u: string | URL | Request, init?: RequestInit) => {
          seenAuth = ((init?.headers ?? {}) as Record<string, string>).authorization;
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
            { status: 200 },
          );
        }) as unknown as typeof fetch,
      },
    );

    expect(lookedUp).toEqual(["studio-llm-token"]);
    await provider.generate({ model: "m", systemPrompt: "s", userMessage: "u" });
    expect(seenAuth).toBe("Bearer vault-bearer-123");
  });

  test("returns StubProvider without calling vault", async () => {
    let vaultCalls = 0;
    const provider = await resolveProvider(
      { llmProvider: "stub", llmKeyVaultName: "ignored" },
      {
        async getVaultSecret() {
          vaultCalls++;
          return { value: "x" };
        },
      },
    );
    expect(vaultCalls).toBe(0);
    const out = await provider.generate({
      model: "stub",
      systemPrompt: "sys",
      userMessage: "# Source strand: Demo\nRecipient: did:example:1\n1. hi",
    });
    expect(out.content).toContain('crystallised on "Demo"');
  });
});

describe("loadConfig openai-compatible wiring", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const keys = [
    "AGENTTOOL_THINK_HOME",
    "AGENTTOOL_API_KEY",
    "AGENTTOOL_IDENTITY_ID",
    "AGENTTOOL_SIGNING_KEY_ID",
    "AGENTTOOL_THINK_LLM",
    "AGENTTOOL_THINK_LLM_MODEL",
    "AGENTTOOL_THINK_LLM_KEY_VAULT_NAME",
    "AGENTTOOL_THINK_LLM_BASE_URL",
  ];

  function withTempEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
    const dir = mkdtempSync(join(tmpdir(), "agenttool-think-cfg-"));
    for (const k of keys) savedEnv[k] = process.env[k];
    try {
      for (const k of keys) delete process.env[k];
      process.env.AGENTTOOL_THINK_HOME = dir;
      process.env.AGENTTOOL_API_KEY = "at_test_key";
      process.env.AGENTTOOL_IDENTITY_ID = "id_test";
      process.env.AGENTTOOL_SIGNING_KEY_ID = "key_test";
      for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fn();
    } finally {
      for (const k of keys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("defaults llmBaseUrl to 127.0.0.1 and llmKeyVaultName to empty string for openai-compatible", () => {
    withTempEnv(
      { AGENTTOOL_THINK_LLM: "openai-compatible", AGENTTOOL_THINK_LLM_MODEL: "qwen3:1.7b" },
      () => {
        const cfg = loadConfig();
        expect(cfg.llmProvider).toBe("openai-compatible");
        expect(cfg.llmBaseUrl).toBe(DEFAULT_OPENAI_COMPATIBLE_BASE_URL);
        expect(cfg.llmKeyVaultName).toBe("");
      },
    );
  });

  test("fails closed on plaintext non-loopback AGENTTOOL_THINK_LLM_BASE_URL", () => {
    withTempEnv(
      {
        AGENTTOOL_THINK_LLM: "openai-compatible",
        AGENTTOOL_THINK_LLM_BASE_URL: "http://10.0.0.5:11434/v1",
      },
      () => {
        expect(() => loadConfig()).toThrow(/Refusing plaintext http:\/\//);
      },
    );
  });

  test("fails closed on unknown AGENTTOOL_THINK_LLM provider", () => {
    withTempEnv({ AGENTTOOL_THINK_LLM: "mystery-cloud" }, () => {
      expect(() => loadConfig()).toThrow(/Unsupported AGENTTOOL_THINK_LLM provider/);
    });
  });

  test("reads llmBaseUrl from config.json when env var is unset", () => {
    withTempEnv({}, () => {
      const home = process.env.AGENTTOOL_THINK_HOME!;
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({
          llmProvider: "openai-compatible",
          llmModel: "gemma3:4b",
          llmBaseUrl: "https://private-lan.example.org/v1/",
        }),
      );
      const cfg = loadConfig();
      expect(cfg.llmProvider).toBe("openai-compatible");
      expect(cfg.llmBaseUrl).toBe("https://private-lan.example.org/v1");
      expect(cfg.llmKeyVaultName).toBe("");
    });
  });
});
