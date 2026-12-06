import "dotenv/config";
import { randomUUID } from "crypto";
import * as amqp from "amqplib";
import { SpanKind, context, propagation, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { ESPERA_BROKER, esperarPor } from "./apoioMensageria";
import { conectarAmqp } from "../mensageria/CanalAmqp";
import { CanalMensageria } from "../mensageria/CanalMensageria";
import { ClienteRPC } from "../mensageria/ClienteRPC";
import { registrarRespondedor } from "../mensageria/ResponderRPC";
import { montarUrlMQ } from "../eventos/criarBarramento";
import { Tracing, comCorrelacao, comSpan, correlacaoAtual, iniciarTracing, traceAtual } from "../observabilidade";

jest.setTimeout(120_000);

/** Exige o RabbitMQ: o traceparent e o x-correlation-id precisam sobreviver aos headers da mensagem no broker real. */
describe("Tracing atraves do RabbitMQ real", () => {
  const url = montarUrlMQ();
  const exportador = new InMemorySpanExporter();
  const filas: string[] = [];
  let tracing: Tracing;
  let servidor: CanalMensageria;
  let cliente: CanalMensageria;

  beforeAll(async () => {
    tracing = iniciarTracing("teste-integracao", { processadores: [new SimpleSpanProcessor(exportador)], encerrarComSinal: false });
    servidor = await conectarAmqp(url, ESPERA_BROKER);
    cliente = await conectarAmqp(url, ESPERA_BROKER);
  });

  afterAll(async () => {
    await servidor.fechar();
    await cliente.fechar();
    const conexao = await amqp.connect(url);
    const canal = await conexao.createChannel();
    for (const fila of filas) await canal.deleteQueue(fila);
    await conexao.close();
    await tracing.shutdown();
    trace.disable();
    propagation.disable();
    context.disable();
  });

  const nomeFila = (prefixo: string) => {
    const nome = `teste.${prefixo}.${randomUUID()}`;
    filas.push(nome);
    return nome;
  };

  it("publicar e consumir em conexoes distintas ficam no mesmo trace, com o mesmo correlationId", async () => {
    const fila = nomeFila("trace");
    const visto: { traceId?: string; cid?: string }[] = [];
    await servidor.declararFila(fila);
    await servidor.consumir(fila, () => void visto.push({ traceId: traceAtual()?.traceId, cid: correlacaoAtual() }));

    const traceId = await comSpan("requisicao", { kind: SpanKind.SERVER }, () =>
      comCorrelacao("cid-integracao", async () => {
        await cliente.publicar(fila, { n: 1 });
        return traceAtual()!.traceId;
      })
    );

    await esperarPor(async () => visto.length > 0);
    expect(visto[0]).toEqual({ traceId, cid: "cid-integracao" });
    const spans = exportador.getFinishedSpans().filter((s) => s.name.endsWith(fila));
    expect(spans.map((s) => s.name).sort()).toEqual([`consumir ${fila}`, `publicar ${fila}`]);
    expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(new Set([traceId]));
  });

  it("uma chamada RPC percorre o broker nos dois sentidos dentro do mesmo trace", async () => {
    const fila = nomeFila("rpc-trace");
    await registrarRespondedor(servidor, fila, () => ({ ok: true, cid: correlacaoAtual() }));
    const rpc = new ClienteRPC(cliente, { timeoutMs: 5000 });
    await rpc.iniciar();

    const resposta = await comSpan("requisicao-rpc", { kind: SpanKind.SERVER }, () => comCorrelacao("cid-rpc", () => rpc.chamar<{ cid: string }>(fila, {})));
    rpc.encerrar();

    expect(resposta.cid).toBe("cid-rpc");
    const raiz = exportador.getFinishedSpans().find((s) => s.name === "requisicao-rpc")!;
    const doRpc = exportador.getFinishedSpans().filter((s) => s.name.includes(fila) || s.name.includes("rpc.resposta."));
    expect(doRpc.length).toBeGreaterThanOrEqual(4); // publicar/consumir da ida e da volta
    expect(doRpc.every((s) => s.spanContext().traceId === raiz.spanContext().traceId)).toBe(true);
  });
});
