import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessRu: PhraseCatalog = {
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "Тогда её агенты смогут запускать треды на {here}. Пока вы не разрешите, ничего не изменится.",
  "Choose Allow… on {there}. Its card in Settings > Machines follows it.":
    "Нажмите «Разрешить…» на {there}. Состояние видно на карточке в «Настройки > Машины».",
  "{here} can't start work on {there} any more":
    "{here} больше не может запускать работу на {there}",
  "{here} can start work on {there} only until {date}":
    "{here} может запускать работу на {there} только до {date}",
  "Asking…": "Отправляем запрос…",
  "Ask {there}": "Запросить у {there}",
  "This access does not renew by itself.": "Этот доступ не продлевается сам.",
  "Ask {there}, then choose Allow… there.":
    "Отправьте запрос на {there} и нажмите там «Разрешить…».",
  "On {there}, open Settings > Machines and choose Allow… on {here}'s card.":
    "На {there} откройте «Настройки > Машины» и нажмите «Разрешить…» на карточке {here}.",
  "Ask {there} to let {here} start work there":
    "Попросить {there} разрешить {here} запускать там работу",
  "Use a code from the terminal": "Использовать код из терминала",
  "Only for a machine without an app window. A command in {there}'s terminal makes the code; no screen there shows one. It works once, for a few minutes, for this machine only.":
    "Только для машины без окна приложения. Код создаёт команда в терминале {there}; на экране он там не показывается. Он действует один раз, несколько минут и только для этой машины.",
  "Code from {there}'s terminal": "Код из терминала {there}",
  "One of the two machines receives a key to the other for a year: terminals, files, settings and sign-ins, plus access, updates and skills, at Full access. It may use every project and sign-in there; limits set before are cleared. Change or stop it in Settings > Machines.":
    "Одна из двух машин получает ключ к другой на год: терминалы, файлы, настройки и входы, а также доступ, обновления и навыки, с полным доступом. Ей доступны все проекты и входы там; заданные раньше ограничения снимаются. Изменить или отключить это можно в «Настройки > Машины».",
  "Asked {there} at {time}. It has not read this yet, which can take a minute.":
    "Запрос отправлен на {there} в {time}. Он там ещё не прочитан, это может занять минуту.",
  "If nothing shows there:": "Если там ничего не появилось:",
  "{there} has the request. Choose Allow… there.":
    "Запрос получен на {there}. Нажмите там «Разрешить…».",
  "{there} chose Not now. You can ask again at {time}.":
    "На {there} выбрали «Не сейчас». Повторить запрос можно в {time}.",
  "Could not ask that machine. Refresh, then retry.":
    "Не удалось отправить запрос на ту машину. Обновите и повторите.",
  "Could not save this answer. Try again.": "Не удалось сохранить этот ответ. Повторите попытку.",
  "This machine's key there does not work any more, so it cannot renew by itself. On that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "Ключ этой машины там больше не работает, поэтому сама она доступ не продлит. На той машине откройте «Настройки > Машины» и нажмите «Разрешить…» на карточке этой машины.",
  "That machine did not accept the code. A code works once, for a few minutes, and only for this machine. Without a code: on that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "Та машина не приняла код. Код действует один раз, несколько минут и только для этой машины. Без кода: на той машине откройте «Настройки > Машины» и нажмите «Разрешить…» на карточке этой машины.",
  "Could not save this ask on this machine. Try again.":
    "Не удалось сохранить этот запрос на этой машине. Повторите попытку.",
  "That machine has no key to this one, so it cannot read an ask. On that machine, open Settings > Machines and allow this machine there.":
    "У той машины нет ключа к этой, поэтому она не может прочитать запрос. На той машине откройте «Настройки > Машины» и разрешите там эту машину.",
  "It also gets a key to this machine for a year: terminals, files, settings and sign-ins, plus access, updates and skills. It may use every project and sign-in here; limits set before are cleared.":
    "Оно также получает ключ к этой машине на год: терминалы, файлы, настройки и входы, а также доступ, обновления и навыки. Ей доступны все проекты и входы здесь; заданные раньше ограничения снимаются.",
  "Work access from {to} to {from} stays the same.":
    "Право запускать работу с {to} на {from} не изменится.",
  "{from} uses a management key for {to}. New keys last a year. The key covers terminals, files, settings, sign-ins, access, updates and skills.":
    "{from} использует ключ управления {to}. Новые ключи действуют год. Он даёт доступ к терминалам, файлам, настройкам, учётным записям, правам доступа, обновлениям и навыкам.",
  "Secret file transfers ask first. A saved OpenAI key for live voice can sync automatically.":
    "Для передачи секретных файлов нужно подтверждение. Сохранённый ключ OpenAI для голосового общения может синхронизироваться автоматически.",
  "No reply yet. The change may still take effect. Refresh Machines to check before trying again.":
    "Ответа пока нет. Изменение ещё может вступить в силу. Перед повторной попыткой обновите список машин и проверьте результат.",
  "Refresh Machines and check the result before retrying.":
    "Обновите список машин и проверьте результат перед повторной попыткой.",
  "{from} asks to start work on {to}": "{from} запрашивает запуск работы на {to}",
  "Persi on {device} can now open {machine}. Agent access is unchanged.":
    "Теперь Persi на {device} может открывать {machine}. Права агентов не изменились.",
  "These codes let this app open the machines above. Agent access is unchanged.":
    "Эти коды позволяют приложению открывать машины выше. Права агентов не изменятся.",
  "This code lets this app open {machine}. It does not let agents start work there.":
    "Этот код позволяет приложению открывать {machine}. Он не даёт агентам права запускать там работу.",
  "Choose which machine may send work here. A device code only approves app access.":
    "Выберите, какая машина может отправлять сюда работу. Код устройства разрешает доступ только приложению.",
  "Agents on {from} can start threads on {to} with up to {level}.":
    "Агенты с {from} могут запускать ветки на {to} с правами не выше «{level}».",
  "This allows every project and sign-in on {to} and clears previous limits.":
    "Это разрешит доступ ко всем проектам и учётным записям на {to} и снимет прежние ограничения.",
  "Optional app connection": "Необязательное подключение приложения",
  "This link lets Persi on {from} open {to}. Depending on your permissions, that includes chats, terminals, files, settings and sign-ins. Agent access is unchanged.":
    "Эта ссылка позволит Persi на {from} открывать {to}. В зависимости от ваших прав будут доступны чаты, терминалы, файлы, настройки и учётные записи. Права агентов не изменятся.",
  "Saved access for {machine}": "Права для {machine} сохранены",
  "Access is still off. Choose Allow… on {machine}’s card to review a new grant.":
    "Доступ по-прежнему закрыт. Нажмите «Разрешить…» в карточке {machine}, чтобы проверить условия нового доступа.",
  "Could not verify agent access from {from} to {to}.":
    "Не удалось проверить права агентов с {from} на {to}.",
  Optional: "По желанию",
  "Stopping…": "Остановка…",
  "Agent access is unchanged.": "Права агентов не изменились.",
  "Connect app": "Подключить приложение",
  "One way": "В одну сторону",
  "Both ways": "В обе стороны",
  "Review this direction in Set up and repair below.":
    "Проверьте это направление ниже в разделе «Настройка и починка».",
  "Connect this app to {machine} to open its projects. Agent access is unchanged.":
    "Подключите приложение к {machine}, чтобы открыть проекты. Права агентов не изменятся.",
  "This app can open {machine}’s projects.": "Это приложение может открывать проекты на {machine}.",
  "Allow agents on {from} to start work on {to}":
    "Разрешить агентам с {from} запускать работу на {to}",
  "Let {from} manage {to}?": "Разрешить {from} управлять {to}?",
  "Add lets {hereLabel} manage {machineLabel}. Allow separately lets its agents start work there.":
    "«Добавить» позволяет {hereLabel} управлять {machineLabel}. «Разрешить» отдельно даёт агентам право запускать там работу.",
  "On {machineLabel}, open Settings > Machines and choose Allow… on {hereLabel}'s card.":
    "На {machineLabel} откройте Настройки > Машины и нажмите «Разрешить…» в карточке {hereLabel}.",
  "{there} has not read this yet. Older versions of Persi cannot show requests.":
    "{there} ещё не прочитала запрос. Старые версии Persi не показывают запросы.",
  "Automatic renewal failed. Persi will retry.":
    "Автоматическое продление не удалось. Persi повторит попытку.",
  "Expired. Choose Allow… on {machine}’s card to review a new grant.":
    "Срок доступа истёк. Нажмите «Разрешить…» в карточке {machine}, чтобы проверить условия нового доступа.",
  "Add a management key. You can allow agent work separately.":
    "Добавьте ключ управления. Работу агентов можно разрешить отдельно.",
  "Chosen sign-ins": "Выбранные учётные записи",
  "This removes these limits on {to}: {limits}.":
    "На {to} будут сняты следующие ограничения: {limits}.",
  "Remove limits and allow": "Снять ограничения и разрешить",
  "Stop {from} starting work on {to}?": "Запретить {from} запускать работу на {to}?",
  "To undo, choose Allow… on {machine}’s card.":
    "Чтобы отменить, нажмите «Разрешить…» на карточке {machine}.",
  "{from} stopped sending work. {to} did not reply. Access stays listed there until it expires. Revoke it on {to} under Settings > Machines > Who can run work here.":
    "{from} больше не отправляет задания. От {to} нет ответа. Доступ останется в списке до истечения срока. Отзовите его на {to} в разделе «Настройки > Машины > Кто может запускать здесь работу».",
  "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.":
    "Persi будет считать {from} вашей машиной. Она сможет передавать работу с другой машины на {to} и может получить право управлять там расписанием.",
  "Making a new key can lift a previous stop. Old sessions stay revoked.":
    "Создание нового ключа может снять прежний запрет. Отозванные сеансы не восстановятся.",
  "This gives access to every project and sign-in on {to} and can clear existing limits.":
    "Это даёт доступ ко всем проектам и учётным записям на {to} и может снять действующие ограничения.",
  "Pair and clear limits": "Связать и снять ограничения",
  "{from} can manage {to}. Check agent access on the machine card.":
    "С {from} можно управлять машиной {to}. Проверьте доступ агентов в карточке машины.",
  "{machine} now answers at its new address.": "{machine} отвечает по новому адресу.",
  "A join line lets the chosen machine manage this one. Allow agent work separately.":
    "Строка подключения позволит выбранной машине управлять этой. Работа агентов разрешается отдельно.",
  "This line lets {from} manage {to} once added. Keep it private.":
    "После добавления этой строки с {from} можно будет управлять машиной {to}. Никому не показывайте строку.",
  "Agents here can already start work on {machines}. To manage a new machine from here, make the line on that machine and paste it here.":
    "Здешние агенты уже могут запускать работу на {machines}. Чтобы управлять отсюда новой машиной, создайте строку на ней и вставьте сюда.",
  "Allow agent work separately. A new key can clear existing limits.":
    "Работа агентов разрешается отдельно. Новый ключ может снять действующие ограничения.",
};
