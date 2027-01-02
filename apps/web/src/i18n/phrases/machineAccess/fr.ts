import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessFr: PhraseCatalog = {
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "Ses agents pourraient alors lancer des fils sur {here}. Rien ne change tant que vous n’autorisez pas.",
  "Choose Allow… on {there}. Its card in Settings > Machines follows it.":
    "Choisissez « Autoriser… » sur {there}. Sa carte dans Réglages > Machines indique où en est la demande.",
  "{here} can't start work on {there} any more":
    "{here} ne peut plus lancer de travail sur {there}",
  "{here} can start work on {there} only until {date}":
    "{here} ne peut lancer du travail sur {there} que jusqu’au {date}",
  "Asking…": "Envoi de la demande…",
  "Ask {there}": "Demander à {there}",
  "This access does not renew by itself.": "Cet accès ne se renouvelle pas tout seul.",
  "Ask {there}, then choose Allow… there.": "Demandez à {there}, puis choisissez-y « Autoriser… ».",
  "On {there}, open Settings > Machines and choose Allow… on {here}'s card.":
    "Sur {there}, ouvrez Réglages > Machines et choisissez « Autoriser… » sur la carte de {here}.",
  "Ask {there} to let {here} start work there":
    "Demander à {there} de laisser {here} y lancer du travail",
  "Use a code from the terminal": "Utiliser un code du terminal",
  "Only for a machine without an app window. A command in {there}'s terminal makes the code; no screen there shows one. It works once, for a few minutes, for this machine only.":
    "Uniquement pour une machine sans fenêtre de l’app. Une commande dans le terminal de {there} crée le code ; aucun écran ne l’y affiche. Il sert une fois, pendant quelques minutes, et pour cette machine seulement.",
  "Code from {there}'s terminal": "Code du terminal de {there}",
  "One of the two machines receives a key to the other for a year: terminals, files, settings and sign-ins, plus access, updates and skills, at Full access. It may use every project and sign-in there; limits set before are cleared. Change or stop it in Settings > Machines.":
    "L’une des deux machines reçoit une clé de l’autre pour un an : terminaux, fichiers, réglages et connexions, plus l’accès, les mises à jour et les compétences, avec un accès complet. Elle peut y utiliser tous les projets et toutes les connexions ; les limites fixées avant sont supprimées. Modifiez ou arrêtez cela dans Réglages > Machines.",
  "Asked {there} at {time}. It has not read this yet, which can take a minute.":
    "Demande envoyée à {there} à {time}. Elle n’a pas encore été lue, cela peut prendre une minute.",
  "If nothing shows there:": "Si rien ne s’y affiche :",
  "{there} has the request. Choose Allow… there.":
    "{there} a reçu la demande. Choisissez-y « Autoriser… ».",
  "{there} chose Not now. You can ask again at {time}.":
    "« Pas maintenant » a été choisi sur {there}. Vous pourrez redemander à {time}.",
  "Could not ask that machine. Refresh, then retry.":
    "Impossible d’envoyer la demande à cette machine. Actualisez, puis réessayez.",
  "Could not save this answer. Try again.": "Impossible d’enregistrer cette réponse. Réessayez.",
  "This machine's key there does not work any more, so it cannot renew by itself. On that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "La clé de cette machine ne fonctionne plus là-bas, elle ne peut donc pas renouveler l’accès elle-même. Sur l’autre machine, ouvrez Réglages > Machines et choisissez « Autoriser… » sur la carte de cette machine.",
  "That machine did not accept the code. A code works once, for a few minutes, and only for this machine. Without a code: on that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "L’autre machine n’a pas accepté le code. Un code sert une fois, pendant quelques minutes, et pour cette machine seulement. Sans code : sur l’autre machine, ouvrez Réglages > Machines et choisissez « Autoriser… » sur la carte de cette machine.",
  "Could not save this ask on this machine. Try again.":
    "Impossible d’enregistrer cette demande sur cette machine. Réessayez.",
  "That machine has no key to this one, so it cannot read an ask. On that machine, open Settings > Machines and allow this machine there.":
    "L’autre machine n’a pas de clé de celle-ci, elle ne peut donc pas lire une demande. Sur l’autre machine, ouvrez Réglages > Machines et autorisez-y cette machine.",
  "It also gets a key to this machine for a year: terminals, files, settings and sign-ins, plus access, updates and skills. It may use every project and sign-in here; limits set before are cleared.":
    "Il reçoit aussi une clé de cette machine pour un an : terminaux, fichiers, réglages et connexions, plus l’accès, les mises à jour et les compétences. Elle peut utiliser tous les projets et toutes les connexions ici ; les limites fixées avant sont supprimées.",
  "Work access from {to} to {from} stays the same.":
    "Les droits pour lancer du travail depuis {to} sur {from} restent inchangés.",
  "{from} uses a management key for {to}. New keys last a year. The key covers terminals, files, settings, sign-ins, access, updates and skills.":
    "{from} utilise une clé d’administration de {to}. Les nouvelles clés sont valables un an. Elle couvre les terminaux, fichiers, réglages, connexions, accès, mises à jour et compétences.",
  "Secret file transfers ask first. A saved OpenAI key for live voice can sync automatically.":
    "Le transfert de fichiers secrets nécessite votre accord. Une clé OpenAI enregistrée pour la voix en direct peut se synchroniser automatiquement.",
  "No reply yet. The change may still take effect. Refresh Machines to check before trying again.":
    "Pas encore de réponse. Le changement peut encore prendre effet. Actualisez Machines et vérifiez avant de réessayer.",
  "Refresh Machines and check the result before retrying.":
    "Actualisez Machines et vérifiez le résultat avant de réessayer.",
  "{from} asks to start work on {to}": "{from} demande à lancer du travail sur {to}",
  "Persi on {device} can now open {machine}. Agent access is unchanged.":
    "Persi sur {device} peut maintenant ouvrir {machine}. Les droits des agents restent inchangés.",
  "These codes let this app open the machines above. Agent access is unchanged.":
    "Ces codes permettent à cette app d’ouvrir les machines ci-dessus. Les droits des agents restent inchangés.",
  "This code lets this app open {machine}. It does not let agents start work there.":
    "Ce code permet à cette app d’ouvrir {machine}. Il ne permet pas aux agents d’y lancer du travail.",
  "Choose which machine may send work here. A device code only approves app access.":
    "Choisissez la machine qui peut envoyer du travail ici. Un code d’appareil autorise uniquement l’accès de l’app.",
  "Agents on {from} can start threads on {to} with up to {level}.":
    "Les agents de {from} peuvent ouvrir des fils sur {to} avec au maximum le niveau {level}.",
  "This allows every project and sign-in on {to} and clears previous limits.":
    "Cela autorise tous les projets et connexions sur {to} et supprime les limites précédentes.",
  "Optional app connection": "Connexion facultative de l’app",
  "This link lets Persi on {from} open {to}. Depending on your permissions, that includes chats, terminals, files, settings and sign-ins. Agent access is unchanged.":
    "Ce lien permet à Persi sur {from} d’ouvrir {to}. Selon vos droits, cela inclut les discussions, terminaux, fichiers, réglages et connexions. Les droits des agents restent inchangés.",
  "Saved access for {machine}": "Accès enregistré pour {machine}",
  "Access is still off. Choose Allow… on {machine}’s card to review a new grant.":
    "L’accès reste désactivé. Choisissez « Autoriser… » sur la fiche de {machine} pour examiner une nouvelle autorisation.",
  "Could not verify agent access from {from} to {to}.":
    "Impossible de vérifier les droits des agents de {from} sur {to}.",
  Optional: "Facultatif",
  "Stopping…": "Arrêt en cours…",
  "Agent access is unchanged.": "Les droits des agents restent inchangés.",
  "Connect app": "Connecter l’app",
  "One way": "Un sens",
  "Both ways": "Les deux sens",
  "Review this direction in Set up and repair below.":
    "Vérifiez ce sens sous « Configurer et réparer » ci-dessous.",
  "Connect this app to {machine} to open its projects. Agent access is unchanged.":
    "Connectez cette app à {machine} pour ouvrir ses projets. Les droits des agents restent inchangés.",
  "This app can open {machine}’s projects.": "Cette app peut ouvrir les projets de {machine}.",
  "Allow agents on {from} to start work on {to}":
    "Autoriser les agents de {from} à lancer du travail sur {to}",
  "Let {from} manage {to}?": "Autoriser {from} à gérer {to} ?",
  "Add lets {hereLabel} manage {machineLabel}. Allow separately lets its agents start work there.":
    "Ajouter permet à {hereLabel} de gérer {machineLabel}. Autoriser permet séparément à ses agents d’y lancer du travail.",
  "On {machineLabel}, open Settings > Machines and choose Allow… on {hereLabel}'s card.":
    "Sur {machineLabel}, ouvrez Réglages > Machines et choisissez « Autoriser… » sur la fiche de {hereLabel}.",
  "{there} has not read this yet. Older versions of Persi cannot show requests.":
    "{there} n’a pas encore lu la demande. Les anciennes versions de Persi ne peuvent pas afficher les demandes.",
  "Automatic renewal failed. Persi will retry.":
    "Le renouvellement automatique a échoué. Persi va réessayer.",
  "Expired. Choose Allow… on {machine}’s card to review a new grant.":
    "Accès expiré. Choisissez « Autoriser… » sur la fiche de {machine} pour examiner une nouvelle autorisation.",
  "Add a management key. You can allow agent work separately.":
    "Ajoutez une clé d’administration. Vous pouvez autoriser le travail des agents séparément.",
  "Chosen sign-ins": "Connexions choisies",
  "This removes these limits on {to}: {limits}.":
    "Ces limites seront supprimées sur {to} : {limits}.",
  "Remove limits and allow": "Supprimer les limites et autoriser",
  "Stop {from} starting work on {to}?": "Empêcher {from} de lancer du travail sur {to} ?",
  "To undo, choose Allow… on {machine}’s card.":
    "Pour annuler, choisissez Autoriser… sur la fiche de {machine}.",
  "{from} stopped sending work. {to} did not reply. Access stays listed there until it expires. Revoke it on {to} under Settings > Machines > Who can run work here.":
    "{from} a cessé d’envoyer du travail. {to} n’a pas répondu. L’accès y reste affiché jusqu’à son expiration. Révoquez-le sur {to} dans Réglages > Machines > Qui peut travailler ici.",
  "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.":
    "Persi considérera {from} comme votre propre machine. Elle pourra transmettre à {to} du travail venant d’une autre machine et pourra obtenir le droit d’y gérer les tâches planifiées.",
  "Making a new key can lift a previous stop. Old sessions stay revoked.":
    "Créer une clé peut lever un blocage antérieur. Les anciennes sessions restent révoquées.",
  "This gives access to every project and sign-in on {to} and can clear existing limits.":
    "Cela donne accès à tous les projets et comptes sur {to} et peut supprimer les limites en place.",
  "Pair and clear limits": "Associer et lever les limites",
  "{from} can manage {to}. Check agent access on the machine card.":
    "{from} peut gérer {to}. Vérifiez l’accès des agents sur la fiche de la machine.",
  "{machine} now answers at its new address.": "{machine} répond à sa nouvelle adresse.",
  "A join line lets the chosen machine manage this one. Allow agent work separately.":
    "La ligne d’association permet à la machine choisie de gérer celle-ci. Autorisez le travail des agents séparément.",
  "This line lets {from} manage {to} once added. Keep it private.":
    "Une fois ajoutée, cette ligne permet à {from} de gérer {to}. Gardez-la confidentielle.",
  "Agents here can already start work on {machines}. To manage a new machine from here, make the line on that machine and paste it here.":
    "Les agents d’ici peuvent déjà lancer des tâches sur {machines}. Pour gérer une nouvelle machine depuis ici, créez la ligne sur cette machine et collez-la ici.",
  "Allow agent work separately. A new key can clear existing limits.":
    "Autorisez séparément le travail des agents. Une nouvelle clé peut lever les limites en place.",
  "Ends {date}. It does not renew by itself.":
    "Se termine le {date}. Il ne se renouvelle pas tout seul.",
  "Agents on {here} can start work on {there} with {level}.":
    "Les agents de {here} peuvent démarrer du travail sur {there} avec {level}.",
  "Agents on {here} can start work on {there}.":
    "Les agents de {here} peuvent démarrer du travail sur {there}.",
  "This access ends {date}.": "Cet accès se termine le {date}.",
  "Extend starts a new term now. {there} sets its length, normally 30 days. It replaces the time left and does not add to it.":
    "Prolonger démarre une nouvelle période maintenant. {there} en fixe la durée, normalement 30 jours. Elle remplace le temps restant et ne s’y ajoute pas.",
  "Nobody has to approve it on {there}, and work already running there continues.":
    "Personne n’a à l’approuver sur {there}, et le travail déjà en cours là-bas continue.",
  "{here} does not renew this access by itself, so it ends unless you extend it. Screen sharing and remote unlock have their own dates and do not change.":
    "{here} ne renouvelle pas cet accès tout seul : il se termine si vous ne le prolongez pas. Le partage d’écran et le déverrouillage à distance ont leurs propres dates et ne changent pas.",
  "Extended. {here} can start work on {there} until {date}.":
    "Prolongé. {here} peut démarrer du travail sur {there} jusqu’au {date}.",
  "Extended. {here} can start work on {there}.":
    "Prolongé. {here} peut démarrer du travail sur {there}.",
  "Before this it ended {date}.": "Avant, il se terminait le {date}.",
  "This access changed less than a minute ago, so this change was not sent. Check the end date on this line and try again in a minute if it is still the old one.":
    "Cet accès a changé il y a moins d’une minute, donc ce changement n’a pas été envoyé. Vérifiez la date de fin sur cette ligne et réessayez dans une minute si c’est encore l’ancienne.",
  "Extended {here}'s access to {there}": "Accès de {here} à {there} prolongé",
  "Extend now": "Prolonger maintenant",
  "This access changed less than a minute ago. It ends {date}.":
    "Cet accès a changé il y a moins d’une minute. Il se termine le {date}.",
  "This access changed less than a minute ago.": "Cet accès a changé il y a moins d’une minute.",
  "Access can change once a minute, so there is nothing more to send now.":
    "L’accès peut changer une fois par minute : il n’y a rien de plus à envoyer pour l’instant.",
  "Asking {there} for a new term…": "Demande d’une nouvelle période à {there}…",
  "Still waiting for {there}. On a slow connection this can take more than a minute. You can close this: the line shows the result.":
    "Toujours en attente de {there}. Avec une connexion lente, cela peut prendre plus d’une minute. Vous pouvez fermer ceci : la ligne affiche le résultat.",
  "{here} has no working key on {there}, so this needs a one-time code made on {there}. Paste it under this line first. Work already running there continues.":
    "{here} n’a pas de clé valide sur {there} : il faut un code à usage unique créé sur {there}. Collez-le d’abord sous cette ligne. Le travail déjà en cours là-bas continue.",
  "That change did not go through. Refresh Machines and check this line before trying again.":
    "Ce changement n’a pas abouti. Actualisez Machines et vérifiez cette ligne avant de réessayer.",
};
