import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export const CABECALHO_CORRELACAO = "x-correlation-id";

const armazenamento = new AsyncLocalStorage<{ correlationId: string }>();

export const novoCorrelationId = (): string => randomUUID();

/** Executa fn com o correlationId disponivel (logs, HTTP e, nos proximos patches, AMQP). */
export function comCorrelacao<T>(correlationId: string, fn: () => T): T {
  return armazenamento.run({ correlationId }, fn);
}

export function correlacaoAtual(): string | undefined {
  return armazenamento.getStore()?.correlationId;
}
