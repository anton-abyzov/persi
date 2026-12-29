import type { PhraseCatalog } from "../../phrases";

/** French: who may open another machine's screen, and taking that back (2101). */
export const screenAccessFr: PhraseCatalog = {
  "Asking {machine}…": "Interrogation de {machine}…",
  "Refused. Waiting for {machine} to delete its permissions.":
    "Refusé. {machine} doit encore supprimer ses autorisations.",
  "Take back the access of {device}": "Révoquer l’accès de {device}",
  "Take back": "Révoquer",
  "Devices that may open this screen": "Appareils autorisés à ouvrir cet écran",
  "Take back the access of {device}?": "Révoquer l’accès de {device} ?",
  "This is the device you are using. It can no longer open the screen of {machine}. Only a person at {machine} can allow it again.":
    "C’est l’appareil que vous utilisez. Il ne pourra plus ouvrir l’écran de {machine}. Seule une personne sur place, devant {machine}, peut l’autoriser à nouveau.",
  "It can no longer view, control or unlock {machine}, and an open view ends. Only a person at {machine} can allow it again.":
    "Il ne pourra plus voir, contrôler ni déverrouiller {machine}, et une vue ouverte se fermera. Seule une personne sur place, devant {machine}, peut l’autoriser à nouveau.",
  View: "Voir",
  Control: "Contrôler",
  Unlock: "Déverrouiller",
  "Login screen": "Écran de connexion",
  "Persi on {machine} is too old to show this. Update it there first.":
    "Persi sur {machine} est trop ancien pour afficher ceci. Mettez-le d’abord à jour là-bas.",
  "{machine} did not accept this device.": "{machine} n’a pas accepté cet appareil.",
  "{machine} could not be reached, so nothing is shown.":
    "{machine} est injoignable, rien n’est donc affiché.",
  "No device may open the screen of {machine} without asking.":
    "Aucun appareil ne peut ouvrir l’écran de {machine} sans demander.",
  "The Persi app on {machine} is too old to say which devices it lets in. These are its approved devices. One you take back is refused from now on.":
    "L’app Persi sur {machine} est trop ancienne pour indiquer quels appareils elle laisse entrer. Voici ses appareils approuvés. Si vous révoquez l’accès de l’un d’eux, il est refusé dès maintenant.",
  "The Persi app on {machine} did not answer. These are its approved devices. One you take back is refused from now on.":
    "L’app Persi sur {machine} n’a pas répondu. Voici ses appareils approuvés. Si vous révoquez l’accès de l’un d’eux, il est refusé dès maintenant.",
  "Nothing was taken back": "Rien n’a été révoqué",
  "Not confirmed": "Non confirmé",
  "{machine} did not answer, so {device} may still have access. Try again.":
    "{machine} n’a pas répondu, {device} a donc peut-être encore accès. Réessayez.",
  "Access taken back": "Accès révoqué",
  "{device} has to be allowed again by a person at {machine}.":
    "Une personne sur place, devant {machine}, doit autoriser à nouveau {device}.",
  "Not taken back for good": "Pas révoqué définitivement",
  "{machine} could not save it, so {device} may get in again later. Try again.":
    "{machine} n’a pas pu l’enregistrer, {device} pourrait donc entrer à nouveau plus tard. Réessayez.",
  "Refused from now on": "Refusé dès maintenant",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi is updated there.":
    "{device} ne peut pas ouvrir l’écran de {machine}. Ses autorisations seront supprimées quand Persi y sera mis à jour.",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi there answers.":
    "{device} ne peut pas ouvrir l’écran de {machine}. Ses autorisations seront supprimées quand Persi y répondra.",
  "Access taken back by {device}": "Accès révoqué depuis {device}",
  "Confirm with Touch ID or this Mac's password to open the screen of {machine}. Nothing was opened.":
    "Confirmez avec Touch ID ou le mot de passe de ce Mac pour ouvrir l’écran de {machine}. Rien n’a été ouvert.",
  "{machine} cannot read which devices it has to refuse, so nobody can view it. A person there has to turn screen sharing off and on again.":
    "{machine} ne peut pas lire quels appareils refuser, donc personne ne peut voir son écran. Une personne sur place doit désactiver puis réactiver le partage d’écran.",
};
