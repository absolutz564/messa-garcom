import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../config/config';

export interface EmailMessage {
  /** Um endereço, ou vários quando o mesmo aviso vai para mais de uma pessoa. */
  to: string | string[];
  subject: string;
  html: string;
  text: string;
}

/**
 * Port de e-mail (RNF-13). Provedor: Resend via REST (sem SDK).
 * Sem RESEND_API_KEY (dev/teste) apenas loga — o link de convite continua visível na tela.
 */
@Injectable()
export class EmailService {
  private readonly log = new Logger(EmailService.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  get enabled(): boolean {
    return Boolean(this.config.RESEND_API_KEY);
  }

  async send(msg: EmailMessage): Promise<boolean> {
    if (!this.enabled) {
      this.log.log(`[email desativado] para ${[msg.to].flat().join(', ')}: ${msg.subject}`);
      return false;
    }
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${this.config.RESEND_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: this.config.EMAIL_FROM, to: Array.isArray(msg.to) ? msg.to : [msg.to], subject: msg.subject, html: msg.html, text: msg.text }),
        // Sem teto, um provedor lento segura a requisição que disparou o envio.
        // Dez segundos é folga de sobra para um POST de e-mail.
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        this.log.error(`Resend ${res.status}: ${await res.text()}`);
        return false;
      }
      return true;
    } catch (err) {
      this.log.error(err);
      return false;
    }
  }

  /** BR-22 — link de redefinição. Não diz nada sobre contas: quem não pediu, ignora. */
  passwordResetEmail(to: string, name: string, url: string, ttlHours: number): EmailMessage {
    const text = `Olá, ${name}!\n\nRecebemos um pedido para redefinir sua senha do Messa.\n\nDefina uma nova senha (link válido por ${ttlHours} hora(s)):\n${url}\n\nSe não foi você que pediu, ignore este e-mail — sua senha atual continua valendo.`;
    const html = `<p>Olá, ${escapeHtml(name)}!</p><p>Recebemos um pedido para redefinir sua senha do Messa.</p><p><a href="${url}" style="display:inline-block;padding:12px 20px;background:#e11d48;color:#fff;border-radius:8px;text-decoration:none">Definir nova senha</a></p><p style="color:#666;font-size:12px">Link válido por ${ttlHours} hora(s). Se não foi você que pediu, ignore este e-mail — sua senha atual continua valendo.</p>`;
    return { to, subject: 'Redefinir sua senha — Messa', html, text };
  }

  inviteEmail(to: string, name: string, tenantName: string, role: string, url: string): EmailMessage {
    const roleLabel = { admin: 'administrador', operator: 'operador/caixa', waiter: 'garçom' }[role] ?? role;
    const text = `Olá, ${name}!\n\nVocê foi convidado(a) para a equipe de ${tenantName} no Messa como ${roleLabel}.\n\nAtive seu acesso (link válido por 7 dias):\n${url}\n\nSe você não esperava este convite, ignore este e-mail.`;
    const html = `<p>Olá, ${escapeHtml(name)}!</p><p>Você foi convidado(a) para a equipe de <strong>${escapeHtml(tenantName)}</strong> no Messa como <strong>${roleLabel}</strong>.</p><p><a href="${url}" style="display:inline-block;padding:12px 20px;background:#e11d48;color:#fff;border-radius:8px;text-decoration:none">Ativar meu acesso</a></p><p style="color:#666;font-size:12px">Link válido por 7 dias. Se você não esperava este convite, ignore este e-mail.</p>`;
    return { to, subject: `Convite para a equipe de ${tenantName} — Messa`, html, text };
  }
}

/**
 * Escapa texto digitado por gente antes de entrar em HTML de e-mail.
 *
 * Exportada porque o aviso de cadastro novo monta HTML com nome de restaurante
 * e de pessoa — conteúdo de terceiro, que não pode virar marcação na caixa de
 * entrada de quem recebe.
 */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
