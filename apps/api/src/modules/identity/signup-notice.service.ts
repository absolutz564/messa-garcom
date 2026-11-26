import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { schema, type DbHandle } from '@messa/db';
import { RULES } from '@messa/domain';
import { APP_CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../db/db.module';
import { MEDIUM_AFILIADO, SUBJECT } from '../acquisition/acquisition.service';
import { EmailService, escapeHtml } from './email.service';

export interface NovoCadastro {
  tenantId: string;
  restaurantName: string;
  adminName: string;
  email: string;
}

/**
 * Avisa quem opera a plataforma a cada restaurante novo (BR-21).
 *
 * Destinatários vêm de `SIGNUP_NOTIFY_EMAIL`. **Sem a variável, não envia nada**
 * — e o endereço nunca entra no repositório: é dado pessoal de quem opera, não
 * configuração de produto, e o repositório é lido por mais gente que a conta de
 * e-mail.
 *
 * Nunca lança. Quem chama dispara sem esperar: o cadastro de um cliente não
 * pode ficar mais lento, nem falhar, porque o provedor de e-mail está fora do
 * ar. Falha aqui vira linha de log e nada mais.
 */
@Injectable()
export class SignupNoticeService {
  private readonly log = new Logger(SignupNoticeService.name);

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly email: EmailService,
  ) {}

  /** Endereços configurados, já limpos. Vazio = aviso desligado. */
  private destinatarios(): string[] {
    return (this.config.SIGNUP_NOTIFY_EMAIL ?? '')
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean);
  }

  async notify(cadastro: NovoCadastro): Promise<void> {
    const to = this.destinatarios();
    if (to.length === 0) return;

    try {
      const origem = await this.origem(cadastro.tenantId);
      // Fuso de Brasília explícito: o servidor roda em UTC, e "chegou às 19h"
      // precisa bater com o relógio de quem lê o aviso.
      const quando = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      await this.email.send(montarAviso(to, cadastro, origem, quando, this.config.WEB_PUBLIC_URL));
    } catch (err) {
      this.log.warn(`falha ao avisar sobre o cadastro de ${cadastro.tenantId}: ${(err as Error).message}`);
    }
  }

  /**
   * Origem por **primeiro toque**, o mesmo critério do painel de afiliados
   * (BR-24). Usar último toque aqui mostraria um cadastro creditado a um
   * anúncio quando quem o apresentou foi um parceiro — e o aviso serviria para
   * agradecer a pessoa errada.
   */
  private async origem(tenantId: string): Promise<string> {
    const [a] = await this.db.withPlatformTx((tx) =>
      tx
        .select({
          channel: schema.origemAtribuicao.firstChannel,
          source: schema.origemAtribuicao.firstSource,
          medium: schema.origemAtribuicao.firstMedium,
          campaign: schema.origemAtribuicao.firstCampaign,
        })
        .from(schema.origemAtribuicao)
        .where(and(eq(schema.origemAtribuicao.subjectType, SUBJECT), eq(schema.origemAtribuicao.subjectId, tenantId)))
        .limit(1),
    );
    if (!a) return 'não registrada';
    if (a.medium === MEDIUM_AFILIADO && a.source) return `afiliado ${a.source}`;
    if (a.channel === 'direct') return 'direto (digitou o endereço ou chegou sem link marcado)';
    return [a.channel, a.source, a.campaign].filter(Boolean).join(' · ');
  }
}

/**
 * Monta o aviso. Separada do serviço para poder ser verificada sem banco nem
 * rede — é onde mora a escapagem, que é a parte que não pode errar.
 *
 * O **assunto não é escapado**: e-mail não interpreta HTML no assunto, e
 * escapar ali faria "Grelha & Brasa" chegar como "Grelha &amp; Brasa".
 */
export function montarAviso(
  to: string[],
  c: NovoCadastro,
  origem: string,
  quando: string,
  webUrl: string,
): { to: string[]; subject: string; html: string; text: string } {
  const linha = (rotulo: string, valor: string) =>
    `<tr><td style="padding:4px 16px 4px 0;color:#6b7280">${rotulo}</td><td style="padding:4px 0">${valor}</td></tr>`;
  const painel = `${webUrl.replace(/\/$/, '')}/platform`;

  const html = `<p>Um restaurante novo se cadastrou no Messa.</p>
<table style="border-collapse:collapse;font-size:14px">
${linha('Restaurante', `<strong>${escapeHtml(c.restaurantName)}</strong>`)}
${linha('Responsável', escapeHtml(c.adminName))}
${linha('E-mail', `<a href="mailto:${escapeHtml(c.email)}">${escapeHtml(c.email)}</a>`)}
${linha('Origem', escapeHtml(origem))}
${linha('Quando', escapeHtml(quando))}
</table>
<p>Ele começou o teste grátis de ${RULES.BILLING_TRIAL_DAYS} dias.</p>
<p><a href="${painel}">Ver na plataforma</a></p>`;

  const text = `Um restaurante novo se cadastrou no Messa.

Restaurante: ${c.restaurantName}
Responsável: ${c.adminName}
E-mail: ${c.email}
Origem: ${origem}
Quando: ${quando}

Ele começou o teste grátis de ${RULES.BILLING_TRIAL_DAYS} dias.
Ver na plataforma: ${painel}`;

  return { to, subject: `Novo cadastro no Messa: ${c.restaurantName}`, html, text };
}
