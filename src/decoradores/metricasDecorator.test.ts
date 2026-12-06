import { ArmazemCache } from "./ArmazemCache";
import { MetricasDecorator } from "./MetricasDecorator";
import type { RecomendacaoStrategy } from "../strategies/RecomendacaoStrategy";

class AlgoritmoFalso implements RecomendacaoStrategy {
  constructor(private readonly falha = false) {}
  recomendar() {
    if (this.falha) throw new Error("quebrou");
    return new Map();
  }
}

describe("MetricasDecorator", () => {
  it("registra o nome do algoritmo e a duracao em segundos", () => {
    const registrar = jest.fn();
    const tempos = [1000, 1250];
    new MetricasDecorator(new AlgoritmoFalso(), registrar, () => tempos.shift()!).recomendar({} as never, []);
    expect(registrar).toHaveBeenCalledWith("AlgoritmoFalso", 0.25);
  });

  it("registra tambem quando o algoritmo falha, e repassa o erro", () => {
    const registrar = jest.fn();
    expect(() => new MetricasDecorator(new AlgoritmoFalso(true), registrar).recomendar({} as never, [])).toThrow("quebrou");
    expect(registrar).toHaveBeenCalledWith("AlgoritmoFalso", expect.any(Number));
  });
});

describe("ArmazemCache: observador de consultas", () => {
  it("avisa acerto, falha e expiracao (expirado conta como falha)", () => {
    let agora = 0;
    const avisos: boolean[] = [];
    const armazem = new ArmazemCache<number>(100, 10, () => agora, (acerto) => avisos.push(acerto));
    armazem.obter("a");
    armazem.guardar("a", 1);
    armazem.obter("a");
    agora = 200;
    armazem.obter("a");
    expect(avisos).toEqual([false, true, false]);
    expect(armazem.tamanho).toBe(0);
  });
});
