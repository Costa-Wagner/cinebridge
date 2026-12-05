import { FastifyInstance } from "fastify";
import { CABECALHO_CORRELACAO, comCorrelacao } from "./correlacao";
import { MetricasServico } from "./metricas";

export const ROTA_METRICAS = "/metrics";
const IGNORADAS = new Set([ROTA_METRICAS, "/health"]); // scrape e healthcheck nao entram em metricas nem logs

/** Correlacao (request.id), metricas por rota, um log por requisicao e GET /metrics. Chamar antes de registrar as rotas. */
export function instrumentarHttp(app: FastifyInstance, metricas: MetricasServico): void {
  app.addHook("onRequest", (request, reply, done) => {
    reply.header(CABECALHO_CORRELACAO, request.id);
    comCorrelacao(request.id, done);
  });

  app.addHook("onResponse", (request, reply, done) => {
    const rota = request.routeOptions?.url ?? "nao_encontrada";
    if (!IGNORADAS.has(rota)) {
      const metodo = request.method;
      const status = String(reply.statusCode);
      const segundos = reply.elapsedTime / 1000;
      metricas.requisicoes.inc({ metodo, rota, status });
      metricas.duracao.observe({ metodo, rota, status }, segundos);
      const tamanho = Number(reply.getHeader("content-length"));
      if (Number.isFinite(tamanho)) metricas.tamanhoResposta.observe({ metodo, rota }, tamanho);
      request.log.info({ metodo, rota, status: reply.statusCode, duracaoMs: Math.round(segundos * 1000) }, "requisicao concluida");
    }
    done();
  });

  app.get(ROTA_METRICAS, async (_request, reply) =>
    reply.header("content-type", metricas.registro.contentType).send(await metricas.registro.metrics())
  );
}
