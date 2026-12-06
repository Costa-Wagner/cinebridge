import { DataSource } from "typeorm";
import { MetricasDecorator } from "../decoradores/MetricasDecorator";
import { criarMetricas } from "../observabilidade/metricas";
import { MetricasApi, criarMetricasApi } from "../observabilidade/metricasDominio";
import { ServicoProjetos } from "./ServicoProjetos";
import { CatalogoProfissionais } from "./CatalogoProfissionais";
import { SistemaRecomendacao } from "../observers/SistemaRecomendacao";
import { TipoEvento } from "../observers/TipoEvento";
import { FabricaDocumentario } from "../fabricas/documentario/FabricaDocumentario";
import { OperacaoInvalidaError } from "../domain/erros";
import { Projeto } from "../domain/entities/Projeto";
import { ProjetoDocumentario } from "../domain/entities/ProjetoDocumentario";
import { Profissional } from "../domain/entities/Profissional";
import { Convite } from "../domain/entities/Convite";
import { Recomendacao } from "../domain/entities/Recomendacao";
import { Equipe } from "../domain/entities/Equipe";
import { MembroEquipe } from "../domain/entities/MembroEquipe";
import { Papel } from "../domain/enums/Papel";
import { StatusConvite } from "../domain/enums/StatusConvite";
import { StatusEquipe } from "../domain/enums/StatusEquipe";
import { TipoCaptacao } from "../domain/enums/TipoCaptacao";
import { ConfiguracaoDecoradores } from "../decoradores/PilhaDecoradores";
import { CacheDecorator } from "../decoradores/CacheDecorator";
import { AuditoriaDecorator } from "../decoradores/AuditoriaDecorator";
import { nomeDaEstrategia } from "../decoradores/RecomendacaoDecorator";
import { BarramentoEventos } from "../eventos/BarramentoEventos";

/**
 * Testes unitarios do servico com um DataSource de mentira (em memoria):
 * exercitam as regras do fluxo; o comportamento com banco real fica nos
 * testes de integracao.
 */
const ana = { id: "1", nome: "Ana" } as Profissional;
const bruno = { id: "2", nome: "Bruno" } as Profissional;
const carla = { id: "3", nome: "Carla" } as Profissional;
const dani = { id: "4", nome: "Dani" } as Profissional;

function membro(papel: Papel, profissional: Profissional, extras: Partial<MembroEquipe> = {}): MembroEquipe {
  return Object.assign(new MembroEquipe(), { papel, profissional, aceitouConvite: false, ...extras });
}

function convite(id: string, status: StatusConvite, papel = Papel.DIRETOR, profissional = ana): Convite {
  return Object.assign(new Convite(), { id, status, papel, profissional });
}

/** Documentario com os papeis DIRETOR e EDITOR e, opcionalmente, uma equipe ja proposta. */
function criarProjeto(membros?: MembroEquipe[]): Projeto {
  const projeto = new FabricaDocumentario().criarProjeto({
    duracaoEstimadaMinutos: 60,
    orcamentoTotal: 1000,
    dataEntrega: "2026-12-01",
    tema: "Rios",
    entrevistados: ["Ana"],
    papeisObrigatorios: [
      { papel: Papel.DIRETOR, peso: 10 },
      { papel: Papel.EDITOR, peso: 8 }
    ]
  });
  projeto.id = "proj-1";
  if (membros) {
    const equipe = new Equipe();
    equipe.id = "eq-1";
    equipe.status = StatusEquipe.EM_FORMACAO;
    equipe.formadaEm = null;
    equipe.membros = membros;
    projeto.equipe = equipe;
  }
  return projeto;
}

function parcial(...membros: MembroEquipe[]): Equipe {
  return Object.assign(new Equipe(), { membros, ranking: new Map(), estrategia: "RecomendadorDocumentario" });
}

/** Equipe parcial com o ranking completo de um papel (o primeiro vira membro proposto). */
function rodada(papel: Papel, ...ranking: Profissional[]): Equipe {
  const equipe = parcial(membro(papel, ranking[0]));
  equipe.ranking = new Map([[papel, ranking]]);
  return equipe;
}

