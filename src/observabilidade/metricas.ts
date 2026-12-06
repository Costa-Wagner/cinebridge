import { Counter, Histogram, Registry, collectDefaultMetrics } from "prom-client";

export interface MetricasServico {
  servico: string;
  registro: Registry;
  requisicoes: Counter<"metodo" | "rota" | "status">;
  duracao: Histogram<"metodo" | "rota" | "status">;
  tamanhoResposta: Histogram<"metodo" | "rota">;
}

/** Registro proprio por servico (nada global), com o label servico em todas as series. */
export function criarMetricas(servico: string, coletarPadrao = true): MetricasServico {
  const registro = new Registry();
  registro.setDefaultLabels({ servico });
  if (coletarPadrao) collectDefaultMetrics({ register: registro }); // CPU, memoria heap, event loop
  return {
    servico,
    registro,
    requisicoes: new Counter({
      name: "http_requests_total",
      help: "Requisicoes HTTP concluidas",
      labelNames: ["metodo", "rota", "status"],
      registers: [registro]
    }),
    duracao: new Histogram({
      name: "http_request_duration_seconds",
      help: "Duracao das requisicoes HTTP",
      labelNames: ["metodo", "rota", "status"],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10],
      registers: [registro]
    }),
    tamanhoResposta: new Histogram({
      name: "http_response_size_bytes",
      help: "Tamanho do corpo das respostas HTTP",
      labelNames: ["metodo", "rota"],
      buckets: [100, 500, 1000, 5000, 10000, 50000, 100000, 500000],
      registers: [registro]
    })
  };
}
