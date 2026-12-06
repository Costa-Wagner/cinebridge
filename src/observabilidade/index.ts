import { format } from "node:util";
import { randomUUID } from "node:crypto";
import { FastifyServerOptions } from "fastify";
import { Logger } from "pino";
import { CABECALHO_CORRELACAO } from "./correlacao";
import { criarLogger } from "./logger";
import { MetricasServico, criarMetricas } from "./metricas";

export * from "./correlacao";
export * from "./logger";
export * from "./metricas";
export * from "./instrumentarHttp";
export * from "./metricasDominio";
export * from "./spans";
export * from "./tracing";

export interface Observabilidade {
  servico: string;
  logger: Logger;
  metricas: MetricasServico;
}

export function criarObservabilidade(servico: string): Observabilidade {
  return { servico, logger: criarLogger(servico), metricas: criarMetricas(servico) };
}

/** Opcoes do Fastify para usar o logger JSON, o id de correlacao e um unico log por requisicao. */
export function opcoesFastify(obs?: Observabilidade): FastifyServerOptions {
  return {
    logger: (obs?.logger as unknown as FastifyServerOptions["logger"]) ?? false,
    disableRequestLogging: obs !== undefined,
    requestIdHeader: CABECALHO_CORRELACAO,
    genReqId: () => randomUUID()
  };
}

/** Faz todo console.log/info/warn/error existente sair como log JSON. Devolve a funcao que restaura o console. */
export function redirecionarConsole(logger: Logger): () => void {
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  console.log = (...args: unknown[]) => logger.info(format(...args));
  console.info = (...args: unknown[]) => logger.info(format(...args));
  console.warn = (...args: unknown[]) => logger.warn(format(...args));
  console.error = (...args: unknown[]) => logger.error(format(...args));
  return () => Object.assign(console, original);
}
