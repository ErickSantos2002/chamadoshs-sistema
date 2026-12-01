import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  MemoryRouter,
  useLocation,
  useNavigate,
  useNavigationType,
  type NavigateFunction,
} from 'react-router-dom';
import axios from 'axios';
import api from './services/api';
import {
  authService,
  categoriasService,
  chamadosService,
  usuariosService,
} from './services/chamadoshsapi';
import { AuthProvider } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { ChamadosProvider } from './context/ChamadosContext';
import App from './App';
import type { Categoria, Chamado, Usuario, UsuarioLogado } from './types/api';

/**
 * A navegação do aplicativo, de ponta a ponta, com o roteador de verdade.
 *
 * Existe para ser a régua da troca do React Router (SEC-DEP-01, D3): foi
 * escrito e aprovado na linha 6, e o que ele afirma é o comportamento que a
 * linha nova tem de manter. Antes dele, nenhum teste montava `router.tsx`,
 * `Login.tsx` ou `NotFound.tsx`, e a saída pelo `Topbar` não era seguida até a
 * tela de login.
 *
 * ── O que é de verdade e o que é simulado ────────────────────────────
 *
 * De verdade: o `App`, as rotas de `router.tsx` (com o `lazy` e o `Suspense`
 * delas), o `ProtectedRoute`, o `Login`, o `NotFound`, o `Bloqueio`, a casca
 * (`AppLayout`, `Sidebar`, `Topbar`) e os três provedores, na mesma ordem do
 * `main.tsx`. O `react-router-dom` NÃO é simulado: só o `BrowserRouter` dá
 * lugar ao `MemoryRouter`, para o endereço inicial ser escolhido pelo teste.
 *
 * Simulado: a rede (`api`, o `/auth/me`, a sonda de saúde do login) e as sete
 * páginas de dentro, que viram um título. Elas têm testes próprios, e montar o
 * painel inteiro aqui só acrescentaria gráfico e requisição a um teste que
 * pergunta outra coisa — para onde a pessoa foi levada. Continuam chegando
 * pelo `import()` do `lazy`, então a espera do `Suspense` é exercitada.
 *
 * O que fica de fora, e por quê: o `BrowserRouter` e o histórico real do
 * navegador, e o `window.location.href = '/login'` do interceptor, que
 * recarrega a página — o jsdom não navega entre documentos. Os dois são da
 * homologação em navegador. Contas fictícias.
 */

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

/** Quais páginas já foram baixadas pelo `lazy` neste arquivo. */
const baixadas = vi.hoisted(() => new Set<string>());

/**
 * A página de auditoria só termina de baixar quando o teste abre este portão.
 * É o que deixa olhar, sem corrida, o que aparece ENQUANTO ela não chegou.
 */
const portaoDaAuditoria = vi.hoisted(() => {
  let abrir!: () => void;
  const aberto = new Promise<void>((r) => {
    abrir = r;
  });
  return { aberto, abrir };
});

vi.mock('react-hot-toast', () => ({
  default: { error: vi.fn(), success: vi.fn() },
  Toaster: () => null,
}));

vi.mock('./pages/Dashboard', () => {
  baixadas.add('painel');
  return { default: () => <h1>página: painel</h1> };
});
vi.mock('./pages/Chamados', () => {
  baixadas.add('chamados');
  return { default: () => <h1>página: chamados</h1> };
});
vi.mock('./pages/NovoChamado', () => {
  baixadas.add('novo chamado');
  return { default: () => <h1>página: novo chamado</h1> };
});
vi.mock('./pages/ChamadoDetalhes', async () => {
  baixadas.add('chamado');
  const { useParams } = await import('react-router-dom');
  return {
    default: () => {
      const { id } = useParams();
      return <h1>página: chamado {id}</h1>;
    },
  };
});
vi.mock('./pages/CadastrosBasicos', () => {
  baixadas.add('cadastros');
  return { default: () => <h1>página: cadastros</h1> };
});
vi.mock('./pages/TarefasRecorrentes', () => {
  baixadas.add('tarefas recorrentes');
  return { default: () => <h1>página: tarefas recorrentes</h1> };
});
vi.mock('./pages/Auditoria', async () => {
  await portaoDaAuditoria.aberto;
  baixadas.add('auditoria');
  return { default: () => <h1>página: auditoria</h1> };
});

