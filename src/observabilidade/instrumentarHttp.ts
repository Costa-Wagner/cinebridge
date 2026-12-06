import { FastifyInstance, FastifyRequest } from "fastify";
import { Span, SpanKind, SpanStatusCode, context, isSpanContextValid, trace } from "@opentelemetry/api";
import { CABECALHO_CORRELACAO, comCorrelacao } from "./correlacao";
import { MetricasServico } from "./metricas";
import { extrairContexto, registrarErro, tracer } from "./spans";

export const ROTA_METRICAS = "/metrics";
export const CABECALHO_TRACE_ID = "x-trace-id";
const IGNORADAS = new Set([ROTA_METRICAS, "/health"]); // scrape e healthcheck nao entram em metricas, logs nem traces

/** Correlacao, trace (span SERVER, continuando o traceparent recebido), metricas por rota, um log por requisicao e GET /metrics. Chamar antes de registrar as rotas. */
export function instrumentarHttp(app: FastifyInstance, metricas: MetricasServico): void {
  const spans = new WeakMap<FastifyRequest, Span>();

  app.addHook("onRequest", (request, reply, done) => {
    reply.header(CABECALHO_CORRELACAO, request.id);
    const rota = request.routeOptions?.url ?? "nao_encontrada";
    let contexto = extrairContexto(request.headers);
    if (!IGNORADAS.has(rota)) {
      const span = tracer().startSpan(
        `${request.method} ${rota}`,
        { kind: SpanKind.SERVER, attributes: { "http.request.method": request.method, "http.route": rota, "url.path": request.url.split("?")[0] } },
        contexto
      );
      spans.set(request, span);
      contexto = trace.setSpan(contexto, span);
      if (isSpanContextValid(span.spanContext())) reply.header(CABECALHO_TRACE_ID, span.spanContext().traceId);
    }
    comCorrelacao(request.id, () => context.with(contexto, done));
  });

  app.addHook("onError", (request, _reply, erro, done) => {
    const span = spans.get(request);
    if (span) registrarErro(span, erro);
    done();
  });

  app.addHook("onResponse", (request, reply, done) => {
    const rota = request.routeOptions?.url ?? "nao_encontrada";
    const span = spans.get(request);
    if (span) {
      span.setAttribute("http.response.status_code", reply.statusCode);
      if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    }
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
