import Fastify from "fastify";
import { Writable } from "node:stream";
import {
  CABECALHO_CORRELACAO, comCorrelacao, correlacaoAtual, criarLogger, criarMetricas, criarObservabilidade,
  instrumentarHttp, novoCorrelationId, opcoesFastify, redirecionarConsole
} from "./index";

function capturar() {
  const linhas: string[] = [];
  const destino = new Writable({ write(chunk, _enc, cb) { linhas.push(chunk.toString()); cb(); } });
  return { destino, json: () => linhas.map((l) => JSON.parse(l)) };
}

describe("correlacao", () => {
  it("expoe o id apenas dentro de comCorrelacao", () => {
    expect(correlacaoAtual()).toBeUndefined();
    expect(comCorrelacao("abc", () => correlacaoAtual())).toBe("abc");
    expect(novoCorrelationId()).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("criarLogger", () => {
  it("gera JSON com timestamp, nivel, servico e mensagem", () => {
    const { destino, json } = capturar();
    criarLogger("svc", destino).info("ola");
    const [linha] = json();
    expect(linha).toMatchObject({ nivel: "info", servico: "svc", mensagem: "ola" });
    expect(new Date(linha.timestamp).toISOString()).toBe(linha.timestamp);
    expect(linha.correlationId).toBeUndefined();
  });

  it("inclui o correlationId do contexto atual", () => {
    const { destino, json } = capturar();
    const logger = criarLogger("svc", destino);
    comCorrelacao("c-1", () => logger.warn("x"));
    expect(json()[0]).toMatchObject({ nivel: "warn", correlationId: "c-1" });
  });

  it("sem destino escreve na saida padrao", () => {
    expect(criarLogger("svc").level).toBe("info");
  });
});

describe("criarMetricas", () => {
  it("rotula todas as series com o servico e inclui metricas do processo", async () => {
    const m = criarMetricas("svc");
    m.requisicoes.inc({ metodo: "GET", rota: "/x", status: "200" });
    const texto = await m.registro.metrics();
    expect(texto).toContain('http_requests_total{metodo="GET",rota="/x",status="200",servico="svc"} 1');
    expect(texto).toContain("nodejs_heap_size_used_bytes");
  });

  it("pode omitir as metricas padrao", async () => {
    expect(await criarMetricas("svc", false).registro.metrics()).not.toContain("nodejs_heap_size_used_bytes");
  });
});

describe("instrumentarHttp", () => {
  function montar() {
    const { destino, json } = capturar();
    const obs = { servico: "svc", logger: criarLogger("svc", destino), metricas: criarMetricas("svc", false) };
    const app = Fastify(opcoesFastify(obs));
    instrumentarHttp(app, obs.metricas);
    app.get("/ola", async () => ({ ola: "mundo", cid: correlacaoAtual() }));
    app.get("/health", async () => ({ status: "ok" }));
    return { app, obs, json };
  }

  it("conta, mede e loga por rota; devolve e propaga o correlationId", async () => {
    const { app, obs, json } = montar();
    const r = await app.inject({ method: "GET", url: "/ola", headers: { [CABECALHO_CORRELACAO]: "cid-9" } });
    expect(r.headers[CABECALHO_CORRELACAO]).toBe("cid-9");
    expect(r.json().cid).toBe("cid-9");
    const texto = (await app.inject({ method: "GET", url: "/metrics" })).body;
    expect(texto).toContain('http_requests_total{metodo="GET",rota="/ola",status="200",servico="svc"} 1');
    expect(texto).toContain('http_request_duration_seconds_count{servico="svc",metodo="GET",rota="/ola",status="200"} 1');
    expect(texto).toContain('http_response_size_bytes_count{servico="svc",metodo="GET",rota="/ola"} 1');
    expect(json().filter((l) => l.mensagem === "requisicao concluida")).toEqual([
      expect.objectContaining({ metodo: "GET", rota: "/ola", status: 200, correlationId: "cid-9", servico: "svc" })
    ]);
    expect(obs.metricas.registro.contentType).toContain("text/plain");
  });

  it("gera correlationId quando o cliente nao envia", async () => {
    const r = await montar().app.inject({ method: "GET", url: "/ola" });
    expect(r.headers[CABECALHO_CORRELACAO]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("rota inexistente usa o label nao_encontrada", async () => {
    const { app } = montar();
    await app.inject({ method: "GET", url: "/nada" });
    expect((await app.inject({ method: "GET", url: "/metrics" })).body).toContain('rota="nao_encontrada",status="404"');
  });

  it("/health e /metrics ficam fora das metricas e dos logs", async () => {
    const { app, json } = montar();
    await app.inject({ method: "GET", url: "/health" });
    const texto = (await app.inject({ method: "GET", url: "/metrics" })).body;
    expect(texto).not.toContain('rota="/health"');
    expect(texto).not.toContain('rota="/metrics"');
    expect(json().filter((l) => l.mensagem === "requisicao concluida")).toHaveLength(0);
  });
});

describe("opcoesFastify / criarObservabilidade / redirecionarConsole", () => {
  it("sem observabilidade o logger fica desligado", () => {
    expect(opcoesFastify()).toMatchObject({ logger: false, disableRequestLogging: false });
  });

  it("criarObservabilidade monta logger e metricas do servico", () => {
    const obs = criarObservabilidade("svc");
    expect(obs.servico).toBe("svc");
    expect(opcoesFastify(obs)).toMatchObject({ disableRequestLogging: true });
    expect(opcoesFastify(obs).genReqId).toBeDefined();
  });

  it("console.* vira log JSON e pode ser restaurado", () => {
    const { destino, json } = capturar();
    const logger = criarLogger("svc", destino);
    const antes = console.log;
    const restaurar = redirecionarConsole(logger);
    console.log("a %s", "b");
    console.info("i");
    console.warn("w");
    console.error("e", { k: 1 });
    restaurar();
    expect(console.log).toBe(antes);
    expect(json().map((l) => [l.nivel, l.mensagem])).toEqual([
      ["info", "a b"], ["info", "i"], ["warn", "w"], ["error", "e { k: 1 }"]
    ]);
  });
});