/** Onde o roteador está, e como chegou lá. Lido de dentro, como um componente qualquer. */
let onde = { caminho: '', tipo: '' };
let navegar: NavigateFunction;
const Sonda: React.FC = () => {
  const local = useLocation();
  onde = { caminho: local.pathname + local.search, tipo: useNavigationType() };
  navegar = useNavigate();
  return null;
};

const me = (extra: Partial<UsuarioLogado> = {}): UsuarioLogado =>
  ({
    id: 10,
    nome: 'tecnico.ti.ficticio',
    setor_id: 1,
    role_id: 2,
    ativo: true,
    integra_equipe_ti: true,
    ...extra,
  }) as UsuarioLogado;

const TECNICO_TI = me();
const USUARIO_COMUM = me({ id: 30, nome: 'usuario.ficticio', role_id: 3, setor_id: 7, integra_equipe_ti: false });

const RECUSA_401 = { response: { status: 401, data: { detail: 'Credenciais inválidas' } } };
const SERVIDOR = { response: { status: 500, data: { detail: 'Erro interno' } } };

let host: HTMLDivElement;
let root: Root;
let pedirMe: MockInstance<typeof authService.me>;
let enviarPost: MockInstance<typeof api.post>;
let errosNoConsole: MockInstance<typeof console.error>;

/** Uma sessão já guardada no navegador, como a de quem reabre a aba. */
const comSessao = (conta: UsuarioLogado = TECNICO_TI) => {
  localStorage.setItem('token', `token-de-${conta.id}`);
  localStorage.setItem(
    'user',
    JSON.stringify({ id: conta.id, nome: conta.nome, role: conta.role_id === 3 ? 'Usuario' : 'Tecnico' })
  );
  pedirMe.mockResolvedValue(conta);
};

/** O `/auth/login` aceita, e devolve o token desta conta. */
const loginAceita = (conta: UsuarioLogado = TECNICO_TI) => {
  enviarPost.mockImplementation(async (url: string) => {
    if (url !== '/auth/login') throw new Error(`rede bloqueada no teste: post ${url}`);
    return {
      data: {
        access_token: `token-de-${conta.id}`,
        token_type: 'bearer',
        user_id: conta.id,
        nome: conta.nome,
        role: 'Tecnico',
      },
    };
  });
  pedirMe.mockResolvedValue(conta);
};

const montar = async (entradas: string[], indice = entradas.length - 1) => {
  await act(async () => {
    root.render(
      <ThemeProvider>
        <AuthProvider>
          <ChamadosProvider>
            {/* `useTransitions={false}`: a mesma configuração do `BrowserRouter` em `main.tsx`. */}
            <MemoryRouter initialEntries={entradas} initialIndex={indice} useTransitions={false}>
              <Sonda />
              <App />
            </MemoryRouter>
          </ChamadosProvider>
        </AuthProvider>
      </ThemeProvider>
    );
  });
};

const texto = () => document.body.textContent ?? '';

/**
 * Visível de verdade. O React não desmonta o que está atrás de um `Suspense`
 * em espera: esconde com `display: none`. Para quem olha a tela aquilo saiu,
 * e o `textContent` continuaria dizendo que não.
 */
const visivel = (el: Element) => {
  for (let no: Element | null = el; no; no = no.parentElement) {
    if ((no as HTMLElement).style?.display === 'none') return false;
  }
  return true;
};
const titulos = () =>
  Array.from(document.querySelectorAll('h1')).filter(
    (h) => (h.textContent ?? '').startsWith('página: ') && visivel(h)
  );
const pagina = (nome: string) => titulos().some((h) => h.textContent === `página: ${nome}`);
const algumaPagina = () => titulos().length > 0;
const formularioDeLogin = () =>
  document.querySelector('form input#username') !== null &&
  document.querySelector('form input#password') !== null;
