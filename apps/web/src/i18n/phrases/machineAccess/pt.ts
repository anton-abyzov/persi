import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessPt: PhraseCatalog = {
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "Os agentes dela poderiam então iniciar threads em {here}. Nada muda até você permitir.",
  "Choose Allow… on {there}. Its card in Settings > Machines follows it.":
    "Escolha “Permitir…” em {there}. O cartão em Configurações > Máquinas mostra o andamento.",
  "{here} can't start work on {there} any more": "{here} não pode mais iniciar trabalho em {there}",
  "{here} can start work on {there} only until {date}":
    "{here} só pode iniciar trabalho em {there} até {date}",
  "Asking…": "Enviando pedido…",
  "Ask {there}": "Pedir a {there}",
  "This access does not renew by itself.": "Este acesso não se renova sozinho.",
  "Ask {there}, then choose Allow… there.": "Peça a {there} e escolha “Permitir…” lá.",
  "On {there}, open Settings > Machines and choose Allow… on {here}'s card.":
    "Em {there}, abra Configurações > Máquinas e escolha “Permitir…” no cartão de {here}.",
  "Ask {there} to let {here} start work there":
    "Pedir a {there} que deixe {here} iniciar trabalho lá",
  "Use a code from the terminal": "Usar um código do terminal",
  "Only for a machine without an app window. A command in {there}'s terminal makes the code; no screen there shows one. It works once, for a few minutes, for this machine only.":
    "Só para uma máquina sem janela do app. Um comando no terminal de {there} cria o código; nenhuma tela de lá o mostra. Ele vale uma vez, por alguns minutos e só para esta máquina.",
  "Code from {there}'s terminal": "Código do terminal de {there}",
  "One of the two machines receives a key to the other for a year: terminals, files, settings and sign-ins, plus access, updates and skills, at Full access. It may use every project and sign-in there; limits set before are cleared. Change or stop it in Settings > Machines.":
    "Uma das duas máquinas recebe uma chave da outra por um ano: terminais, arquivos, configurações e logins, além de acesso, atualizações e habilidades, com acesso total. Ela pode usar todos os projetos e logins de lá; os limites definidos antes são removidos. Mude ou encerre isso em Configurações > Máquinas.",
  "Asked {there} at {time}. It has not read this yet, which can take a minute.":
    "Pedido enviado a {there} às {time}. Ainda não foi lido; pode levar um minuto.",
  "If nothing shows there:": "Se nada aparecer lá:",
  "{there} has the request. Choose Allow… there.":
    "{there} recebeu o pedido. Escolha “Permitir…” lá.",
  "{there} chose Not now. You can ask again at {time}.":
    "Em {there} foi escolhido “Agora não”. Você pode pedir de novo às {time}.",
  "Could not ask that machine. Refresh, then retry.":
    "Não foi possível pedir a essa máquina. Atualize e tente de novo.",
  "Could not save this answer. Try again.": "Não foi possível salvar esta resposta. Tente de novo.",
  "This machine's key there does not work any more, so it cannot renew by itself. On that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "A chave desta máquina não funciona mais lá, então ela não consegue renovar sozinha. Nessa máquina, abra Configurações > Máquinas e escolha “Permitir…” no cartão desta máquina.",
  "That machine did not accept the code. A code works once, for a few minutes, and only for this machine. Without a code: on that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "Essa máquina não aceitou o código. Um código vale uma vez, por alguns minutos e só para esta máquina. Sem código: nessa máquina, abra Configurações > Máquinas e escolha “Permitir…” no cartão desta máquina.",
  "Could not save this ask on this machine. Try again.":
    "Não foi possível salvar este pedido nesta máquina. Tente de novo.",
  "That machine has no key to this one, so it cannot read an ask. On that machine, open Settings > Machines and allow this machine there.":
    "Essa máquina não tem uma chave desta, então não consegue ler um pedido. Nessa máquina, abra Configurações > Máquinas e permita esta máquina lá.",
  "It also gets a key to this machine for a year: terminals, files, settings and sign-ins, plus access, updates and skills. It may use every project and sign-in here; limits set before are cleared.":
    "Ele também recebe uma chave desta máquina por um ano: terminais, arquivos, configurações e logins, além de acesso, atualizações e habilidades. Ela pode usar todos os projetos e logins daqui; os limites definidos antes são removidos.",
  "Work access from {to} to {from} stays the same.":
    "O acesso para enviar trabalho de {to} para {from} continua igual.",
  "{from} uses a management key for {to}. New keys last a year. The key covers terminals, files, settings, sign-ins, access, updates and skills.":
    "{from} usa uma chave para administrar {to}. As novas chaves valem por um ano. Ela abrange terminais, arquivos, ajustes, logins, acesso, atualizações e habilidades.",
  "Secret file transfers ask first. A saved OpenAI key for live voice can sync automatically.":
    "A transferência de arquivos secretos pede permissão. Uma chave da OpenAI salva para voz ao vivo pode ser sincronizada automaticamente.",
  "No reply yet. The change may still take effect. Refresh Machines to check before trying again.":
    "Ainda sem resposta. A alteração ainda pode entrar em vigor. Atualize Máquinas e confira antes de tentar de novo.",
  "Refresh Machines and check the result before retrying.":
    "Atualize Máquinas e confira o resultado antes de tentar de novo.",
  "{from} asks to start work on {to}": "{from} pede para iniciar trabalho em {to}",
  "Persi on {device} can now open {machine}. Agent access is unchanged.":
    "O Persi em {device} já pode abrir {machine}. O acesso dos agentes continua igual.",
  "These codes let this app open the machines above. Agent access is unchanged.":
    "Estes códigos permitem que o app abra as máquinas acima. O acesso dos agentes continua igual.",
  "This code lets this app open {machine}. It does not let agents start work there.":
    "Este código permite que o app abra {machine}. Ele não permite que agentes iniciem trabalho lá.",
  "Choose which machine may send work here. A device code only approves app access.":
    "Escolha qual máquina pode enviar trabalho para cá. Um código de dispositivo só autoriza o acesso do app.",
  "Agents on {from} can start threads on {to} with up to {level}.":
    "Agentes em {from} podem iniciar conversas em {to} até o nível {level}.",
  "This allows every project and sign-in on {to} and clears previous limits.":
    "Isso libera todos os projetos e logins em {to} e remove os limites anteriores.",
  "Optional app connection": "Conexão opcional do app",
  "This link lets Persi on {from} open {to}. Depending on your permissions, that includes chats, terminals, files, settings and sign-ins. Agent access is unchanged.":
    "Este link permite que o Persi em {from} abra {to}. Dependendo das permissões, isso inclui conversas, terminais, arquivos, ajustes e logins. O acesso dos agentes continua igual.",
  "Saved access for {machine}": "Acesso salvo para {machine}",
  "Access is still off. Choose Allow… on {machine}’s card to review a new grant.":
    "O acesso continua desativado. Escolha “Permitir…” no cartão de {machine} para revisar uma nova permissão.",
  "Could not verify agent access from {from} to {to}.":
    "Não foi possível verificar o acesso dos agentes de {from} a {to}.",
  Optional: "Opcional",
  "Stopping…": "Parando…",
  "Agent access is unchanged.": "O acesso dos agentes continua igual.",
  "Connect app": "Conectar app",
  "One way": "Um sentido",
  "Both ways": "Ambos os sentidos",
  "Review this direction in Set up and repair below.":
    "Confira este sentido em “Configurar e reparar” abaixo.",
  "Connect this app to {machine} to open its projects. Agent access is unchanged.":
    "Conecte este app a {machine} para abrir os projetos. O acesso dos agentes continua igual.",
  "This app can open {machine}’s projects.": "Este app pode abrir os projetos de {machine}.",
  "Allow agents on {from} to start work on {to}":
    "Permitir que agentes de {from} iniciem trabalho em {to}",
  "Let {from} manage {to}?": "Permitir que {from} gerencie {to}?",
  "Add lets {hereLabel} manage {machineLabel}. Allow separately lets its agents start work there.":
    "Adicionar permite que {hereLabel} gerencie {machineLabel}. Permitir autoriza separadamente os agentes a iniciar trabalho lá.",
  "On {machineLabel}, open Settings > Machines and choose Allow… on {hereLabel}'s card.":
    "Em {machineLabel}, abra Ajustes > Máquinas e escolha “Permitir…” no cartão de {hereLabel}.",
  "{there} has not read this yet. Older versions of Persi cannot show requests.":
    "{there} ainda não leu a solicitação. Versões antigas do Persi não exibem solicitações.",
  "Automatic renewal failed. Persi will retry.":
    "A renovação automática falhou. O Persi vai tentar de novo.",
  "Expired. Choose Allow… on {machine}’s card to review a new grant.":
    "Acesso expirado. Escolha “Permitir…” no cartão de {machine} para revisar uma nova permissão.",
  "Add a management key. You can allow agent work separately.":
    "Adicione uma chave de administração. Você pode permitir o trabalho dos agentes separadamente.",
  "Chosen sign-ins": "Logins escolhidos",
  "This removes these limits on {to}: {limits}.":
    "Estes limites em {to} serão removidos: {limits}.",
  "Remove limits and allow": "Remover limites e permitir",
  "Stop {from} starting work on {to}?": "Impedir que {from} inicie trabalho em {to}?",
  "To undo, choose Allow… on {machine}’s card.":
    "Para desfazer, escolha Permitir… no cartão de {machine}.",
  "{from} stopped sending work. {to} did not reply. Access stays listed there until it expires. Revoke it on {to} under Settings > Machines > Who can run work here.":
    "{from} parou de enviar trabalho. {to} não respondeu. O acesso ficará listado até expirar. Revogue-o em {to} em Ajustes > Máquinas > Quem pode executar trabalho aqui.",
  "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.":
    "O Persi tratará {from} como sua própria máquina. Ela poderá encaminhar trabalho de outra máquina para {to} e poderá obter permissão para gerenciar agendamentos lá.",
  "Making a new key can lift a previous stop. Old sessions stay revoked.":
    "Criar uma nova chave pode suspender um bloqueio anterior. As sessões antigas continuam revogadas.",
  "This gives access to every project and sign-in on {to} and can clear existing limits.":
    "Isso dá acesso a todos os projetos e logins em {to} e pode remover os limites existentes.",
  "Pair and clear limits": "Parear e remover limites",
  "{from} can manage {to}. Check agent access on the machine card.":
    "{from} pode gerenciar {to}. Confira o acesso dos agentes no cartão da máquina.",
  "{machine} now answers at its new address.": "{machine} responde no novo endereço.",
  "A join line lets the chosen machine manage this one. Allow agent work separately.":
    "A linha de conexão permite que a máquina escolhida gerencie esta máquina. Autorize o trabalho dos agentes separadamente.",
  "This line lets {from} manage {to} once added. Keep it private.":
    "Quando esta linha for adicionada, {from} poderá gerenciar {to}. Mantenha-a em segredo.",
  "Agents here can already start work on {machines}. To manage a new machine from here, make the line on that machine and paste it here.":
    "Os agentes daqui já podem iniciar trabalho em {machines}. Para gerenciar outra máquina daqui, crie a linha nela e cole aqui.",
  "Allow agent work separately. A new key can clear existing limits.":
    "Autorize o trabalho dos agentes separadamente. Uma nova chave pode remover limites existentes.",
  "Ends {date}. It does not renew by itself.": "Termina em {date}. Não se renova sozinho.",
  "Agents on {here} can start work on {there} with {level}.":
    "Os agentes em {here} podem iniciar trabalho em {there} com {level}.",
  "Agents on {here} can start work on {there}.":
    "Os agentes em {here} podem iniciar trabalho em {there}.",
  "This access ends {date}.": "Este acesso termina em {date}.",
  "Extend starts a new term now. {there} sets its length, normally 30 days. It replaces the time left and does not add to it.":
    "Estender inicia um novo prazo agora. {there} define a duração, normalmente 30 dias. Ele substitui o tempo restante e não é somado a ele.",
  "Nobody has to approve it on {there}, and work already running there continues.":
    "Ninguém precisa aprovar em {there}, e o trabalho que já está em andamento lá continua.",
  "{here} does not renew this access by itself, so it ends unless you extend it. Screen sharing and remote unlock have their own dates and do not change.":
    "{here} não renova este acesso sozinho, então ele termina se você não estender. O compartilhamento de tela e o desbloqueio remoto têm datas próprias e não mudam.",
  "Extended. {here} can start work on {there} until {date}.":
    "Estendido. {here} pode iniciar trabalho em {there} até {date}.",
  "Extended. {here} can start work on {there}.":
    "Estendido. {here} pode iniciar trabalho em {there}.",
  "Before this it ended {date}.": "Antes, terminava em {date}.",
  "This access changed less than a minute ago, so this change was not sent. Check the end date on this line and try again in a minute if it is still the old one.":
    "Este acesso mudou há menos de um minuto, então esta mudança não foi enviada. Confira a data de término nesta linha e tente de novo em um minuto se ainda for a antiga.",
  "Extended {here}'s access to {there}": "Acesso de {here} a {there} estendido",
  "Extend now": "Estender agora",
  "This access changed less than a minute ago. It ends {date}.":
    "Este acesso mudou há menos de um minuto. Termina em {date}.",
  "This access changed less than a minute ago.": "Este acesso mudou há menos de um minuto.",
  "Access can change once a minute, so there is nothing more to send now.":
    "O acesso pode mudar uma vez por minuto, então não há mais nada a enviar agora.",
  "Asking {there} for a new term…": "Pedindo um novo prazo a {there}…",
  "Still waiting for {there}. On a slow connection this can take more than a minute. You can close this: the line shows the result.":
    "Ainda aguardando {there}. Em uma conexão lenta, isso pode levar mais de um minuto. Você pode fechar isto: a linha mostra o resultado.",
  "{here} has no working key on {there}, so this needs a one-time code made on {there}. Paste it under this line first. Work already running there continues.":
    "{here} não tem uma chave válida em {there}, então é preciso um código de uso único criado em {there}. Cole-o primeiro abaixo desta linha. O trabalho que já está em andamento lá continua.",
  "That change did not go through. Refresh Machines and check this line before trying again.":
    "Essa mudança não foi aplicada. Atualize Máquinas e confira esta linha antes de tentar de novo.",
};
