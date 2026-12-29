import type { PhraseCatalog } from "../../phrases";

/** German, informal "du": who may open another machine's screen, and taking that back (2101). */
export const screenAccessDe: PhraseCatalog = {
  "Asking {machine}…": "{machine} wird gefragt…",
  "Refused. Waiting for {machine} to delete its permissions.":
    "Abgewiesen. {machine} muss die Berechtigungen noch löschen.",
  "Take back the access of {device}": "{device} den Zugriff entziehen",
  "Take back": "Entziehen",
  "Devices that may open this screen": "Geräte, die diesen Bildschirm öffnen dürfen",
  "Take back the access of {device}?": "{device} den Zugriff entziehen?",
  "This is the device you are using. It can no longer open the screen of {machine}. Only a person at {machine} can allow it again.":
    "Das ist das Gerät, das du gerade verwendest. Es kann den Bildschirm von {machine} dann nicht mehr öffnen. Nur jemand direkt an {machine} kann es wieder zulassen.",
  "It can no longer view, control or unlock {machine}, and an open view ends. Only a person at {machine} can allow it again.":
    "Es kann {machine} dann nicht mehr ansehen, steuern oder entsperren, und eine offene Ansicht endet. Nur jemand direkt an {machine} kann es wieder zulassen.",
  View: "Ansehen",
  Control: "Steuern",
  Unlock: "Entsperren",
  "Login screen": "Anmeldebildschirm",
  "Persi on {machine} is too old to show this. Update it there first.":
    "Persi auf {machine} ist zu alt, um das anzuzeigen. Aktualisiere es zuerst dort.",
  "{machine} did not accept this device.": "{machine} hat dieses Gerät nicht akzeptiert.",
  "{machine} could not be reached, so nothing is shown.":
    "{machine} war nicht erreichbar, daher wird nichts angezeigt.",
  "No device may open the screen of {machine} without asking.":
    "Kein Gerät darf den Bildschirm von {machine} ohne Nachfrage öffnen.",
  "The Persi app on {machine} is too old to say which devices it lets in. These are its approved devices. One you take back is refused from now on.":
    "Die Persi-App auf {machine} ist zu alt, um zu sagen, welche Geräte sie hereinlässt. Das sind die dort zugelassenen Geräte. Entziehst du einem den Zugriff, wird es ab sofort abgewiesen.",
  "The Persi app on {machine} did not answer. These are its approved devices. One you take back is refused from now on.":
    "Die Persi-App auf {machine} hat nicht geantwortet. Das sind die dort zugelassenen Geräte. Entziehst du einem den Zugriff, wird es ab sofort abgewiesen.",
  "Nothing was taken back": "Es wurde nichts entzogen",
  "Not confirmed": "Nicht bestätigt",
  "{machine} did not answer, so {device} may still have access. Try again.":
    "{machine} hat nicht geantwortet, daher hat {device} vielleicht noch Zugriff. Versuche es erneut.",
  "Access taken back": "Zugriff entzogen",
  "{device} has to be allowed again by a person at {machine}.":
    "{device} muss direkt an {machine} wieder zugelassen werden.",
  "Not taken back for good": "Nicht dauerhaft entzogen",
  "{machine} could not save it, so {device} may get in again later. Try again.":
    "{machine} konnte das nicht speichern, daher kommt {device} später vielleicht wieder hinein. Versuche es erneut.",
  "Refused from now on": "Ab sofort abgewiesen",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi is updated there.":
    "{device} kann den Bildschirm von {machine} nicht öffnen. Die Berechtigungen werden gelöscht, sobald Persi dort aktualisiert ist.",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi there answers.":
    "{device} kann den Bildschirm von {machine} nicht öffnen. Die Berechtigungen werden gelöscht, sobald Persi dort antwortet.",
  "Access taken back by {device}": "Zugriff über {device} entzogen",
  "Confirm with Touch ID or this Mac's password to open the screen of {machine}. Nothing was opened.":
    "Bestätige mit Touch ID oder dem Passwort dieses Mac, um den Bildschirm von {machine} zu öffnen. Es wurde nichts geöffnet.",
  "{machine} cannot read which devices it has to refuse, so nobody can view it. A person there has to turn screen sharing off and on again.":
    "{machine} kann nicht lesen, welche Geräte abgewiesen werden müssen, deshalb kann niemand den Bildschirm ansehen. Jemand vor Ort muss die Bildschirmfreigabe aus- und wieder einschalten.",
};