const casca = () => document.querySelector('nav a[href="/dashboard"]') !== null;

/** Uma volta do laço de eventos, dentro do `act`. */
const volta = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });

/** Espera a condição, como um `waitFor`: tenta de novo a cada volta, e falha dizendo onde parou. */
const aguardar = async (condicao: () => boolean, oQue: string) => {
  for (let i = 0; i < 300 && !condicao(); i += 1) await volta();
  expect(condicao(), `não aconteceu: ${oQue} — parou em ${onde.caminho}: ${texto().slice(0, 160)}`).toBe(
    true
  );
};

/** Dá tempo para um redirecionamento a mais acontecer, se fosse acontecer. */
const assentar = async () => {
  for (let i = 0; i < 6; i += 1) await volta();
};

const ir = async (destino: string | number) => {
  await act(async () => {
    if (typeof destino === 'number') navegar(destino);
    else navegar(destino);
  });
};

const clicar = async (alvo: Element | null | undefined, oQue: string) => {
  expect(alvo, `não apareceu: ${oQue}`).toBeTruthy();
  await act(async () => {
    alvo!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
  });
};

const botao = (rotulo: string) =>
  Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === rotulo);

const digitar = async (id: string, valor: string) => {
  const campo = document.getElementById(id) as HTMLInputElement | null;
  expect(campo, `campo #${id} não apareceu`).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(campo, valor);
    campo!.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const entrar = async (usuario: string, senha: string) => {
  await digitar('username', usuario);
  await digitar('password', senha);
  await act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
};

const adiado = <T,>() => {
  let resolver!: (v: T) => void;
  let rejeitar!: (e: unknown) => void;
  const promessa = new Promise<T>((r, j) => {
    resolver = r;
    rejeitar = j;
  });
  return { promessa, resolver, rejeitar };
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  for (const verbo of ['get', 'put', 'patch', 'delete'] as const) {
    vi.spyOn(api, verbo).mockRejectedValue(new Error(`rede bloqueada no teste: ${verbo}`));
  }
  enviarPost = vi.spyOn(api, 'post').mockRejectedValue(new Error('rede bloqueada no teste: post'));
  // A sonda de saúde da tela de login fala com o `axios` direto, sem o `api`.
  vi.spyOn(axios, 'get').mockResolvedValue({ status: 200 });
  pedirMe = vi.spyOn(authService, 'me').mockRejectedValue(RECUSA_401);
  vi.spyOn(usuariosService, 'buscar').mockImplementation(
    async (id) => ({ id, conta_de_servico: false }) as Usuario
  );
  // O que o `ChamadosProvider` pede ao montar com sessão: listas vazias, em vez
  // de um erro de rede que ele registraria no console a cada teste.
  vi.spyOn(categoriasService, 'listar').mockResolvedValue([] as Categoria[]);
  vi.spyOn(usuariosService, 'listar').mockResolvedValue([] as Usuario[]);
  vi.spyOn(chamadosService, 'listar').mockResolvedValue([] as Chamado[]);
  vi.spyOn(chamadosService, 'listarTodos').mockResolvedValue([] as Chamado[]);
  // Só observa: o que for escrito continua aparecendo. Nenhum destes fluxos
  // deve registrar erro, e o `afterEach` cobra isso — um aviso do React sobre
  // `act` ou um erro de tela engolido reprovam o teste em vez de passarem batido.
  errosNoConsole = vi.spyOn(console, 'error');
  onde = { caminho: '', tipo: '' };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  const erros = errosNoConsole.mock.calls.map((chamada) => String(chamada[0]));
  vi.restoreAllMocks();
  expect(erros, 'erro inesperado no console durante o teste').toEqual([]);
  localStorage.clear();
  sessionStorage.clear();
});

