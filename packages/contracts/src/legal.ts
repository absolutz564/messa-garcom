/**
 * Identidade legal por trás do Messa.
 *
 * Fica numa constante, e não escrita nas telas, porque ela aparece em lugares
 * que precisam concordar entre si — hoje o aviso de recebedor do Pix, amanhã a
 * política de privacidade e o contrato. Quando o MEI virar empresa, muda aqui e
 * muda em todos.
 */
export const LEGAL_ENTITY = {
  /**
   * Nome que o app do banco mostra em "Pagando para" quando o cliente paga o Pix.
   *
   * É a razão social do MEI, que por definição é o nome da pessoa física. **Não
   * há como trocar pelo nome do produto**: esse texto é montado pelo arranjo de
   * pagamento a partir do titular da conta recebedora, por regra do Banco
   * Central, e nenhum campo da API do provedor o altera.
   *
   * Daí o aviso na tela: sem ele, o cliente vê o nome de uma pessoa
   * desconhecida na hora de confirmar a transferência e desiste achando golpe.
   */
  responsibleName: 'Jailson da Silva Ferreira',
} as const;