function montar(
  dados: {
    projeto?: Projeto | null;
    profissionais?: Profissional[];
    convite?: Convite | null;
    recomendacoes?: Recomendacao[];
    convitesEmAndamento?: boolean;
    eventos?: BarramentoEventos;
    metricas?: MetricasApi;
  } = {}
) {
  const manager = {
    save: jest.fn(async (entidade: unknown) => entidade),
    insert: jest.fn(async () => undefined),
    createQueryBuilder: jest.fn(() => ({
      delete: () => ({ from: () => ({ where: () => ({ execute: jest.fn(async () => undefined) }) }) })
    }))
  };
  const dataSource = {
    manager,
    query: jest.fn(async () => (dados.convitesEmAndamento ? [{ "?column?": 1 }] : [])),
    transaction: async (fn: (m: typeof manager) => Promise<void>) => fn(manager),
    getRepository: (alvo: unknown) => {
      if (alvo === Projeto) {
        return { findOne: async () => dados.projeto ?? null, findOneBy: async () => dados.projeto ?? null };
      }
      if (alvo === Recomendacao) return { find: jest.fn(async () => dados.recomendacoes ?? []) };
      if (alvo === Profissional) return { find: async () => dados.profissionais ?? [] };
      return { findOne: async () => dados.convite ?? null };
    }
  } as unknown as DataSource;

  const catalogo = {
    listar: jest.fn(async () => dados.profissionais ?? []),
    preSelecionar: jest.fn(async () => dados.profissionais ?? []),
    invalidar: jest.fn()
  };

  const sistema = new SistemaRecomendacao();
  sistema.registrarFabrica(TipoCaptacao.DOCUMENTARIO, new FabricaDocumentario());
  const notificar = jest.spyOn(sistema, "notificarObservadores").mockImplementation(() => {});
  const recomendar = jest.spyOn(sistema, "recomendar");
  const servico = new ServicoProjetos(dataSource, sistema, catalogo as unknown as CatalogoProfissionais, undefined, dados.eventos, dados.metricas);
  return { servico, manager, sistema, notificar, recomendar, catalogo };
}
const tipos = (notificar: jest.SpyInstance) => notificar.mock.calls.map((c) => (c[0] as { tipo: TipoEvento }).tipo);

describe("ServicoProjetos.aquecerCadastro", () => {
  it("carrega o cadastro de profissionais antes da primeira requisicao", async () => {
    const { servico, catalogo } = montar({ profissionais: [ana] });

    await servico.aquecerCadastro();

    expect(catalogo.listar).toHaveBeenCalledTimes(1);
  });
});

describe("ServicoProjetos.criar", () => {
  it("cria pela fabrica do tipo e grava o projeto", async () => {
    const { servico, manager } = montar();

    const projeto = await servico.criar(TipoCaptacao.DOCUMENTARIO, {
      duracaoEstimadaMinutos: 60,
      orcamentoTotal: 1000,
      dataEntrega: "2026-12-01",
      tema: "Rios",
      entrevistados: ["Ana"]
    });

    expect(projeto).toBeInstanceOf(ProjetoDocumentario);
    expect(manager.save).toHaveBeenCalledWith(projeto);
  });
});

