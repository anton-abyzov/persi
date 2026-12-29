import type { PhraseCatalog } from "../../phrases";

/** Russian: who may open another machine's screen, and taking that back (2101). */
export const screenAccessRu: PhraseCatalog = {
  "Asking {machine}…": "Ждём ответа от {machine}…",
  "Refused. Waiting for {machine} to delete its permissions.":
    "Доступ закрыт. Ждём, пока {machine} удалит разрешения.",
  "Take back the access of {device}": "Отозвать доступ у {device}",
  "Take back": "Отозвать",
  "Devices that may open this screen": "Устройства, которым можно открывать этот экран",
  "Take back the access of {device}?": "Отозвать доступ у {device}?",
  "This is the device you are using. It can no longer open the screen of {machine}. Only a person at {machine} can allow it again.":
    "Это устройство, которым вы сейчас пользуетесь. Оно больше не сможет открывать экран {machine}. Снова разрешить доступ можно только непосредственно на {machine}.",
  "It can no longer view, control or unlock {machine}, and an open view ends. Only a person at {machine} can allow it again.":
    "Устройство больше не сможет просматривать экран {machine}, управлять этим компьютером и разблокировать его, а открытый просмотр завершится. Снова разрешить доступ можно только непосредственно на {machine}.",
  View: "Смотреть",
  Control: "Управлять",
  Unlock: "Разблокировать",
  "Login screen": "Экран входа",
  "Persi on {machine} is too old to show this. Update it there first.":
    "На {machine} слишком старая версия Persi, она не может это показать. Сначала обновите её там.",
  "{machine} did not accept this device.": "{machine} не принимает это устройство.",
  "{machine} could not be reached, so nothing is shown.":
    "Не удалось связаться с {machine}, поэтому список не показан.",
  "No device may open the screen of {machine} without asking.":
    "Ни одно устройство не может открывать экран {machine} без запроса.",
  "The Persi app on {machine} is too old to say which devices it lets in. These are its approved devices. One you take back is refused from now on.":
    "На {machine} слишком старая версия приложения Persi: она не сообщает, каким устройствам открыт доступ. Здесь показаны одобренные устройства. Если отозвать доступ у одного из них, оно сразу начнёт получать отказ.",
  "The Persi app on {machine} did not answer. These are its approved devices. One you take back is refused from now on.":
    "Приложение Persi на {machine} не ответило. Здесь показаны одобренные устройства. Если отозвать доступ у одного из них, оно сразу начнёт получать отказ.",
  "Nothing was taken back": "Доступ не отозван",
  "Not confirmed": "Не подтверждено",
  "{machine} did not answer, so {device} may still have access. Try again.":
    "Нет ответа от {machine}, поэтому у {device} может оставаться доступ. Попробуйте ещё раз.",
  "Access taken back": "Доступ отозван",
  "{device} has to be allowed again by a person at {machine}.":
    "Снова разрешить доступ для {device} можно только непосредственно на {machine}.",
  "Not taken back for good": "Доступ отозван не окончательно",
  "{machine} could not save it, so {device} may get in again later. Try again.":
    "Не удалось сохранить это на {machine}, поэтому {device} позже может снова получить доступ. Попробуйте ещё раз.",
  "Refused from now on": "Теперь доступ закрыт",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi is updated there.":
    "{device} не может открыть экран {machine}. Разрешения будут удалены, когда Persi там обновят.",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi there answers.":
    "{device} не может открыть экран {machine}. Разрешения будут удалены, когда Persi там ответит.",
  "Access taken back by {device}": "Доступ отозван через {device}",
  "Confirm with Touch ID or this Mac's password to open the screen of {machine}. Nothing was opened.":
    "Подтвердите с помощью Touch ID или пароля этого Mac, чтобы открыть экран {machine}. Ничего не открыто.",
  "{machine} cannot read which devices it has to refuse, so nobody can view it. A person there has to turn screen sharing off and on again.":
    "{machine} не может прочитать, каким устройствам отказывать, поэтому экран не может смотреть никто. Кто-то на месте должен выключить и снова включить показ экрана.",
};