describe('sem sessão: toda rota protegida leva ao login', () => {
  it.each(['/dashboard', '/chamados', '/chamados/novo', '/chamados/42', '/cadastros', '/tarefas-recorrentes', '/auditoria'])(
    '%s',
    async (caminho) => {
      await montar([caminho]);
      await aguardar(formularioDeLogin, 'a tela de login');

      expect(onde.caminho).toBe('/login');
      // `replace`: o endereço protegido não fica no histórico atrás do login.
      expect(onde.tipo).toBe('REPLACE');
      expect(algumaPagina()).toBe(false);
      // A tela de login é a única sem a casca.
      expect(casca()).toBe(false);
    }
  );

  it('a raiz leva ao login, passando pelo painel', async () => {
    await montar(['/']);
    await aguardar(formularioDeLogin, 'a tela de login');

    expect(onde.caminho).toBe('/login');
    expect(algumaPagina()).toBe(false);
  });
});

describe('com sessão: cada endereço abre a sua página', () => {
  it.each([
    ['/dashboard', 'painel'],
    ['/chamados', 'chamados'],
    ['/chamados/novo', 'novo chamado'],
    ['/chamados/42', 'chamado 42'],
  ])('%s abre "%s", dentro da casca', async (caminho, nome) => {
    comSessao(USUARIO_COMUM);
    await montar([caminho]);
    await aguardar(() => pagina(nome), `a página ${nome}`);

    expect(onde.caminho).toBe(caminho);
    expect(casca()).toBe(true);
    expect(formularioDeLogin()).toBe(false);
  });

  it('a raiz leva ao painel', async () => {
    comSessao();
    await montar(['/']);
    await aguardar(() => pagina('painel'), 'o painel');

    expect(onde.caminho).toBe('/dashboard');
  });

  it('o menu lateral navega, e marca o item da página atual', async () => {
    comSessao();
    await montar(['/chamados']);
    await aguardar(() => pagina('chamados'), 'a página de chamados');

    const item = (href: string) => document.querySelector(`nav a[href="${href}"][aria-current="page"]`);
    expect(item('/chamados')).toBeTruthy();

    await clicar(
      Array.from(document.querySelectorAll('nav a[href="/dashboard"]')).pop(),
      'o item Dashboard do menu'
    );
    await aguardar(() => pagina('painel'), 'o painel');

    expect(onde.caminho).toBe('/dashboard');
    expect(onde.tipo).toBe('PUSH');
    expect(pagina('chamados')).toBe(false);
    expect(item('/chamados')).toBeNull();
  });

  it('voltar e avançar no histórico refazem o caminho', async () => {
    comSessao();
    await montar(['/chamados']);
    await aguardar(() => pagina('chamados'), 'a página de chamados');

    await ir('/chamados/7');
    await aguardar(() => pagina('chamado 7'), 'o chamado 7');

    await ir(-1);
    await aguardar(() => pagina('chamados'), 'a volta para a lista');
    expect(onde).toEqual({ caminho: '/chamados', tipo: 'POP' });

    await ir(1);
    await aguardar(() => pagina('chamado 7'), 'o avanço para o chamado 7');
    expect(onde).toEqual({ caminho: '/chamados/7', tipo: 'POP' });
  });
});

