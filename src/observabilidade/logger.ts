import pino, { DestinationStream, Logger, LoggerOptions } from "pino";
import { correlacaoAtual } from "./correlacao";
import { traceAtual } from "./spans";

/** Log JSON: timestamp, nivel, servico, correlationId (quando ha), mensagem. */
export function criarLogger(servico: string, destino?: DestinationStream): Logger {
  const opcoes: LoggerOptions = {
    level: process.env.LOG_LEVEL ?? "info",
    base: { servico },
    messageKey: "mensagem",
    timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
    formatters: { level: (rotulo) => ({ nivel: rotulo }) },
    mixin: () => {
      const correlationId = correlacaoAtual();
      return { ...(correlationId ? { correlationId } : {}), ...traceAtual() };
    }
  };
  return destino ? pino(opcoes, destino) : pino(opcoes);
}
