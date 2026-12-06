import { Context, SpanKind, SpanStatusCode, Span, context, isSpanContextValid, propagation, trace } from "@opentelemetry/api";
import { CABECALHO_CORRELACAO, correlacaoAtual } from "./correlacao";

export const NOME_TRACER = "cinebridge";
export const tracer = () => trace.getTracer(NOME_TRACER);

/** Ids do span ativo, so' quando ha um trace de verdade (sem SDK registrado o span e' invalido e nada aparece). */
export function traceAtual(): { traceId: string; spanId: string } | undefined {
  const spanContext = trace.getActiveSpan()?.spanContext();
  return spanContext && isSpanContextValid(spanContext) ? { traceId: spanContext.traceId, spanId: spanContext.spanId } : undefined;
}

/** Preenche os cabecalhos de propagacao (traceparent) e o x-correlation-id do contexto atual. */
export function injetarContexto(cabecalhos: Record<string, string> = {}): Record<string, string> {
  propagation.inject(context.active(), cabecalhos);
  const correlationId = correlacaoAtual();
  if (correlationId) cabecalhos[CABECALHO_CORRELACAO] = correlationId;
  return cabecalhos;
}

/** Reconstroi o contexto remoto a partir dos cabecalhos (HTTP ou AMQP). */
export function extrairContexto(cabecalhos: Record<string, unknown> | undefined): Context {
  return propagation.extract(context.active(), cabecalhos ?? {});
}

export function registrarErro(span: Span, erro: unknown): void {
  span.recordException(erro instanceof Error ? erro : String(erro));
  span.setStatus({ code: SpanStatusCode.ERROR, message: erro instanceof Error ? erro.message : String(erro) });
}

/** Executa fn dentro de um span (filho do contexto atual ou de `pai`); registra o erro e sempre encerra o span. */
export async function comSpan<T>(
  nome: string,
  opcoes: { kind: SpanKind; atributos?: Record<string, string | number>; pai?: Context },
  fn: (span: Span) => Promise<T> | T
): Promise<T> {
  const pai = opcoes.pai ?? context.active();
  const span = tracer().startSpan(nome, { kind: opcoes.kind, attributes: opcoes.atributos }, pai);
  try {
    return await context.with(trace.setSpan(pai, span), () => fn(span));
  } catch (erro) {
    registrarErro(span, erro);
    throw erro;
  } finally {
    span.end();
  }
}