describe("ServicoProjetos.recomendar e buscarEquipe", () => {
  it("devolve null quando o projeto nao existe", async () => {
    expect(await montar({ projeto: null }).servico.recomendar("x")).toBeNull();
  });

  it("recusa recomendar de novo quando ha convites em andamento", async () => {
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana, { convite: convite("c1", StatusConvite.PENDENTE) })]);

    await expect(montar({ projeto, convitesEmAndamento: true }).servico.recomendar("proj-1")).rejects.toThrow(
      OperacaoInvalidaError
    );
  });

  it("substitui a equipe anterior (sem convites) pela nova", async () => {
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana)]);
    const { servico, manager, recomendar, catalogo } = montar({ projeto, profissionais: [ana, bruno] });
    const nova = parcial(membro(Papel.DIRETOR, bruno));
    recomendar.mockReturnValue(nova);

    const equipe = await servico.recomendar("proj-1");

    expect(equipe).toBe(nova);
    expect(catalogo.preSelecionar).toHaveBeenCalledWith([Papel.DIRETOR, Papel.EDITOR]);
    expect(recomendar).toHaveBeenCalledWith(projeto, [ana, bruno], undefined, undefined);
    expect(manager.insert).toHaveBeenCalledWith(Equipe, nova);
    expect(manager.insert).toHaveBeenCalledWith(MembroEquipe, nova.membros);
    expect(nova.membros.every((m) => m.equipe === nova)).toBe(true);
  });

  it("buscarEquipe: null sem projeto ou sem equipe; membros na ordem dos papeis do projeto", async () => {
    expect(await montar({ projeto: null }).servico.buscarEquipe("x")).toBeNull();
    expect(await montar({ projeto: criarProjeto() }).servico.buscarEquipe("proj-1")).toBeNull();

    const projeto = criarProjeto([membro(Papel.EDITOR, bruno), membro(Papel.DIRETOR, ana)]);
    const equipe = await montar({ projeto }).servico.buscarEquipe("proj-1");

    expect(equipe!.membros.map((m) => m.papel)).toEqual([Papel.DIRETOR, Papel.EDITOR]);
    expect(equipe!.projeto).toBe(projeto);
  });
});

describe("ServicoProjetos.aceitarRecomendacao", () => {
  it("cria o convite, grava e avisa o profissional", async () => {
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana)]);
    const { servico, manager, notificar, catalogo } = montar({ projeto });

    const criado = await servico.aceitarRecomendacao("proj-1", Papel.DIRETOR, "1");

    expect(catalogo.invalidar).toHaveBeenCalledTimes(1);
    expect(criado).toMatchObject({ status: StatusConvite.PENDENTE, papel: Papel.DIRETOR });
    expect(manager.save).toHaveBeenCalledWith(projeto.equipe);
    expect(notificar).toHaveBeenCalledWith({ tipo: TipoEvento.CONVITE_ENVIADO, projeto, papel: Papel.DIRETOR, candidatos: [ana] });
  });

  it("null para projeto inexistente; erro sem equipe ou para profissional que nao e' o proposto", async () => {
    expect(await montar({ projeto: null }).servico.aceitarRecomendacao("x", Papel.DIRETOR, "1")).toBeNull();
    await expect(montar({ projeto: criarProjeto() }).servico.aceitarRecomendacao("p", Papel.DIRETOR, "1")).rejects.toThrow(
      "ainda nao tem equipe"
    );
    const comEquipe = criarProjeto([membro(Papel.DIRETOR, ana)]);
    await expect(montar({ projeto: comEquipe }).servico.aceitarRecomendacao("p", Papel.DIRETOR, "2")).rejects.toThrow(
      "nao e' o membro proposto"
    );
  });
});

