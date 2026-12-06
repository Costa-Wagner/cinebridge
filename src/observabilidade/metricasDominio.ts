import { Counter, Gauge, Histogram } from "prom-client";
import { MetricasServico } from "./metricas";

type Linha = { labels: Record<string, string>; valor: number };

/** Gauge recalculado a cada scrape. Se a consulta falhar, mantem o ultimo valor e conta a falha (o /metrics nao quebra). */
function gaugeColetado(m: MetricasServico, name: string, help: string, labelNames: string[], consultar: () => Promise<Linha[]>): void {
  const falhas =
    (m.registro.getSingleMetric("coleta_metricas_falhas_total") as Counter<"metrica"> | undefined) ??
    new Counter({ name: "coleta_metricas_falhas_total", help: "Consultas de metricas de dominio que falharam", labelNames: ["metrica"], registers: [m.registro] });
  new Gauge({
    name,
    help,
    labelNames,
    registers: [m.registro],
    async collect() {
      try {
        const linhas = await consultar();
        this.reset();
        for (const { labels, valor } of linhas) this.set(labels, valor);
      } catch {
        falhas.inc({ metrica: name });
      }
    }
  });
}

/** cinebridge-api: algoritmos de recomendacao, cache e convites/equipes. */
export function criarMetricasApi(m: MetricasServico) {
  const opcoes = { registers: [m.registro] };
  return {
    duracaoAlgoritmo: new Histogram({
      name: "recomendacao_duracao_seconds",
      help: "Tempo de execucao de cada algoritmo de recomendacao (sem cache)",
      labelNames: ["algoritmo"],
      buckets: [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
      ...opcoes
    }),
    cache: new Counter({ name: "recomendacao_cache_total", help: "Consultas ao cache de recomendacoes", labelNames: ["resultado"], ...opcoes }),
    convites: new Counter({ name: "convites_respondidos_total", help: "Convites respondidos pelos profissionais", labelNames: ["resultado"], ...opcoes }),
    equipesFormadas: new Counter({ name: "equipes_formadas_total", help: "Equipes formadas (todos aceitaram)", ...opcoes }),
    formacaoEquipe: new Histogram({
      name: "equipe_formacao_seconds",
      help: "Tempo entre a criacao do projeto e a formacao da equipe",
      buckets: [60, 300, 900, 3600, 14400, 86400, 259200, 604800],
      ...opcoes
    })
  };
}
export type MetricasApi = ReturnType<typeof criarMetricasApi>;

/** cinebridge-profissionais: total cadastrado e distribuicao por especialidade. */
export function registrarMetricasProfissionais(m: MetricasServico, consultar: (sql: string) => Promise<any[]>): void {
  gaugeColetado(m, "profissionais_cadastrados_total", "Profissionais cadastrados", [], async () => {
    const [linha] = await consultar("SELECT COUNT(*)::int AS total FROM profissionais");
    return [{ labels: {}, valor: Number(linha.total) }];
  });
  gaugeColetado(m, "profissionais_por_especialidade", "Profissionais por especialidade", ["especialidade"], async () => {
    const linhas = await consultar(
      "SELECT TRIM(e) AS especialidade, COUNT(*)::int AS total FROM profissionais, UNNEST(STRING_TO_ARRAY(especialidades, ',')) AS e GROUP BY 1"
    );
    return linhas.map((l) => ({ labels: { especialidade: l.especialidade }, valor: Number(l.total) }));
  });
}

/** cinebridge-projetos: projetos ativos por genero e receita potencial (soma dos orcamentos dos ativos). */
export function registrarMetricasProjetos(m: MetricasServico, consultar: (sql: string) => Promise<any[]>): void {
  const ativos = () =>
    consultar(
      `SELECT COALESCE(genero, 'indefinido') AS genero, COUNT(*)::int AS total, COALESCE(SUM("orcamentoTotal"), 0)::float AS receita
       FROM registros_projeto WHERE status <> 'FINALIZADO' GROUP BY 1`
    );
  gaugeColetado(m, "projetos_ativos", "Projetos ativos por genero", ["genero"], async () =>
    (await ativos()).map((l) => ({ labels: { genero: l.genero }, valor: Number(l.total) }))
  );
  gaugeColetado(m, "projetos_receita_potencial_reais", "Soma dos orcamentos dos projetos ativos", [], async () => [
    { labels: {}, valor: (await ativos()).reduce((soma, l) => soma + Number(l.receita), 0) }
  ]);
}

/** cinebridge-notificacoes: entrega por canal (a taxa de entrega sai de ENVIADA / total). */
export function criarMetricasNotificacoes(m: MetricasServico) {
  return {
    entregas: new Counter({ name: "notificacoes_total", help: "Notificacoes processadas por canal e resultado", labelNames: ["canal", "status"], registers: [m.registro] })
  };
}
export type MetricasNotificacoes = ReturnType<typeof criarMetricasNotificacoes>;
