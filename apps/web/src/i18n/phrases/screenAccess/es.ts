import type { PhraseCatalog } from "../../phrases";

/** Spanish: who may open another machine's screen, and taking that back (2101). */
export const screenAccessEs: PhraseCatalog = {
  "Asking {machine}…": "Preguntando a {machine}…",
  "Refused. Waiting for {machine} to delete its permissions.":
    "Rechazado. Falta que {machine} elimine sus permisos.",
  "Take back the access of {device}": "Revocar el acceso de {device}",
  "Take back": "Revocar",
  "Devices that may open this screen": "Dispositivos que pueden abrir esta pantalla",
  "Take back the access of {device}?": "¿Revocar el acceso de {device}?",
  "This is the device you are using. It can no longer open the screen of {machine}. Only a person at {machine} can allow it again.":
    "Este es el dispositivo que estás usando. Ya no podrá abrir la pantalla de {machine}. Solo alguien que esté en {machine} puede volver a permitirlo.",
  "It can no longer view, control or unlock {machine}, and an open view ends. Only a person at {machine} can allow it again.":
    "Ya no podrá ver, controlar ni desbloquear {machine}, y se cerrará la vista que tenga abierta. Solo alguien que esté en {machine} puede volver a permitirlo.",
  View: "Ver",
  Control: "Controlar",
  Unlock: "Desbloquear",
  "Login screen": "Pantalla de inicio de sesión",
  "Persi on {machine} is too old to show this. Update it there first.":
    "Persi en {machine} es demasiado antiguo para mostrar esto. Actualízalo allí primero.",
  "{machine} did not accept this device.": "{machine} no aceptó este dispositivo.",
  "{machine} could not be reached, so nothing is shown.":
    "No se pudo conectar con {machine}, así que no se muestra nada.",
  "No device may open the screen of {machine} without asking.":
    "Ningún dispositivo puede abrir la pantalla de {machine} sin preguntar.",
  "The Persi app on {machine} is too old to say which devices it lets in. These are its approved devices. One you take back is refused from now on.":
    "La app Persi en {machine} es demasiado antigua para indicar qué dispositivos deja entrar. Estos son sus dispositivos aprobados. Si revocas el acceso de uno, se rechazará desde ahora.",
  "The Persi app on {machine} did not answer. These are its approved devices. One you take back is refused from now on.":
    "La app Persi en {machine} no respondió. Estos son sus dispositivos aprobados. Si revocas el acceso de uno, se rechazará desde ahora.",
  "Nothing was taken back": "No se revocó nada",
  "Not confirmed": "Sin confirmar",
  "{machine} did not answer, so {device} may still have access. Try again.":
    "{machine} no respondió, así que {device} puede seguir teniendo acceso. Inténtalo de nuevo.",
  "Access taken back": "Acceso revocado",
  "{device} has to be allowed again by a person at {machine}.":
    "Alguien que esté en {machine} tiene que volver a permitir {device}.",
  "Not taken back for good": "No se revocó de forma definitiva",
  "{machine} could not save it, so {device} may get in again later. Try again.":
    "{machine} no pudo guardarlo, así que {device} podría volver a entrar más adelante. Inténtalo de nuevo.",
  "Refused from now on": "Rechazado desde ahora",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi is updated there.":
    "{device} no puede abrir la pantalla de {machine}. Sus permisos se eliminarán cuando Persi se actualice allí.",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi there answers.":
    "{device} no puede abrir la pantalla de {machine}. Sus permisos se eliminarán cuando Persi responda allí.",
  "Access taken back by {device}": "Acceso revocado desde {device}",
  "Confirm with Touch ID or this Mac's password to open the screen of {machine}. Nothing was opened.":
    "Confirma con Touch ID o la contraseña de este Mac para abrir la pantalla de {machine}. No se abrió nada.",
  "{machine} cannot read which devices it has to refuse, so nobody can view it. A person there has to turn screen sharing off and on again.":
    "{machine} no puede leer qué dispositivos debe rechazar, así que nadie puede ver su pantalla. Una persona allí tiene que desactivar y volver a activar el uso compartido de pantalla.",
};