describe("ServicoProjetos.responderConvite", () => {
  function cenario(aceitouOutro = false) {
    const pendente = convite("c1", StatusConvite.PENDENTE);
    const outro = membro(Papel.EDITOR, bruno, { aceitouConvite: aceitouOutro });
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana, { convite: pendente }), outro]);
    const existente = Object.assign(new Convite(), { id: "c1", status: StatusConvite.PENDENTE, projeto });
    return { projeto, pendente, ...montar({ projeto, convite: existente }) };
  }

  it("null quando o convite nao existe", async () => {
    expect(await montar({ convite: null }).servico.responderConvite("x", true)).toBeNull();
  });

  it("erro quando o convite ja foi respondido ou nao pertence a equipe atual", async () => {
    const respondido = Object.assign(new Convite(), { id: "c1", status: StatusConvite.ACEITO });
    await expect(montar({ convite: respondido }).servico.responderConvite("c1", true)).rejects.toThrow("ja esta ACEITO");

    const projeto = criarProjeto([membro(Papel.DIRETOR, ana)]);
    const orfao = Object.assign(new Convite(), { id: "c9", status: StatusConvite.PENDENTE, projeto });
    await expect(montar({ projeto, convite: orfao }).servico.responderConvite("c9", true)).rejects.toThrow(
      "nao pertence a equipe atual"
    );
  });

  it("aceitar confirma o membro e avisa o produtor, sem formar a equipe enquanto falta alguem", async () => {
    const { servico, pendente, notificar, projeto } = cenario(false);

    const resultado = await servico.responderConvite("c1", true);

    expect(resultado).toEqual({ convite: pendente, equipeFormada: false });
    expect(pendente.status).toBe(StatusConvite.ACEITO);
    expect(projeto.equipe!.membros[0].aceitouConvite).toBe(true);
    expect(projeto.equipe!.status).toBe(StatusEquipe.EM_FORMACAO);
    expect(tipos(notificar)).toEqual([TipoEvento.CONVITE_ACEITO]);
  });

  it("o ultimo aceite forma a equipe, registra a composicao final e dispara o evento da equipe", async () => {
    const { servico, notificar, projeto } = cenario(true);

    const resultado = await servico.responderConvite("c1", true);

    expect(resultado!.equipeFormada).toBe(true);
    expect(projeto.equipe!.status).toBe(StatusEquipe.FORMADA);
    expect(projeto.equipe!.formadaEm).toBeInstanceOf(Date);
    expect(tipos(notificar)).toEqual([TipoEvento.CONVITE_ACEITO, TipoEvento.EQUIPE_FORMADA]);
    expect(notificar.mock.calls[1][0]).toMatchObject({ papel: null, candidatos: [ana, bruno] });
  });

  it("recusar avisa o produtor e mantem o membro sem confirmacao", async () => {
    const { servico, pendente, notificar, projeto } = cenario(true);

    const resultado = await servico.responderConvite("c1", false);

    expect(resultado!.equipeFormada).toBe(false);
    expect(pendente.status).toBe(StatusConvite.RECUSADO);
    expect(projeto.equipe!.membros[0].aceitouConvite).toBe(false);
    expect(tipos(notificar)).toEqual([TipoEvento.CONVITE_RECUSADO]);
  });
});

describe("ServicoProjetos.substituirMembro", () => {
  it("null para projeto inexistente", async () => {
    expect(await montar({ projeto: null }).servico.substituirMembro("x", Papel.DIRETOR, "1")).toBeNull();
  });

  it("dispensa o membro, cancela o convite e propoe outro so' para o papel, sem repetir ocupados nem dispensados", async () => {
    const pendente = convite("c1", StatusConvite.PENDENTE);
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana, { convite: pendente }), membro(Papel.EDITOR, bruno)]);
    projeto.rejeitados = [
      { papel: Papel.DIRETOR, profissionalId: "3" },
      { papel: Papel.EDITOR, profissionalId: "4" }
    ];
    const { servico, manager, notificar, recomendar } = montar({ projeto, profissionais: [ana, bruno, carla, dani] });
    recomendar.mockReturnValue(parcial(membro(Papel.DIRETOR, dani)));

    const equipe = await servico.substituirMembro("proj-1", Papel.DIRETOR, "1");

    expect(recomendar).toHaveBeenCalledWith(projeto, [dani], undefined, [Papel.DIRETOR]);
    expect(equipe!.membros.map((m) => [m.papel, m.profissional.id])).toEqual([[Papel.DIRETOR, "4"], [Papel.EDITOR, "2"]]);
    expect(pendente.status).toBe(StatusConvite.CANCELADO);
    expect(manager.save).toHaveBeenCalledWith([pendente]);
    expect(projeto.rejeitados).toContainEqual({ papel: Papel.DIRETOR, profissionalId: "1" });
    expect(tipos(notificar)).toEqual([TipoEvento.MEMBRO_SUBSTITUIDO]);
  });

  it("se nao ha candidato disponivel, o papel fica sem membro", async () => {
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana)]);
    const { servico, recomendar } = montar({ projeto, profissionais: [ana] });
    recomendar.mockReturnValue(parcial());

    const equipe = await servico.substituirMembro("proj-1", Papel.DIRETOR, "1");

    expect(equipe!.membros).toEqual([]);
    expect(recomendar).toHaveBeenCalledWith(projeto, [], undefined, [Papel.DIRETOR]);
  });
});

