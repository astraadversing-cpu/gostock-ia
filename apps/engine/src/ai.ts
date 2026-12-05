// OpenAI as an advisor. It can only argue against an entry or explain a decision;
// it never sees keys or funds and never forces a trade. If it is down, the engine keeps working.

import { Source } from "./http.ts";

const API = "https://api.openai.com/v1";
const PREFERRED_MODELS = ["gpt-5-mini", "gpt-4.1-mini", "gpt-4o-mini", "gpt-5", "gpt-4.1", "gpt-4o"];
const MAX_CALLS_PER_HOUR = 20;

export interface Assessment {
  verdict: "favor" | "contra";
  confidence: number;
  thesis: string;
  risks: string[];
}

export class Analyst {
  readonly source: Source;
  model: string | null = null;
  disabledReason: string | null = null;
  private calls: number[] = [];
  /** Visible in the heartbeat: answers that came back usable, and the last failure reason. */
  stats = { answered: 0, failed: 0, lastError: null as string | null, lastAnswerAt: null as string | null };

  constructor(private readonly apiKey: string | undefined) {
    this.source = new Source("openai", 500, 12_000, apiKey ? { authorization: `Bearer ${apiKey}` } : {});
    if (!apiKey) this.disabledReason = "OPENAI_API_KEY ausente";
  }

  get enabled() {
    return Boolean(this.model) && !this.disabledReason;
  }

  async init() {
    if (!this.apiKey) return;
    try {
      const body = (await this.source.getJson(`${API}/models`, 1)) as { data?: { id: string }[] };
      const ids = new Set((body.data ?? []).map((m) => m.id));
      this.model = PREFERRED_MODELS.find((m) => ids.has(m)) ?? null;
      this.disabledReason = this.model ? null : "nenhum modelo compatível disponível na conta";
    } catch (e) {
      this.disabledReason = `falha ao listar modelos: ${(e as Error).message}`;
    }
    // One tiny call at start-up so the heartbeat shows at once whether answers really come back
    // (listing models works even without credits; chat completions do not).
    await this.selfTest();
  }

  async selfTest() {
    if (this.enabled) await this.chat("Responda apenas com a palavra ok.", "teste de conexão", null, 25_000).catch(() => null);
  }

  /** True while every call since start failed (e.g. no credits): worth re-testing so recovery shows up on its own. */
  get failing() {
    return this.stats.answered === 0 && this.stats.failed > 0;
  }

  private budgetOk() {
    const hourAgo = Date.now() - 3_600_000;
    this.calls = this.calls.filter((t) => t > hourAgo);
    return this.calls.length < MAX_CALLS_PER_HOUR;
  }

