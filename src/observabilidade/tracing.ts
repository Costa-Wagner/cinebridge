import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";

export interface Tracing {
  shutdown(): Promise<void>;
}

export interface OpcoesTracing {
  env?: NodeJS.ProcessEnv;
  /** Substitui o exportador padrao (testes). */
  processadores?: SpanProcessor[];
  /** Descarrega os spans pendentes ao receber SIGTERM/SIGINT (padrao: sim). */
  encerrarComSinal?: boolean;
}

/**
 * Registra o SDK do OpenTelemetry (contexto assincrono + propagacao W3C traceparent). Com
 * OTEL_EXPORTER_OTLP_ENDPOINT definido (ex.: http://jaeger:4318) os spans vao ao Jaeger por OTLP/HTTP;
 * sem ele os traces existem e propagam (ids nos logs), mas nao sao exportados.
 */
export function iniciarTracing(servico: string, opcoes: OpcoesTracing = {}): Tracing {
  const env = opcoes.env ?? process.env;
  const processadores = opcoes.processadores ?? (env.OTEL_EXPORTER_OTLP_ENDPOINT ? [new BatchSpanProcessor(new OTLPTraceExporter())] : []);
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": servico }),
    spanProcessors: processadores
  });
  provider.register();
  const shutdown = () => provider.shutdown();
  if (opcoes.encerrarComSinal ?? true) {
    for (const sinal of ["SIGTERM", "SIGINT"] as const) {
      process.once(sinal, () => void shutdown().catch(() => undefined).finally(() => process.exit(0)));
    }
  }
  return { shutdown };
}