describe('área administrativa', () => {
  const AREAS: Array<[string, string, string]> = [
    ['/cadastros', 'cadastros', 'Cadastros'],
    ['/tarefas-recorrentes', 'tarefas recorrentes', 'Tarefas Recorrentes'],
  ];

  it.each(AREAS)('%s abre para quem administra', async (caminho, nome) => {
    comSessao(TECNICO_TI);
    await montar([caminho]);
    await aguardar(() => pagina(nome), `a página ${nome}`);

    expect(onde.caminho).toBe(caminho);
  });

  it.each([...AREAS, ['/auditoria', 'auditoria', 'Auditoria'] as [string, string, string]])(
    '%s sem permissão: explica o bloqueio no próprio endereço, sem montar a página',
    async (caminho, nome, area) => {
      comSessao(USUARIO_COMUM);
      await montar([caminho]);
      await aguardar(() => texto().includes('não faz parte do seu acesso'), 'a tela de bloqueio');

      expect(texto()).toContain(`${area} é para administradores e a equipe da TI`);
      expect(pagina(nome)).toBe(false);
      // Não redireciona: quem digitou o endereço fica sabendo por que não entrou.
      expect(onde.caminho).toBe(caminho);
      expect(formularioDeLogin()).toBe(false);
    }
  );

  it('enquanto o `/auth/me` não responde: espera, sem página, sem bloqueio e sem ir ao login', async () => {
    comSessao(TECNICO_TI);
    const resposta = adiado<UsuarioLogado>();
    pedirMe.mockReturnValue(resposta.promessa);

    await montar(['/cadastros']);
    await aguardar(() => texto().includes('Confirmando suas permissões'), 'a espera da confirmação');
    await assentar();

    expect(onde.caminho).toBe('/cadastros');
    expect(pagina('cadastros')).toBe(false);
    expect(texto()).not.toContain('não faz parte do seu acesso');
    expect(formularioDeLogin()).toBe(false);

    await act(async () => resposta.resolver(TECNICO_TI));
    await aguardar(() => pagina('cadastros'), 'a página de cadastros');
    expect(onde.caminho).toBe('/cadastros');
  });

  it('o `/auth/me` falha por erro do servidor: fica no endereço, oferece nova tentativa, e ela abre a página', async () => {
    comSessao(TECNICO_TI);
    pedirMe.mockRejectedValueOnce(SERVIDOR);

    await montar(['/cadastros']);
    await aguardar(() => botao('Tentar de novo') !== undefined, 'o botão de nova tentativa');

    expect(onde.caminho).toBe('/cadastros');
    expect(pagina('cadastros')).toBe(false);
    expect(formularioDeLogin()).toBe(false);

    await clicar(botao('Tentar de novo'), 'o botão de nova tentativa');
    await aguardar(() => pagina('cadastros'), 'a página de cadastros');
  });

  it('fora da área administrativa, a página abre com a sessão guardada, antes de o `/auth/me` responder', async () => {
    comSessao(USUARIO_COMUM);
    pedirMe.mockReturnValue(adiado<UsuarioLogado>().promessa);

    await montar(['/chamados']);
    await aguardar(() => pagina('chamados'), 'a página de chamados');

    expect(onde.caminho).toBe('/chamados');
    expect(formularioDeLogin()).toBe(false);
  });
});

describe('página carregada sob demanda', () => {
  /**
   * O que a pessoa vê ENTRE duas telas, quando a de destino ainda não foi
   * baixada. Na linha 6 a troca é imediata: a tela anterior sai e entra o
   * "Carregando..." do `Suspense`, com o endereço já no destino.
   *
   * É o ponto que a linha 7 pode mudar (as navegações passam a ser transições
   * do React, e uma transição segura a tela anterior). Se esta afirmação
   * falhar depois da troca, o que mudou foi isto — e a decisão sobre aceitar
   * é de quem conduz, não do teste.
   *
   * `/auditoria` é reservada a este teste: nenhum outro deste arquivo abre a
   * página, e a primeira linha confere que ela ainda não foi baixada.
   */
  it('ao navegar para uma página ainda não baixada: sai a anterior, aparece "Carregando...", depois a página', async () => {
    expect(baixadas.has('auditoria'), 'a página de auditoria já tinha sido baixada').toBe(false);

    comSessao(TECNICO_TI);
    await montar(['/chamados']);
    await aguardar(() => pagina('chamados'), 'a página de chamados');

    await ir('/auditoria');
    await assentar();

    // A página ainda não chegou — o portão está fechado.
    expect(baixadas.has('auditoria')).toBe(false);
    expect(onde.caminho).toBe('/auditoria');
    expect(pagina('chamados')).toBe(false);
    expect(algumaPagina()).toBe(false);
    expect(texto()).toContain('Carregando...');
    // A casca não some enquanto a página chega.
    expect(casca()).toBe(true);

    await act(async () => portaoDaAuditoria.abrir());
    await aguardar(() => pagina('auditoria'), 'a página de auditoria');
    expect(texto()).not.toContain('Carregando...');
    expect(pagina('chamados')).toBe(false);
  });
});

