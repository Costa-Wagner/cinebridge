import { SpanKind } from "@opentelemetry/api";
import { CanalMensageria, MetadadosMQ, OpcoesFila, TratadorMQ } from "./CanalMensageria";
import { CABECALHO_CORRELACAO, comCorrelacao, novoCorrelationId } from "../observabilidade/correlacao";
import { comSpan, extrairContexto, injetarContexto } from "../observabilidade/spans";

/**
 * Decorator do canal: cada publicacao vira um span PRODUCER que leva o traceparent e o
 * x-correlation-id nos cabecalhos da mensagem; cada consumo vira um span CONSUMER filho do
 * produtor, com o mesmo correlationId nos logs. Sem SDK registrado e' praticamente um repasse.
 */
export class CanalComTracing implements CanalMensageria {
  constructor(readonly interno: CanalMensageria) {}

  declararFila(fila: string, opcoes?: OpcoesFila): Promise<void> {
    return this.interno.declararFila(fila, opcoes);
  }

  publicar(fila: string, corpo: unknown, meta: MetadadosMQ = {}): Promise<void> {
    return comSpan(`publicar ${fila}`, { kind: SpanKind.PRODUCER, atributos: atributos(fila, "publish") }, () =>
      this.interno.publicar(fila, corpo, { ...meta, cabecalhos: injetarContexto({ ...meta.cabecalhos }) })
    );
  }

  consumir(fila: string, tratador: TratadorMQ): Promise<void> {
    return this.interno.consumir(fila, (mensagem) => {
      const correlationId = mensagem.cabecalhos?.[CABECALHO_CORRELACAO] ?? mensagem.correlationId ?? novoCorrelationId();
      return comCorrelacao(correlationId, () =>
        comSpan(`consumir ${fila}`, { kind: SpanKind.CONSUMER, pai: extrairContexto(mensagem.cabecalhos), atributos: atributos(fila, "process") }, () => tratador(mensagem))
      );
    });
  }

  fechar(): Promise<void> {
    return this.interno.fechar();
  }
}

const atributos = (fila: string, operacao: string) => ({
  "messaging.system": "rabbitmq",
  "messaging.destination.name": fila,
  "messaging.operation.type": operacao
});
