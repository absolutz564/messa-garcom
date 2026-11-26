/**
 * BR-21 — aviso por e-mail a cada restaurante novo.
 *
 * O que precisa ser verdade de ponta a ponta: o cadastro dispara o aviso para
 * quem `SIGNUP_NOTIFY_EMAIL` lista, com os dados certos, e **não espera** por
 * ele. O caso "sem a variável não envia nada" é verificado no teste de unidade
 * do serviço: `loadConfig` guarda a configuração em cache por processo, então
 * subir um segundo app aqui com outra variável não teria efeito — o teste
 * passaria pelo motivo errado.
 */
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import fastifyCookie from '@fastify/cookie';
import { classify, nomesDeCookie, serializarToque } from '@messa/origem';
import { AppModule } from '../src/app.module';
import { DomainErrorFilter } from '../src/common/filters/domain-error.filter';
import { EmailService, type EmailMessage } from '../src/modules/identity/email.service';

const run = Date.now().toString(36);
const PASSWORD = 'password123';

/** Guarda o que seria enviado, em vez de chamar o Resend. */
class EmailEspiao {
  enviados: EmailMessage[] = [];
  get enabled() {
    return true;
  }
  async send(msg: EmailMessage): Promise<boolean> {
    this.enviados.push(msg);
    return true;
  }
  /** O aviso é disparado sem await; espera curta até ele chegar. */
  async esperar(assuntoContem: string, ms = 5000): Promise<EmailMessage | undefined> {
    const limite = Date.now() + ms;
    while (Date.now() < limite) {
      const achado = this.enviados.find((m) => m.subject.includes(assuntoContem));
      if (achado) return achado;
      await new Promise((r) => setTimeout(r, 50));
    }
    return undefined;
  }
}

async function subirApp(notifyEmail: string, espiao: EmailEspiao) {
  process.env.SIGNUP_NOTIFY_EMAIL = notifyEmail;

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(EmailService)
    .useValue(espiao)
    .compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  app.useGlobalFilters(new DomainErrorFilter());
  await app.register(fastifyCookie as never, { secret: process.env.COOKIE_SECRET });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

const cadastrar = (app: NestFastifyApplication, nome: string, email: string, cookie?: string) =>
  app.inject({
    method: 'POST',
    url: '/auth/signup',
    payload: { restaurantName: nome, adminName: 'Dona Maria', email, password: PASSWORD, acceptedPrivacy: true },
    ...(cookie ? { headers: { cookie } } : {}),
  });

describe('aviso de cadastro novo (e2e)', () => {
  const originalEnv = process.env.SIGNUP_NOTIFY_EMAIL;

  afterAll(() => {
    if (originalEnv === undefined) delete process.env.SIGNUP_NOTIFY_EMAIL;
    else process.env.SIGNUP_NOTIFY_EMAIL = originalEnv;
  });

  describe('com destinatários configurados', () => {
    let app: NestFastifyApplication;
    const espiao = new EmailEspiao();

    beforeAll(async () => {
      // Dois endereços e espaços sobrando: é como alguém digita numa variável.
      app = await subirApp(' um@exemplo.com , dois@exemplo.com ', espiao);
    });
    afterAll(async () => {
      await app.close();
    });

    it('o cadastro responde sem esperar o e-mail, e o aviso chega depois', async () => {
      const nome = `Grelha & Brasa ${run}`;
      const res = await cadastrar(app, nome, `aviso-${run}@test.local`);
      expect(res.statusCode).toBe(201);

      const aviso = await espiao.esperar(nome);
      expect(aviso).toBeDefined();
      expect(aviso!.subject).toBe(`Novo cadastro no Messa: ${nome}`);
      expect(aviso!.to).toEqual(['um@exemplo.com', 'dois@exemplo.com']);
    });

    it('o corpo traz os dados do cadastro, com o que a pessoa digitou escapado', async () => {
      const nome = `Bar <script> ${run}`;
      const email = `escapa-${run}@test.local`;
      await cadastrar(app, nome, email);

      const aviso = await espiao.esperar('Bar ');
      expect(aviso).toBeDefined();
      expect(aviso!.html).toContain('&lt;script&gt;');
      expect(aviso!.html).not.toContain('<script>');
      expect(aviso!.html).toContain(email);
      expect(aviso!.html).toContain('/platform');
    });

    it('cadastro vindo de afiliado traz a origem por primeiro toque', async () => {
      const codigo = `parceiro-${run}`;
      const toque = classify({
        url: `https://messa-garcom.com.br/?utm_source=${codigo}&utm_medium=referral&utm_campaign=indicacao`,
        referrer: null,
      });
      const nomes = nomesDeCookie('og');
      const cookie = `${nomes.primeiro}=${serializarToque(toque!)}; ${nomes.ultimo}=${serializarToque(toque!)}`;

      const nome = `Bar Indicado ${run}`;
      await cadastrar(app, nome, `indicado-${run}@test.local`, cookie);

      const aviso = await espiao.esperar(nome);
      expect(aviso!.html).toContain(`afiliado ${codigo}`);
    });

    it('cadastro sem link marcado aparece como direto, não como falha', async () => {
      const nome = `Bar Direto ${run}`;
      await cadastrar(app, nome, `direto-${run}@test.local`);
      const aviso = await espiao.esperar(nome);
      expect(aviso!.html).toContain('direto');
    });
  });
});