describe('endereço que não existe', () => {
  it('com sessão: mostra o 404 no próprio endereço', async () => {
    comSessao();
    await montar(['/nao-existe']);
    await aguardar(() => texto().includes('Página não encontrada.'), 'o 404');
    await assentar();

    expect(onde.caminho).toBe('/nao-existe');
    expect(texto()).toContain('404');
    expect(algumaPagina()).toBe(false);
  });

  it('caminho de vários níveis também cai no 404, sem virar chamado', async () => {
    comSessao();
    await montar(['/chamados/42/anexos']);
    await aguardar(() => texto().includes('Página não encontrada.'), 'o 404');

    expect(onde.caminho).toBe('/chamados/42/anexos');
    expect(algumaPagina()).toBe(false);
  });

  it('o link do 404 leva ao painel', async () => {
    comSessao();
    await montar(['/nao-existe']);
    await aguardar(() => texto().includes('Página não encontrada.'), 'o 404');

    const link = Array.from(document.querySelectorAll('a')).find(
      (a) => a.textContent?.trim() === 'Voltar ao Dashboard'
    );
    expect(link?.getAttribute('href')).toBe('/dashboard');

    await clicar(link, 'o link de volta ao painel');
    await aguardar(() => pagina('painel'), 'o painel');

    expect(onde).toEqual({ caminho: '/dashboard', tipo: 'PUSH' });
    expect(texto()).not.toContain('Página não encontrada.');
  });

  it('sem sessão: o 404 aparece sem redirecionar, e o link dele termina no login, sem laço', async () => {
    await montar(['/nao-existe']);
    await aguardar(() => texto().includes('Página não encontrada.'), 'o 404');
    await assentar();
    expect(onde.caminho).toBe('/nao-existe');

    await clicar(
      Array.from(document.querySelectorAll('a')).find((a) => a.textContent?.trim() === 'Voltar ao Dashboard'),
      'o link de volta ao painel'
    );
    await aguardar(formularioDeLogin, 'a tela de login');
    await assentar();

    expect(onde.caminho).toBe('/login');
    expect(algumaPagina()).toBe(false);
  });
});

describe('login', () => {
  it('mostra o formulário, sem a casca', async () => {
    await montar(['/login']);
    await aguardar(formularioDeLogin, 'a tela de login');

    expect(onde.caminho).toBe('/login');
    expect(botao('Entrar')).toBeTruthy();
    expect((document.getElementById('password') as HTMLInputElement).type).toBe('password');
    expect(casca()).toBe(false);
  });

  it('entrar leva ao painel, e voltar no histórico não devolve a tela de login', async () => {
    loginAceita(TECNICO_TI);
    await montar(['/nao-existe', '/login']);
    await aguardar(formularioDeLogin, 'a tela de login');

    await entrar('tecnico.ti.ficticio', 'senha-ficticia');
    await aguardar(() => pagina('painel'), 'o painel');

    expect(enviarPost).toHaveBeenCalledWith('/auth/login', {
      nome: 'tecnico.ti.ficticio',
      senha: 'senha-ficticia',
    });
    expect(onde).toEqual({ caminho: '/dashboard', tipo: 'REPLACE' });
    expect(localStorage.getItem('token')).toBe('token-de-10');
    expect(formularioDeLogin()).toBe(false);
    expect(casca()).toBe(true);

    // O painel SUBSTITUIU o login no histórico: voltar cai no endereço de antes.
    await ir(-1);
    await aguardar(() => texto().includes('Página não encontrada.'), 'o endereço anterior ao login');
    expect(onde.caminho).toBe('/nao-existe');
    expect(formularioDeLogin()).toBe(false);
  });

  it('credencial recusada: diz o motivo, fica no login e não libera rota protegida', async () => {
    enviarPost.mockRejectedValue(RECUSA_401);
    await montar(['/login']);
    await aguardar(formularioDeLogin, 'a tela de login');

    await entrar('tecnico.ti.ficticio', 'senha-errada');
    await aguardar(() => texto().includes('Usuário ou senha incorretos.'), 'a mensagem de recusa');

    expect(onde.caminho).toBe('/login');
    expect(localStorage.getItem('token')).toBeNull();
    expect(algumaPagina()).toBe(false);

    await ir('/chamados');
    await aguardar(formularioDeLogin, 'a volta ao login');
    await assentar();

    expect(onde.caminho).toBe('/login');
    expect(algumaPagina()).toBe(false);
  });

  it('quem já tem sessão e abre `/login` é levado ao painel', async () => {
    comSessao();
    await montar(['/login']);
    await aguardar(() => pagina('painel'), 'o painel');

    expect(onde).toEqual({ caminho: '/dashboard', tipo: 'REPLACE' });
    expect(formularioDeLogin()).toBe(false);
  });
});