describe("ServicoProjetos.reavaliar", () => {
  it("null para projeto inexistente e erro quando ainda nao ha equipe", async () => {
    expect(await montar({ projeto: null }).servico.reavaliar("x")).toBeNull();
    await expect(montar({ projeto: criarProjeto() }).servico.reavaliar("p")).rejects.toThrow("recomende antes");
  });

  it("aplica os ajustes, refaz so' os papeis sem confirmacao e cancela os convites pendentes", async () => {
    const pendente = convite("c2", StatusConvite.PENDENTE, Papel.EDITOR, bruno);
    const projeto = criarProjeto([
      membro(Papel.DIRETOR, ana, { aceitouConvite: true }),
      membro(Papel.EDITOR, bruno, { convite: pendente })
    ]);
    const { servico, recomendar } = montar({ projeto, profissionais: [ana, bruno, carla] });
    recomendar.mockReturnValue(parcial(membro(Papel.EDITOR, carla)));

    const equipe = await servico.reavaliar("proj-1", { orcamentoTotal: 9000, dataEntrega: "2026-12-20" });

    expect(projeto.orcamentoTotal).toBe(9000);
    expect(projeto.dataEntrega).toBe("2026-12-20");
    expect(recomendar).toHaveBeenCalledWith(projeto, [bruno, carla], undefined, [Papel.EDITOR]);
    expect(pendente.status).toBe(StatusConvite.CANCELADO);
    expect(equipe!.membros.map((m) => [m.papel, m.profissional.id])).toEqual([[Papel.DIRETOR, "1"], [Papel.EDITOR, "3"]]);
  });

  it("sem ajustes e com todos confirmados, nao ha nada a refazer", async () => {
    const projeto = criarProjeto([
      membro(Papel.DIRETOR, ana, { aceitouConvite: true }),
      membro(Papel.EDITOR, bruno, { aceitouConvite: true })
    ]);
    const { servico, recomendar } = montar({ projeto, profissionais: [ana, bruno] });

    const equipe = await servico.reavaliar("proj-1");

    expect(recomendar).not.toHaveBeenCalled();
    expect(equipe!.membros).toHaveLength(2);
  });
});

describe("ServicoProjetos: historico de recomendacoes", () => {
  const registrosSalvos = (manager: { insert: jest.Mock }) =>
    manager.insert.mock.calls.filter((c) => c[0] === Recomendacao).flatMap((c) => c[1] as Recomendacao[]);

  it("a primeira recomendacao grava o ranking de cada papel com posicao e recomendador", async () => {
    const projeto = criarProjeto();
    const { servico, manager, recomendar } = montar({ projeto, profissionais: [ana, bruno] });
    const equipe = rodada(Papel.DIRETOR, ana, bruno);
    recomendar.mockReturnValue(equipe);

    await servico.recomendar("proj-1");

    expect(registrosSalvos(manager).map((r) => [r.papel, r.profissional.id, r.posicaoRanking, r.estrategiaUtilizada, r.pontuacao])).toEqual([
      [Papel.DIRETOR, "1", 1, "RecomendadorDocumentario", null],
      [Papel.DIRETOR, "2", 2, "RecomendadorDocumentario", null]
    ]);
    expect(registrosSalvos(manager)[0].projeto).toBe(projeto);
  });

  it("substituir grava so' a rodada do papel refeito", async () => {
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana), membro(Papel.EDITOR, bruno)]);
    const { servico, manager, recomendar } = montar({ projeto, profissionais: [ana, bruno, carla] });
    recomendar.mockReturnValue(rodada(Papel.DIRETOR, carla));

    await servico.substituirMembro("proj-1", Papel.DIRETOR, "1");

    expect(registrosSalvos(manager).map((r) => [r.papel, r.profissional.id, r.posicaoRanking])).toEqual([[Papel.DIRETOR, "3", 1]]);
  });

  it("reavaliar grava uma rodada por papel refeito; sem papeis a refazer, nada e' gravado", async () => {
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana), membro(Papel.EDITOR, bruno)]);
    const { servico, manager, recomendar } = montar({ projeto, profissionais: [ana, bruno, carla, dani] });
    recomendar.mockReturnValueOnce(rodada(Papel.DIRETOR, carla)).mockReturnValueOnce(rodada(Papel.EDITOR, dani));

    await servico.reavaliar("proj-1");

    expect(registrosSalvos(manager).map((r) => r.papel)).toEqual([Papel.DIRETOR, Papel.EDITOR]);

    const todosConfirmados = criarProjeto([
      membro(Papel.DIRETOR, ana, { aceitouConvite: true }),
      membro(Papel.EDITOR, bruno, { aceitouConvite: true })
    ]);
    const outro = montar({ projeto: todosConfirmados, profissionais: [ana, bruno] });
    await outro.servico.reavaliar("proj-1");
    expect(registrosSalvos(outro.manager)).toEqual([]);
  });

  it("listarRecomendacoes: null para projeto inexistente; senao devolve o historico do repositorio", async () => {
    expect(await montar({ projeto: null }).servico.listarRecomendacoes("x")).toBeNull();

    const historico = [Object.assign(new Recomendacao(), { papel: Papel.DIRETOR, posicaoRanking: 1 })];
    const { servico } = montar({ projeto: criarProjeto(), recomendacoes: historico });

    expect(await servico.listarRecomendacoes("proj-1")).toEqual(historico);
  });
});

