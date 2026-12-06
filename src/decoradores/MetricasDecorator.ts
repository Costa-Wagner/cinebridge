import type { Papel } from "../domain/enums/Papel";
import type { Profissional } from "../domain/entities/Profissional";
import type { Projeto } from "../domain/entities/Projeto";
import type { RecomendacaoStrategy } from "../strategies/RecomendacaoStrategy";
import { RecomendacaoDecorator, nomeDaEstrategia } from "./RecomendacaoDecorator";

/** Mede o tempo de cada execucao do algoritmo (camada mais interna: cache e demais decoradores ficam de fora). */
export class MetricasDecorator extends RecomendacaoDecorator {
  constructor(
    interno: RecomendacaoStrategy,
    private readonly registrar: (algoritmo: string, segundos: number) => void,
    private readonly relogio: () => number = () => performance.now()
  ) {
    super(interno);
  }

  recomendar(projeto: Projeto, profissionais: Profissional[]): Map<Papel, Profissional[]> {
    const inicio = this.relogio();
    try {
      return this.interno.recomendar(projeto, profissionais);
    } finally {
      this.registrar(nomeDaEstrategia(this.interno), (this.relogio() - inicio) / 1000);
    }
  }
}
