# Aplicativo de garçom

O aplicativo está configurado para o Supabase do caixa em `index.html`.
O escopo da tela de mesa é consultar a mesa e lançar pedidos; recebimento,
edição de itens, retirada de serviço e fechamento permanecem no caixa.
Por segurança, pedidos e alterações de mesas estão bloqueados enquanto a
integração transacional com o caixa não estiver concluída e testada. Apenas
alterar a URL ou instalar as funções antigas não elimina o risco de uma
gravação concorrente sobrescrever dados do caixa.

Sessão, carrinho e envio pendente são armazenados separadamente para cada
projeto Supabase. Dados do banco anterior permanecem no navegador e não são
enviados ao banco atual. Se houver envio pendente anterior, confira no sistema
antigo se o pedido foi lançado antes de descartá-lo ou fazer outro.

Para uso no celular, publique o aplicativo por HTTPS e instale-o pelo navegador.
A impressão de pré-contas também depende do serviço de impressão configurado
no Supabase atual e do agente conectado ao caixa.