describe("ServicoProjetos: pilha de decoradores", () => {
  const preparar = (pilha?: string) => {
    const montado = montar({ projeto: criarProjeto(), profissionais: [ana, bruno] });
    if (pilha !== undefined) montado.servico.decoradores.definir(pilha);
    const executar = jest.spyOn(montado.sistema, "executarRecomendacao");
    return { ...montado, executar };
  };

  it("sem pilha configurada, recomenda sem decoradores", async () => {
    const { servico, executar } = preparar();
    await servico.recomendar("x");
    expect(executar).toHaveBeenCalledWith(expect.anything(), { estrategia: undefined });
  });

  it("com pilha configurada, entrega ao sistema o recomendador do tipo decorado", async () => {
    const { servico, executar } = preparar("CACHE,AUDITORIA");
    const equipe = await servico.recomendar("x");
    const { estrategia } = executar.mock.calls[0][1] as { estrategia: unknown };
    expect(estrategia).toBeInstanceOf(AuditoriaDecorator);
    expect((estrategia as AuditoriaDecorator).interno).toBeInstanceOf(CacheDecorator);
    expect(nomeDaEstrategia(estrategia as AuditoriaDecorator)).toBe("RecomendadorDocumentario");
    expect(equipe!.estrategia).toBe("RecomendadorDocumentario");
  });

  it("a preferencia da chamada sobrepoe a pilha global", async () => {
    const { servico, executar } = preparar("CACHE");
    await servico.recomendar("x", { decoradores: ["AUDITORIA"] });
    const { estrategia } = executar.mock.calls[0][1] as { estrategia: unknown };
    expect(estrategia).toBeInstanceOf(AuditoriaDecorator);
    expect(servico.decoradores).toBeInstanceOf(ConfiguracaoDecoradores);
  });
});

describe("ServicoProjetos: eventos do ciclo de vida do projeto", () => {
  const dadosProjeto = { duracaoEstimadaMinutos: 60, orcamentoTotal: 1000, dataEntrega: "2026-12-01", tema: "Rios", entrevistados: ["Ana"] };
  const barramento = () => ({ publicar: jest.fn().mockResolvedValue(undefined), assinar: jest.fn() });

  it("criar publica projeto.criado com o resumo do projeto gravado", async () => {
    const eventos = barramento();
    const { servico, manager } = montar({ eventos });
    manager.save.mockImplementation(async (projeto: unknown) => Object.assign(projeto as object, { id: "proj-9" }));

    await servico.criar(TipoCaptacao.DOCUMENTARIO, dadosProjeto);

    expect(eventos.publicar).toHaveBeenCalledTimes(1);
    expect(eventos.publicar).toHaveBeenCalledWith(
      "projeto.criado",
      expect.objectContaining({ projetoId: "proj-9", tipoCaptacao: "DOCUMENTARIO", orcamentoTotal: 1000, dataEntrega: "2026-12-01" })
    );
  });

  it("reavaliar publica projeto.atualizado com os valores novos", async () => {
    const eventos = barramento();
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana, { aceitouConvite: true }), membro(Papel.EDITOR, bruno, { aceitouConvite: true })]);
    const { servico } = montar({ projeto, profissionais: [ana, bruno], eventos });

    await servico.reavaliar("proj-1", { orcamentoTotal: 9000 });

    expect(eventos.publicar).toHaveBeenCalledWith("projeto.atualizado", expect.objectContaining({ projetoId: "proj-1", orcamentoTotal: 9000 }));
  });

  it("falha ao publicar e' registrada e nao desfaz a operacao ja gravada", async () => {
    const erro = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const eventos = { publicar: jest.fn().mockRejectedValue(new Error("broker fora")), assinar: jest.fn() };
    const { servico, manager } = montar({ eventos });

    const projeto = await servico.criar(TipoCaptacao.DOCUMENTARIO, dadosProjeto);
    await new Promise((r) => setImmediate(r));

    expect(manager.save).toHaveBeenCalledWith(projeto);
    expect(erro).toHaveBeenCalledWith(expect.stringContaining("projeto.criado"), expect.any(Error));
    erro.mockRestore();
  });
});

