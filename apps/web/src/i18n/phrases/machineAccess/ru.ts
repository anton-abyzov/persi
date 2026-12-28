import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessRu: PhraseCatalog = {
  "{there} asks to start work here": "{there} просит разрешить запускать здесь работу",
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "Тогда её агенты смогут запускать треды на {here}. Пока вы не разрешите, ничего не изменится.",
  "Asked {there}": "Запрос отправлен на {there}",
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
  "{coordinatorLabel} receives a key to {hereLabel} for a year: terminals, files, settings and sign-ins, plus access, updates and skills. Its work is capped at {cap}. It may use every project and sign-in here; limits set before are cleared. Each secret transfer asks first, on {coordinatorLabel}.":
    "{coordinatorLabel} получает ключ к {hereLabel} на год: терминалы, файлы, настройки и входы, а также доступ, обновления и навыки. Его работа ограничена: {cap}. Ей доступны все проекты и входы здесь; заданные раньше ограничения снимаются. Каждая передача секретов сначала спрашивает разрешения на {coordinatorLabel}.",
};
