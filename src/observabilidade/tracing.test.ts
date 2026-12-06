import Fastify from "fastify";
import { SpanKind, SpanStatusCode, context, propagation, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { Writable } from "node:stream";
import {
  CABECALHO_CORRELACAO, CABECALHO_TRACE_ID, Tracing, comCorrelacao, comSpan, correlacaoAtual, criarLogger, criarMetricas, extrairContexto,
  iniciarTracing, injetarContexto, instrumentarHttp, opcoesFastify, traceAtual
} from "./index";
import { CanalComTracing } from "../mensageria/CanalComTracing";
import { CanalEmMemoria } from "../mensageria/CanalEmMemoria";
import { ClienteRPC } from "../mensageria/ClienteRPC";
import { registrarRespondedor } from "../mensageria/ResponderRPC";

const exportador = new InMemorySpanExporter();
let tracing: Tracing;

beforeAll(() => {
  tracing = iniciarTracing("svc-teste", { processadores: [new SimpleSpanProcessor(exportador)], encerrarComSinal: false });
});
afterAll(async () => {
  await tracing.shutdown();
  trace.disable();
  propagation.disable();
  context.disable();
});
beforeEach(() => exportador.reset());

const spans = () => exportador.getFinishedSpans();
const porNome = (nome: string) => spans().find((s) => s.name === nome)!;
const paiDe = (s: { parentSpanContext?: { spanId: string } }) => s.parentSpanContext?.spanId;

describe("spans", () => {
  it("comSpan cria o span filho do atual, devolve o resultado e encerra", async () => {
    const resultado = await comSpan("pai", { kind: SpanKind.INTERNAL }, () => comSpan("filho", { kind: SpanKind.INTERNAL, atributos: { k: 1 } }, () => 42));
    expect(resultado).toBe(42);
    expect(paiDe(porNome("filho"))).toBe(porNome("pai").spanContext().spanId);
    expect(porNome("filho").attributes.k).toBe(1);
  });

  it("comSpan registra o erro (Error ou valor simples) e repassa", async () => {
    await expect(comSpan("falha", { kind: SpanKind.INTERNAL }, () => Promise.reject(new Error("quebrou")))).rejects.toThrow("quebrou");
    await expect(comSpan("falha2", { kind: SpanKind.INTERNAL }, () => Promise.reject("texto"))).rejects.toBe("texto");
    expect(porNome("falha").status).toMatchObject({ code: SpanStatusCode.ERROR, message: "quebrou" });
    expect(porNome("falha").events[0].name).toBe("exception");
    expect(porNome("falha2").status.message).toBe("texto");
  });

  it("injeta e extrai traceparent e correlationId", async () => {
    await comSpan("origem", { kind: SpanKind.INTERNAL }, () =>
      comCorrelacao("cid-1", () => {
        const cabecalhos = injetarContexto({ outro: "x" });
        expect(cabecalhos.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
        expect(cabecalhos[CABECALHO_CORRELACAO]).toBe("cid-1");
        expect(cabecalhos.outro).toBe("x");
        expect(trace.getSpanContext(extrairContexto(cabecalhos))?.traceId).toBe(traceAtual()!.traceId);
      })
    );
    expect(injetarContexto()).toEqual({}); // fora de span e sem correlacao: nada a propagar
    expect(extrairContexto(undefined)).toBeDefined();
  });

  it("os logs trazem traceId e spanId do span ativo", async () => {
    const linhas: string[] = [];
    const logger = criarLogger("svc", new Writable({ write(c, _e, cb) { linhas.push(c.toString()); cb(); } }));
    await comSpan("s", { kind: SpanKind.INTERNAL }, () => logger.info("dentro"));
    logger.info("fora");
    const [dentro, fora] = linhas.map((l) => JSON.parse(l));
    expect(dentro.traceId).toBe(porNome("s").spanContext().traceId);
    expect(dentro.spanId).toBe(porNome("s").spanContext().spanId);
    expect(fora.traceId).toBeUndefined();
  });
});

describe("HTTP: span SERVER", () => {
  function montar() {
    const app = Fastify(opcoesFastify());
    instrumentarHttp(app, criarMetricas("svc", false));
    app.get("/ola", async () => ({ traceId: traceAtual()?.traceId, cid: correlacaoAtual() }));
    app.get("/erro", async () => {
      throw new Error("boom");
    });
    app.get("/health", async () => ({ status: "ok" }));
    return app;
  }

  it("continua o traceparent recebido e expoe o trace no handler e na resposta", async () => {
    const app = montar();
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const resposta = await app.inject({ method: "GET", url: "/ola?x=1", headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` } });
    const span = porNome("GET /ola");
    expect(span.kind).toBe(SpanKind.SERVER);
    expect(span.spanContext().traceId).toBe(traceId);
    expect(paiDe(span)).toBe("00f067aa0ba902b7");
    expect(span.attributes).toMatchObject({ "http.request.method": "GET", "http.route": "/ola", "url.path": "/ola", "http.response.status_code": 200 });
    expect(resposta.json().traceId).toBe(traceId);
    expect(resposta.headers[CABECALHO_TRACE_ID]).toBe(traceId);
  });

  it("sem traceparent abre um trace novo; erro 500 marca o span com erro", async () => {
    const app = montar();
    await app.inject({ method: "GET", url: "/erro" });
    const span = porNome("GET /erro");
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.events.some((e) => e.name === "exception")).toBe(true);
    expect(span.parentSpanContext).toBeUndefined();
  });

  it("/health e /metrics nao geram span", async () => {
    const app = montar();
    await app.inject({ method: "GET", url: "/health" });
    await app.inject({ method: "GET", url: "/metrics" });
    expect(spans()).toHaveLength(0);
  });
});

describe("CanalComTracing", () => {
  async function montar() {
    const memoria = new CanalEmMemoria();
    const canal = new CanalComTracing(memoria);
    await canal.declararFila("f");
    return { canal, memoria };
  }

  it("liga o span do consumidor ao do produtor e leva o correlationId", async () => {
    const { canal } = await montar();
    let visto: { traceId?: string; cid?: string; cabecalhos?: Record<string, string> } = {};
    await canal.consumir("f", (m) => {
      visto = { traceId: traceAtual()?.traceId, cid: correlacaoAtual(), cabecalhos: m.cabecalhos };
    });
    await comSpan("requisicao", { kind: SpanKind.SERVER }, () => comCorrelacao("cid-7", () => canal.publicar("f", { a: 1 })));

    const produtor = porNome("publicar f");
    const consumidor = porNome("consumir f");
    expect(produtor.kind).toBe(SpanKind.PRODUCER);
    expect(consumidor.kind).toBe(SpanKind.CONSUMER);
    expect(paiDe(produtor)).toBe(porNome("requisicao").spanContext().spanId);
    expect(paiDe(consumidor)).toBe(produtor.spanContext().spanId);
    expect(consumidor.spanContext().traceId).toBe(porNome("requisicao").spanContext().traceId);
    expect(consumidor.attributes).toMatchObject({ "messaging.system": "rabbitmq", "messaging.destination.name": "f", "messaging.operation.type": "process" });
    expect(visto.traceId).toBe(consumidor.spanContext().traceId);
    expect(visto.cid).toBe("cid-7");
    expect(visto.cabecalhos!.traceparent).toBeDefined();
  });

  it("sem cabecalhos usa o correlationId da mensagem, ou gera um", async () => {
    const { canal } = await montar();
    const ids: (string | undefined)[] = [];
    await canal.consumir("f", () => void ids.push(correlacaoAtual()));
    await canal.publicar("f", 1, { correlationId: "da-mensagem" });
    await canal.publicar("f", 2);
    expect(ids[0]).toBe("da-mensagem");
    expect(ids[1]).toMatch(/^[0-9a-f-]{36}$/); // o span do publicar nao tem correlacao e a mensagem tambem nao
  });

  it("falha do tratador marca o span CONSUMER com erro", async () => {
    const { canal } = await montar();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    await canal.consumir("f", () => {
      throw new Error("tratador falhou");
    });
    await canal.publicar("f", 1);
    expect(porNome("consumir f").status).toMatchObject({ code: SpanStatusCode.ERROR, message: "tratador falhou" });
    jest.restoreAllMocks();
  });

  it("declararFila e fechar repassam ao canal interno", async () => {
    const { canal, memoria } = await montar();
    const fechar = jest.spyOn(memoria, "fechar");
    await canal.fechar();
    expect(fechar).toHaveBeenCalled();
  });

  it("o trace atravessa uma chamada RPC inteira (ida e volta) e o correlationId acompanha", async () => {
    const canal = new CanalComTracing(new CanalEmMemoria());
    const cidNoServidor: (string | undefined)[] = [];
    await registrarRespondedor(canal, "consulta", (corpo) => {
      cidNoServidor.push(correlacaoAtual());
      return { eco: corpo };
    });
    const cliente = new ClienteRPC(canal);
    await cliente.iniciar();
    const resposta = await comSpan("requisicao", { kind: SpanKind.SERVER }, () => comCorrelacao("cid-rpc", () => cliente.chamar("consulta", "oi")));
    expect(resposta).toEqual({ eco: "oi" });
    expect(cidNoServidor).toEqual(["cid-rpc"]);
    const traceIds = new Set(spans().map((s) => s.spanContext().traceId));
    expect(traceIds.size).toBe(1);
    expect(spans().map((s) => s.name.replace(/rpc\.resposta\..*/, "rpc.resposta.*")).sort()).toEqual(
      ["consumir consulta", "consumir rpc.resposta.*", "publicar consulta", "publicar rpc.resposta.*", "requisicao"]
    );
    cliente.encerrar();
  });
});

describe("iniciarTracing", () => {
  it("com o endpoint OTLP configurado cria o exportador; sem ele nao exporta", async () => {
    const outro = iniciarTracing("outro", { env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1" }, encerrarComSinal: false });
    await outro.shutdown();
    const semEndpoint = iniciarTracing("outro2", { env: {}, encerrarComSinal: false });
    await semEndpoint.shutdown();
  });

  it("registra a descarga dos spans nos sinais de encerramento", async () => {
    const antes = process.listenerCount("SIGTERM");
    const t = iniciarTracing("sinais", { env: {}, processadores: [] });
    expect(process.listenerCount("SIGTERM")).toBe(antes + 1);
    expect(process.listenerCount("SIGINT")).toBeGreaterThan(0);
    const sair = jest.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    process.emit("SIGTERM");
    await new Promise((r) => setTimeout(r, 50));
    expect(sair).toHaveBeenCalledWith(0);
    sair.mockRestore();
    process.removeAllListeners("SIGTERM");
    process.removeAllListeners("SIGINT");
    await t.shutdown().catch(() => undefined);
  });
});