describe("ServicoProjetos: metricas de dominio", () => {
  const novo = () => {
    const base = criarMetricas("cinebridge-api", false);
    return { base, metricas: criarMetricasApi(base) };
  };
  const texto = (base: ReturnType<typeof criarMetricas>) => base.registro.metrics();

  it("mede o algoritmo mesmo sem decoradores configurados", async () => {
    const { base, metricas } = novo();
    const { servico, sistema } = montar({ projeto: criarProjeto(), profissionais: [ana, bruno], metricas });
    const executar = jest.spyOn(sistema, "executarRecomendacao");
    await servico.recomendar("x");
    expect((executar.mock.calls[0][1] as { estrategia: unknown }).estrategia).toBeInstanceOf(MetricasDecorator);
    expect(await texto(base)).toContain('recomendacao_duracao_seconds_count{servico="cinebridge-api",algoritmo="RecomendadorDocumentario"} 1');
  });

  it("a medicao fica sob a pilha: o recomendador registrado continua sendo o do tipo", async () => {
    const { metricas } = novo();
    const { servico, sistema } = montar({ projeto: criarProjeto(), profissionais: [ana, bruno], metricas });
    servico.decoradores.definir("CACHE");
    const executar = jest.spyOn(sistema, "executarRecomendacao");
    const equipe = await servico.recomendar("x");
    const { estrategia } = executar.mock.calls[0][1] as { estrategia: CacheDecorator };
    expect(estrategia).toBeInstanceOf(CacheDecorator);
    expect(estrategia.interno).toBeInstanceOf(MetricasDecorator);
    expect(equipe!.estrategia).toBe("RecomendadorDocumentario");
  });

  it("conta convites aceitos e recusados, e mede a formacao da equipe", async () => {
    const { base, metricas } = novo();
    const pendente = convite("c1", StatusConvite.PENDENTE);
    const outro = membro(Papel.EDITOR, bruno, { aceitouConvite: true });
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana, { convite: pendente }), outro]);
    projeto.criadoEm = new Date(Date.now() - 120_000);
    const existente = Object.assign(new Convite(), { id: "c1", status: StatusConvite.PENDENTE, projeto });
    const { servico } = montar({ projeto, convite: existente, metricas });
    await servico.responderConvite("c1", true);
    const saida = await texto(base);
    expect(saida).toContain('convites_respondidos_total{resultado="aceito",servico="cinebridge-api"} 1');
    expect(saida).toContain('equipes_formadas_total{servico="cinebridge-api"} 1');
    expect(saida).toMatch(/equipe_formacao_seconds_sum\{servico="cinebridge-api"\} 1[12]\d(\.\d+)?/);
  });

  it("recusa conta como recusado e nao forma equipe", async () => {
    const { base, metricas } = novo();
    const pendente = convite("c1", StatusConvite.PENDENTE);
    const projeto = criarProjeto([membro(Papel.DIRETOR, ana, { convite: pendente })]);
    const existente = Object.assign(new Convite(), { id: "c1", status: StatusConvite.PENDENTE, projeto });
    await montar({ projeto, convite: existente, metricas }).servico.responderConvite("c1", false);
    const saida = await texto(base);
    expect(saida).toContain('convites_respondidos_total{resultado="recusado",servico="cinebridge-api"} 1');
    expect(saida).toContain('equipes_formadas_total{servico="cinebridge-api"} 0');
  });
});
