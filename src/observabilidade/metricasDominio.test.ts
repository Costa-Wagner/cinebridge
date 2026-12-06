import { criarMetricas } from "./metricas";
import { criarMetricasApi, criarMetricasNotificacoes, registrarMetricasProfissionais, registrarMetricasProjetos } from "./metricasDominio";

describe("metricas de dominio (consultas ao banco)", () => {
  it("profissionais: total e distribuicao por especialidade, recalculados a cada scrape", async () => {
    const m = criarMetricas("cinebridge-profissionais", false);
    let total = 3;
    registrarMetricasProfissionais(m, async (sql) =>
      sql.includes("UNNEST") ? [{ especialidade: "DIRETOR", total: 2 }, { especialidade: "EDITOR", total: 1 }] : [{ total }]
    );
    let saida = await m.registro.metrics();
    expect(saida).toContain('profissionais_cadastrados_total{servico="cinebridge-profissionais"} 3');
    expect(saida).toContain('profissionais_por_especialidade{especialidade="DIRETOR",servico="cinebridge-profissionais"} 2');
    total = 5;
    saida = await m.registro.metrics();
    expect(saida).toContain('profissionais_cadastrados_total{servico="cinebridge-profissionais"} 5');
  });

  it("projetos: ativos por genero e receita potencial", async () => {
    const m = criarMetricas("cinebridge-projetos", false);
    registrarMetricasProjetos(m, async () => [
      { genero: "Drama", total: 2, receita: 100000.5 },
      { genero: "indefinido", total: 1, receita: 50000 }
    ]);
    const saida = await m.registro.metrics();
    expect(saida).toContain('projetos_ativos{genero="Drama",servico="cinebridge-projetos"} 2');
    expect(saida).toContain('projetos_receita_potencial_reais{servico="cinebridge-projetos"} 150000.5');
  });

  it("falha na consulta nao derruba o /metrics: conta a falha e mantem o ultimo valor", async () => {
    const m = criarMetricas("cinebridge-projetos", false);
    let quebrar = false;
    registrarMetricasProjetos(m, async () => {
      if (quebrar) throw new Error("banco fora");
      return [{ genero: "Drama", total: 4, receita: 1 }];
    });
    await m.registro.metrics();
    quebrar = true;
    await m.registro.metrics(); // a falha e' contada durante este scrape e aparece no seguinte
    const saida = await m.registro.metrics();
    expect(saida).toContain('projetos_ativos{genero="Drama",servico="cinebridge-projetos"} 4');
    expect(saida).toContain('coleta_metricas_falhas_total{metrica="projetos_ativos",servico="cinebridge-projetos"} 1');
  });
});

describe("metricas de dominio (contadores)", () => {
  it("api e notificacoes expoem as series esperadas", async () => {
    const m = criarMetricas("svc", false);
    const api = criarMetricasApi(m);
    api.duracaoAlgoritmo.observe({ algoritmo: "X" }, 0.1);
    api.cache.inc({ resultado: "acerto" });
    criarMetricasNotificacoes(m).entregas.inc({ canal: "EMAIL", status: "ENVIADA" });
    const saida = await m.registro.metrics();
    for (const nome of ["recomendacao_duracao_seconds_bucket", "recomendacao_cache_total", "notificacoes_total"]) expect(saida).toContain(nome);
  });
});