  private async chat(system: string, user: string, schema: Record<string, unknown> | null, timeoutMs: number): Promise<string | null> {
    if (!this.enabled || !this.budgetOk()) return null;
    this.calls.push(Date.now());
    const body: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_completion_tokens: 4_000,
    };
    // GPT-5 models reason before answering: with the default effort the reasoning could use the whole token
    // budget and time limit, leaving an empty answer. Short structured verdicts need little reasoning.
    if (this.model?.startsWith("gpt-5")) body.reasoning_effort = "low";
    if (schema) body.response_format = { type: "json_schema", json_schema: { name: "result", strict: true, schema } };
    try {
      const res = (await this.source.postJson(`${API}/chat/completions`, body, 1, timeoutMs)) as {
        choices?: { message?: { content?: string; refusal?: string }; finish_reason?: string }[];
      };
      const choice = res.choices?.[0];
      const content = choice?.message?.content?.trim();
      if (!content) {
        this.stats.failed++;
        this.stats.lastError = `resposta vazia (${choice?.message?.refusal ? "recusa" : choice?.finish_reason ?? "sem motivo"})`;
        return null;
      }
      this.stats.answered++;
      this.stats.lastAnswerAt = new Date().toISOString();
      return content;
    } catch (e) {
      this.stats.failed++;
      const err = e as Error;
      this.stats.lastError = (err.name === "TimeoutError" ? `sem resposta em ${Math.round(timeoutMs / 1000)} s` : err.message).slice(0, 200);
      throw e;
    }
  }

  /** Second opinion on a candidate. Returns null when unavailable, over budget or late. */
  async assess(input: Record<string, unknown>): Promise<Assessment | null> {
    try {
      const text = await this.chat(
        "Você é o analista de mercado da GoStock.IA, um terminal de momentum em memecoins da Solana. " +
          "Avalie com ceticismo se o movimento descrito tem continuidade provável no curto prazo ou se parece pump artificial, distribuição ou exaustão. " +
          "Use apenas os números fornecidos; não invente dados. Responda em português.",
        JSON.stringify(input),
        {
          type: "object",
          additionalProperties: false,
          required: ["verdict", "confidence", "thesis", "risks"],
          properties: {
            verdict: { type: "string", enum: ["favor", "contra"] },
            confidence: { type: "number" },
            thesis: { type: "string" },
            risks: { type: "array", items: { type: "string" } },
          },
        },
        20_000,
      );
      if (!text) return null;
      const a = JSON.parse(text) as Assessment;
      if (a.verdict !== "favor" && a.verdict !== "contra") return null;
      return { ...a, confidence: Math.max(0, Math.min(1, Number(a.confidence) || 0)), risks: (a.risks ?? []).slice(0, 5) };
    } catch {
      return null;
    }
  }

  /** Smart-money analyst: reads a wallet's recent numbers and flags traps (bots, insiders, bait). Advisory only. */
  async profileWallet(input: Record<string, unknown>): Promise<{ verdict: "copiar" | "observar" | "evitar"; note: string } | null> {
    try {
      const text = await this.chat(
        "Você é o analista de carteiras da GoStock.IA. Com base só nos números fornecidos de uma carteira de memecoins da Solana, " +
          "diga se ela parece um trader consistente que vale acompanhar, se é cedo para concluir, ou se parece armadilha " +
          "(robô de alta frequência, sniper, insider que lucra só nos próprios lançamentos, carteira-isca). Seja cético e breve, em português.",
        JSON.stringify(input),
        {
          type: "object",
          additionalProperties: false,
          required: ["verdict", "note"],
          properties: { verdict: { type: "string", enum: ["copiar", "observar", "evitar"] }, note: { type: "string" } },
        },
        25_000,
      );
      if (!text) return null;
      const r = JSON.parse(text) as { verdict: "copiar" | "observar" | "evitar"; note: string };
      return ["copiar", "observar", "evitar"].includes(r.verdict) ? { verdict: r.verdict, note: String(r.note).slice(0, 300) } : null;
    } catch {
      return null;
    }
  }

  /** Opções binárias: direction for a short Rise/Fall contract from candle numbers. NONE when there is no clear edge. */
  async binaryCall(input: Record<string, unknown>): Promise<{ direction: "CALL" | "PUT" | "NONE"; confidence: number; reason: string } | null> {
    try {
      const text = await this.chat(
        "Você é o analista de opções binárias da GoStock.IA. Recebe indicadores de velas de 1 minuto de um índice sintético da Deriv " +
          "e decide se um contrato Sobe/Desce (CALL = preço termina acima da entrada, PUT = termina abaixo) com a duração informada tem vantagem real. " +
          "O pagamento é menor que a aposta perdida, então só indique entrada quando houver sinal claro; na dúvida responda NONE. " +
          "confidence é de 0 a 100. Use apenas os números fornecidos, não invente dados. reason em português, até 2 frases.",
        JSON.stringify(input),
        {
          type: "object",
          additionalProperties: false,
          required: ["direction", "confidence", "reason"],
          properties: {
            direction: { type: "string", enum: ["CALL", "PUT", "NONE"] },
            confidence: { type: "number" },
            reason: { type: "string" },
          },
        },
        25_000,
      );
      if (!text) return null;
      const r = JSON.parse(text) as { direction: string; confidence: number; reason: string };
      if (!["CALL", "PUT", "NONE"].includes(r.direction)) return null;
      return {
        direction: r.direction as "CALL" | "PUT" | "NONE",
        confidence: Math.max(0, Math.min(100, Math.round(Number(r.confidence) || 0))),
        reason: String(r.reason ?? "").slice(0, 300),
      };
    } catch {
      return null;
    }
  }

  /**
   * Opções binárias, head-trader mode: picks one of the strategy setups firing now (or none), like a professional
   * trader who knows the market is a random algorithm and plays probabilities, results and discipline.
   */
  async binaryPick(input: Record<string, unknown>): Promise<{ pick: number; confidence: number; comment: string } | null> {
    try {
      const text = await this.chat(
        "Você é o trader-chefe de opções binárias da GoStock.IA, operando contratos Sobe/Desce em índices sintéticos da Deriv. " +
          "Você sabe que o índice é gerado por algoritmo; joga com probabilidade, disciplina e resultado, como um trader profissional. " +
          "Recebe as estratégias que deram sinal agora, cada uma em modo 'favor' (segue o padrão) ou 'contra' (aposta contra o padrão, contra o algoritmo), " +
          "com o placar recente de cada uma (acertos/operações, lucro, status testando/mantida/observando) e o ponto de equilíbrio de acerto. " +
          "Escolha a melhor (índice da lista) ou -1 para não entrar. Prefira estratégias mantidas; dê chance às em teste quando o sinal for limpo; " +
          "não entre só por entrar. confidence de 0 a 100. comment: 1 a 2 frases em português, falando como trader na mesa (o que viu, por que entra ou fica de fora).",
        JSON.stringify(input),
        {
          type: "object",
          additionalProperties: false,
          required: ["pick", "confidence", "comment"],
          properties: { pick: { type: "integer" }, confidence: { type: "number" }, comment: { type: "string" } },
        },
        25_000,
      );
      if (!text) return null;
      const r = JSON.parse(text) as { pick: number; confidence: number; comment: string };
      return { pick: Math.trunc(Number(r.pick)), confidence: Math.max(0, Math.min(100, Math.round(Number(r.confidence) || 0))), comment: String(r.comment ?? "").slice(0, 300) };
    } catch {
      return null;
    }
  }

  /** Short plain-language explanation of a closed trade, losses included. */
  async explainExit(input: Record<string, unknown>): Promise<string | null> {
    try {
      return await this.chat(
        "Você é o Reporter da GoStock.IA. Explique em até 3 frases, em português, por que a posição simulada foi aberta e encerrada, " +
          "e o resultado líquido. Não esconda perdas, não prometa resultados e use só os dados fornecidos.",
        JSON.stringify(input),
        null,
        25_000,
      );
    } catch {
      return null;
    }
  }
}
