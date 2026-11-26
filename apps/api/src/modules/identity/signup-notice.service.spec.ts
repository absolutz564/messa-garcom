import { SignupNoticeService, montarAviso, type NovoCadastro } from './signup-notice.service';
import type { AppConfig } from '../../config/config';
import type { DbHandle } from '@messa/db';
import type { EmailService } from './email.service';

const cadastro: NovoCadastro = {
  tenantId: 'f1e2d3c4-0000-0000-0000-000000000000',
  restaurantName: 'Grelha & Brasa',
  adminName: 'Maria',
  email: 'maria@grelhaebrasa.com.br',
};

const aviso = (c: Partial<NovoCadastro> = {}, origem = 'afiliado parceiro-x') =>
  montarAviso(['eu@exemplo.com'], { ...cadastro, ...c }, origem, '18/11/2026 19:42:00', 'https://messa-garcom.com.br');

describe('aviso de cadastro novo (BR-21)', () => {
  it('o assunto nomeia o produto e o restaurante', () => {
    expect(aviso().subject).toBe('Novo cadastro no Messa: Grelha & Brasa');
  });

  it('o "&" do nome NÃO é escapado no assunto', () => {
    // Assunto de e-mail não é HTML. Escapar ali entregaria "Grelha &amp; Brasa"
    // na caixa de entrada.
    expect(aviso().subject).not.toContain('&amp;');
  });

  it('mas é escapado no corpo HTML', () => {
    expect(aviso().html).toContain('Grelha &amp; Brasa');
  });

  it('nome de restaurante com marcação não vira HTML na caixa de entrada', () => {
    // Conteúdo digitado por terceiro no cadastro público: chega ao e-mail de
    // quem opera a plataforma, e não pode trazer marcação junto.
    const html = aviso({ restaurantName: '<img src=x onerror=alert(1)>Bar' }).html;
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;Bar');
  });

  it('o nome do responsável também é escapado', () => {
    expect(aviso({ adminName: '<b>Zé</b>' }).html).toContain('&lt;b&gt;Zé&lt;/b&gt;');
  });

  it('o e-mail fica clicável, sem escapar o arroba à toa', () => {
    // `encodeURIComponent` transformaria o @ em %40: válido, mas estranho na
    // caixa de entrada. O schema do cadastro já garante formato de e-mail, e
    // `escapeHtml` basta para o valor não escapar do atributo.
    const html = aviso().html;
    expect(html).toContain('href="mailto:maria@grelhaebrasa.com.br"');
    expect(html).toContain('>maria@grelhaebrasa.com.br</a>');
  });

  it('traz origem, data de Brasília e o link da plataforma', () => {
    const { html, text } = aviso();
    expect(html).toContain('afiliado parceiro-x');
    expect(html).toContain('18/11/2026 19:42:00');
    expect(html).toContain('https://messa-garcom.com.br/platform');
    // A versão em texto puro carrega os mesmos dados, sem marcação.
    expect(text).toContain('Origem: afiliado parceiro-x');
    expect(text).toContain('https://messa-garcom.com.br/platform');
    expect(text).not.toContain('<');
  });

  it('barra sobrando na URL do site não vira barra dupla no link', () => {
    const html = montarAviso(['eu@exemplo.com'], cadastro, 'direto', 'agora', 'https://messa-garcom.com.br/').html;
    expect(html).toContain('https://messa-garcom.com.br/platform');
    expect(html).not.toContain('.br//platform');
  });

  it('o corpo cita o teste grátis com os dias que a regra define', () => {
    expect(aviso().html).toContain('teste grátis de 14 dias');
  });
});

describe('quem recebe o aviso (BR-21)', () => {
  /** Banco que devolve "sem atribuição": o que interessa aqui é o destinatário. */
  const db = { withPlatformTx: async () => [] } as unknown as DbHandle;

  function montar(SIGNUP_NOTIFY_EMAIL: string | undefined) {
    const enviados: Array<{ to: string | string[] }> = [];
    const email = { async send(msg: { to: string | string[] }) { enviados.push(msg); return true; } } as unknown as EmailService;
    const config = { SIGNUP_NOTIFY_EMAIL, WEB_PUBLIC_URL: 'https://messa-garcom.com.br' } as AppConfig;
    return { servico: new SignupNoticeService(db, config, email), enviados };
  }

  it('sem a variável, não envia nada', async () => {
    const { servico, enviados } = montar(undefined);
    await servico.notify(cadastro);
    expect(enviados).toHaveLength(0);
  });

  it('variável vazia ou só com vírgulas também não envia', async () => {
    for (const valor of ['', '   ', ',', ' , , ']) {
      const { servico, enviados } = montar(valor);
      await servico.notify(cadastro);
      expect(enviados).toHaveLength(0);
    }
  });

  it('vários endereços separados por vírgula, com espaços aparados', async () => {
    const { servico, enviados } = montar(' um@exemplo.com , dois@exemplo.com ');
    await servico.notify(cadastro);
    expect(enviados[0]!.to).toEqual(['um@exemplo.com', 'dois@exemplo.com']);
  });

  it('falha no provedor não propaga — o cadastro nunca cai por causa do aviso', async () => {
    const config = { SIGNUP_NOTIFY_EMAIL: 'eu@exemplo.com', WEB_PUBLIC_URL: 'https://x' } as AppConfig;
    const email = { send: async () => { throw new Error('Resend fora do ar'); } } as unknown as EmailService;
    await expect(new SignupNoticeService(db, config, email).notify(cadastro)).resolves.toBeUndefined();
  });

  it('banco indisponível para ler a origem também não propaga', async () => {
    const quebrado = { withPlatformTx: async () => { throw new Error('sem banco'); } } as unknown as DbHandle;
    const config = { SIGNUP_NOTIFY_EMAIL: 'eu@exemplo.com', WEB_PUBLIC_URL: 'https://x' } as AppConfig;
    const email = { send: async () => true } as unknown as EmailService;
    await expect(new SignupNoticeService(quebrado, config, email).notify(cadastro)).resolves.toBeUndefined();
  });
});