describe('sair', () => {
  const sairPeloMenu = async () => {
    await clicar(
      document.querySelector('button[aria-label^="Menu do usuário"]'),
      'o botão do menu do usuário'
    );
    await clicar(botao('Sair'), 'a opção Sair');
  };

  it('pelo menu do topo: encerra a sessão e termina na tela de login, sem nada da área interna', async () => {
    comSessao();
    await montar(['/chamados']);
    await aguardar(() => pagina('chamados'), 'a página de chamados');

    await sairPeloMenu();
    await aguardar(formularioDeLogin, 'a tela de login');
    await assentar();

    expect(onde.caminho).toBe('/login');
    expect(localStorage.getItem('token')).toBeNull();
    expect(localStorage.getItem('user')).toBeNull();
    expect(algumaPagina()).toBe(false);
    expect(casca()).toBe(false);
    expect(texto()).not.toContain('tecnico.ti.ficticio');
  });

  it('depois de sair, endereço protegido e botão de voltar terminam no login', async () => {
    comSessao();
    await montar(['/dashboard', '/chamados']);
    await aguardar(() => pagina('chamados'), 'a página de chamados');

    await sairPeloMenu();
    await aguardar(formularioDeLogin, 'a tela de login');

    await ir('/cadastros');
    await aguardar(formularioDeLogin, 'a volta ao login');
    await assentar();
    expect(onde.caminho).toBe('/login');
    expect(algumaPagina()).toBe(false);

    // Voltar no histórico passa por endereços protegidos; nenhum deles abre.
    for (let passo = 0; passo < 3; passo += 1) {
      await ir(-1);
      await assentar();
      expect(algumaPagina(), `página interna visível ao voltar (${onde.caminho})`).toBe(false);
      expect(onde.caminho).toBe('/login');
    }
  });

  it('sair a partir de uma área administrativa também termina no login', async () => {
    comSessao(TECNICO_TI);
    await montar(['/cadastros']);
    await aguardar(() => pagina('cadastros'), 'a página de cadastros');

    await sairPeloMenu();
    await aguardar(formularioDeLogin, 'a tela de login');
    await assentar();

    expect(onde.caminho).toBe('/login');
    expect(algumaPagina()).toBe(false);
    expect(texto()).not.toContain('não faz parte do seu acesso');
  });
});

describe('sessão guardada que a API não aceita mais', () => {
  /**
   * O `/auth/me` da abertura responde 401. Quem reage aqui é o `AuthContext`
   * (a sessão acaba, e a rota protegida redireciona pelo roteador) — não o
   * `window.location.href` do interceptor, que tem teste próprio em
   * `services/api.test.ts` e não é seguível no jsdom.
   */
  it.each(['/chamados', '/cadastros'])('%s: a sessão acaba e a pessoa vai ao login', async (caminho) => {
    comSessao();
    pedirMe.mockRejectedValue(RECUSA_401);

    await montar([caminho]);
    await aguardar(formularioDeLogin, 'a tela de login');
    await assentar();

    expect(onde.caminho).toBe('/login');
    expect(algumaPagina()).toBe(false);
    expect(casca()).toBe(false);
  });
});
