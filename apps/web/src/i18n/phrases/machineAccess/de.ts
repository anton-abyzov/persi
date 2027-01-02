import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessDe: PhraseCatalog = {
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "Seine Agenten könnten dann Threads auf {here} starten. Bis du es erlaubst, ändert sich nichts.",
  "Choose Allow… on {there}. Its card in Settings > Machines follows it.":
    "Wähle auf {there} „Erlauben…“. Die Karte unter Einstellungen > Rechner zeigt den Stand.",
  "{here} can't start work on {there} any more":
    "{here} kann auf {there} keine Arbeit mehr starten",
  "{here} can start work on {there} only until {date}":
    "{here} kann auf {there} nur noch bis {date} Arbeit starten",
  "Asking…": "Anfrage läuft…",
  "Ask {there}": "{there} fragen",
  "This access does not renew by itself.": "Dieser Zugriff verlängert sich nicht von selbst.",
  "Ask {there}, then choose Allow… there.": "Frage {there} und wähle dort „Erlauben…“.",
  "On {there}, open Settings > Machines and choose Allow… on {here}'s card.":
    "Öffne auf {there} Einstellungen > Rechner und wähle auf der Karte von {here} „Erlauben…“.",
  "Ask {there} to let {here} start work there":
    "{there} bitten, {here} dort Arbeit starten zu lassen",
  "Use a code from the terminal": "Code aus dem Terminal verwenden",
  "Only for a machine without an app window. A command in {there}'s terminal makes the code; no screen there shows one. It works once, for a few minutes, for this machine only.":
    "Nur für einen Rechner ohne App-Fenster. Ein Befehl im Terminal von {there} erstellt den Code; dort zeigt ihn kein Bildschirm an. Er gilt einmal, einige Minuten lang und nur für diesen Rechner.",
  "Code from {there}'s terminal": "Code aus dem Terminal von {there}",
  "One of the two machines receives a key to the other for a year: terminals, files, settings and sign-ins, plus access, updates and skills, at Full access. It may use every project and sign-in there; limits set before are cleared. Change or stop it in Settings > Machines.":
    "Einer der beiden Rechner erhält für ein Jahr einen Schlüssel zum anderen: Terminals, Dateien, Einstellungen und Anmeldungen, dazu Zugriff, Updates und Skills, mit Vollzugriff. Er darf dort jedes Projekt und jede Anmeldung nutzen; früher gesetzte Grenzen werden aufgehoben. Ändere oder beende das unter Einstellungen > Rechner.",
  "Asked {there} at {time}. It has not read this yet, which can take a minute.":
    "{there} wurde um {time} gefragt. Die Anfrage ist dort noch nicht angekommen, das kann eine Minute dauern.",
  "If nothing shows there:": "Falls dort nichts erscheint:",
  "{there} has the request. Choose Allow… there.":
    "{there} hat die Anfrage. Wähle dort „Erlauben…“.",
  "{there} chose Not now. You can ask again at {time}.":
    "Auf {there} wurde „Nicht jetzt“ gewählt. Du kannst um {time} erneut fragen.",
  "Could not ask that machine. Refresh, then retry.":
    "Jener Rechner konnte nicht gefragt werden. Aktualisiere und versuche es noch einmal.",
  "Could not save this answer. Try again.":
    "Diese Antwort konnte nicht gespeichert werden. Versuche es noch einmal.",
  "This machine's key there does not work any more, so it cannot renew by itself. On that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "Der Schlüssel dieses Rechners funktioniert dort nicht mehr, daher kann er den Zugriff nicht selbst verlängern. Öffne auf jenem Rechner Einstellungen > Rechner und wähle auf der Karte dieses Rechners „Erlauben…“.",
  "That machine did not accept the code. A code works once, for a few minutes, and only for this machine. Without a code: on that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "Jener Rechner hat den Code nicht akzeptiert. Ein Code gilt einmal, einige Minuten lang und nur für diesen Rechner. Ohne Code: Öffne auf jenem Rechner Einstellungen > Rechner und wähle auf der Karte dieses Rechners „Erlauben…“.",
  "Could not save this ask on this machine. Try again.":
    "Diese Anfrage konnte auf diesem Rechner nicht gespeichert werden. Versuche es noch einmal.",
  "That machine has no key to this one, so it cannot read an ask. On that machine, open Settings > Machines and allow this machine there.":
    "Jener Rechner hat keinen Schlüssel zu diesem und kann daher keine Anfrage lesen. Öffne auf jenem Rechner Einstellungen > Rechner und erlaube dort diesen Rechner.",
  "It also gets a key to this machine for a year: terminals, files, settings and sign-ins, plus access, updates and skills. It may use every project and sign-in here; limits set before are cleared.":
    "Es erhält außerdem für ein Jahr einen Schlüssel zu diesem Rechner: Terminals, Dateien, Einstellungen und Anmeldungen, dazu Zugriff, Updates und Skills. Es darf jedes Projekt und jede Anmeldung hier nutzen; früher gesetzte Grenzen werden aufgehoben.",
  "Work access from {to} to {from} stays the same.":
    "Der Arbeitszugriff von {to} auf {from} bleibt unverändert.",
  "{from} uses a management key for {to}. New keys last a year. The key covers terminals, files, settings, sign-ins, access, updates and skills.":
    "{from} nutzt einen Verwaltungsschlüssel für {to}. Neue Schlüssel gelten ein Jahr. Er umfasst Terminals, Dateien, Einstellungen, Anmeldungen, Zugriff, Updates und Skills.",
  "Secret file transfers ask first. A saved OpenAI key for live voice can sync automatically.":
    "Vor der Übertragung geheimer Dateien wird nachgefragt. Ein gespeicherter OpenAI-Schlüssel für Live-Sprache kann automatisch synchronisiert werden.",
  "No reply yet. The change may still take effect. Refresh Machines to check before trying again.":
    "Noch keine Antwort. Die Änderung kann noch wirksam werden. Aktualisiere „Rechner“ und prüfe den Stand vor einem neuen Versuch.",
  "Refresh Machines and check the result before retrying.":
    "Aktualisiere „Rechner“ und prüfe den Stand vor einem neuen Versuch.",
  "{from} asks to start work on {to}": "{from} möchte Arbeit auf {to} starten",
  "Persi on {device} can now open {machine}. Agent access is unchanged.":
    "Persi auf {device} kann jetzt {machine} öffnen. Der Agentenzugriff bleibt gleich.",
  "These codes let this app open the machines above. Agent access is unchanged.":
    "Mit diesen Codes kann diese App die obigen Rechner öffnen. Der Agentenzugriff bleibt gleich.",
  "This code lets this app open {machine}. It does not let agents start work there.":
    "Mit diesem Code kann diese App {machine} öffnen. Er erlaubt Agenten nicht, dort Arbeit zu starten.",
  "Choose which machine may send work here. A device code only approves app access.":
    "Wähle, welcher Rechner Arbeit hierher senden darf. Ein Gerätecode erlaubt nur den App-Zugriff.",
  "Agents on {from} can start threads on {to} with up to {level}.":
    "Agenten auf {from} dürfen Threads auf {to} mit höchstens „{level}“ starten.",
  "This allows every project and sign-in on {to} and clears previous limits.":
    "Damit werden alle Projekte und Anmeldungen auf {to} freigegeben und bisherige Beschränkungen aufgehoben.",
  "Optional app connection": "Optionale App-Verbindung",
  "This link lets Persi on {from} open {to}. Depending on your permissions, that includes chats, terminals, files, settings and sign-ins. Agent access is unchanged.":
    "Mit diesem Link kann Persi auf {from} den Rechner {to} öffnen. Je nach Berechtigung umfasst das Chats, Terminals, Dateien, Einstellungen und Anmeldungen. Der Agentenzugriff bleibt gleich.",
  "Saved access for {machine}": "Zugriff für {machine} gespeichert",
  "Access is still off. Choose Allow… on {machine}’s card to review a new grant.":
    "Der Zugriff ist weiterhin aus. Prüfe eine neue Freigabe über „Erlauben…“ auf der Karte von {machine}.",
  "Could not verify agent access from {from} to {to}.":
    "Der Agentenzugriff von {from} auf {to} konnte nicht geprüft werden.",
  Optional: "Optional",
  "Stopping…": "Wird gestoppt…",
  "Agent access is unchanged.": "Der Agentenzugriff bleibt gleich.",
  "Connect app": "App verbinden",
  "One way": "Eine Richtung",
  "Both ways": "Beide Richtungen",
  "Review this direction in Set up and repair below.":
    "Prüfe diese Richtung unten unter „Einrichten und reparieren“.",
  "Connect this app to {machine} to open its projects. Agent access is unchanged.":
    "Verbinde diese App mit {machine}, um die Projekte zu öffnen. Der Agentenzugriff bleibt gleich.",
  "This app can open {machine}’s projects.": "Diese App kann die Projekte von {machine} öffnen.",
  "Allow agents on {from} to start work on {to}":
    "Agenten auf {from} erlauben, Arbeit auf {to} zu starten",
  "Let {from} manage {to}?": "Darf {from} den Rechner {to} verwalten?",
  "Add lets {hereLabel} manage {machineLabel}. Allow separately lets its agents start work there.":
    "Mit „Hinzufügen“ darf {hereLabel} den Rechner {machineLabel} verwalten. „Erlauben“ lässt die Agenten dort Arbeit starten.",
  "On {machineLabel}, open Settings > Machines and choose Allow… on {hereLabel}'s card.":
    "Öffne auf {machineLabel} Einstellungen > Rechner und wähle auf der Karte von {hereLabel} „Erlauben…“.",
  "{there} has not read this yet. Older versions of Persi cannot show requests.":
    "{there} hat die Anfrage noch nicht gelesen. Ältere Persi-Versionen zeigen keine Anfragen an.",
  "Automatic renewal failed. Persi will retry.":
    "Die automatische Verlängerung ist fehlgeschlagen. Persi versucht es erneut.",
  "Expired. Choose Allow… on {machine}’s card to review a new grant.":
    "Abgelaufen. Prüfe eine neue Freigabe über „Erlauben…“ auf der Karte von {machine}.",
  "Add a management key. You can allow agent work separately.":
    "Füge einen Verwaltungsschlüssel hinzu. Du kannst die Arbeit von Agenten separat erlauben.",
  "Chosen sign-ins": "Ausgewählte Anmeldungen",
  "This removes these limits on {to}: {limits}.":
    "Diese Einschränkungen auf {to} entfallen: {limits}.",
  "Remove limits and allow": "Einschränkungen aufheben und erlauben",
  "Stop {from} starting work on {to}?": "Soll {from} keine Arbeit mehr auf {to} starten dürfen?",
  "To undo, choose Allow… on {machine}’s card.":
    "Wähle zum Rückgängigmachen auf der Karte von {machine} „Erlauben…“.",
  "{from} stopped sending work. {to} did not reply. Access stays listed there until it expires. Revoke it on {to} under Settings > Machines > Who can run work here.":
    "{from} sendet keine Arbeit mehr. {to} hat nicht geantwortet. Der Zugriff bleibt dort bis zum Ablauf aufgeführt. Widerrufe ihn auf {to} unter Einstellungen > Maschinen > Wer hier Arbeit ausführen darf.",
  "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.":
    "Persi behandelt {from} dann als deinen eigenen Rechner. Er kann Arbeit von einem anderen Rechner an {to} weiterleiten und darf dort möglicherweise Zeitpläne verwalten.",
  "Making a new key can lift a previous stop. Old sessions stay revoked.":
    "Ein neuer Schlüssel kann einen früheren Stopp aufheben. Alte Sitzungen bleiben widerrufen.",
  "This gives access to every project and sign-in on {to} and can clear existing limits.":
    "Das gibt Zugriff auf alle Projekte und Anmeldungen auf {to} und kann bestehende Grenzen aufheben.",
  "Pair and clear limits": "Koppeln und Grenzen aufheben",
  "{from} can manage {to}. Check agent access on the machine card.":
    "{from} kann {to} verwalten. Prüfe den Agentenzugriff auf der Rechnerkarte.",
  "{machine} now answers at its new address.": "{machine} antwortet unter der neuen Adresse.",
  "A join line lets the chosen machine manage this one. Allow agent work separately.":
    "Mit der Beitrittszeile kann der gewählte Rechner diesen Rechner verwalten. Erlaube Agenten ihre Arbeit separat.",
  "This line lets {from} manage {to} once added. Keep it private.":
    "Nach dem Hinzufügen kann {from} mit dieser Zeile {to} verwalten. Halte sie geheim.",
  "Agents here can already start work on {machines}. To manage a new machine from here, make the line on that machine and paste it here.":
    "Agenten hier können bereits Arbeit auf {machines} starten. Um einen neuen Rechner von hier aus zu verwalten, erstelle die Zeile dort und füge sie hier ein.",
  "Allow agent work separately. A new key can clear existing limits.":
    "Erlaube die Arbeit von Agenten separat. Ein neuer Schlüssel kann bestehende Grenzen aufheben.",
  "Ends {date}. It does not renew by itself.":
    "Endet am {date}. Er verlängert sich nicht von selbst.",
  "Agents on {here} can start work on {there} with {level}.":
    "Agenten auf {here} können Arbeit auf {there} mit {level} starten.",
  "Agents on {here} can start work on {there}.":
    "Agenten auf {here} können Arbeit auf {there} starten.",
  "This access ends {date}.": "Dieser Zugriff endet am {date}.",
  "Extend starts a new term now. {there} sets its length, normally 30 days. It replaces the time left and does not add to it.":
    "Verlängern startet jetzt eine neue Laufzeit. {there} legt ihre Länge fest, normalerweise 30 Tage. Sie ersetzt die Restzeit und wird nicht dazugerechnet.",
  "Nobody has to approve it on {there}, and work already running there continues.":
    "Auf {there} muss niemand zustimmen, und dort laufende Arbeit geht weiter.",
  "{here} does not renew this access by itself, so it ends unless you extend it. Screen sharing and remote unlock have their own dates and do not change.":
    "{here} verlängert diesen Zugriff nicht von selbst, er endet also ohne Verlängerung. Bildschirmfreigabe und Fernentsperrung haben eigene Fristen und ändern sich nicht.",
  "Extended. {here} can start work on {there} until {date}.":
    "Verlängert. {here} kann bis {date} Arbeit auf {there} starten.",
  "Extended. {here} can start work on {there}.":
    "Verlängert. {here} kann Arbeit auf {there} starten.",
  "Before this it ended {date}.": "Vorher endete er am {date}.",
  "This access changed less than a minute ago, so this change was not sent. Check the end date on this line and try again in a minute if it is still the old one.":
    "Dieser Zugriff wurde vor weniger als einer Minute geändert, deshalb wurde diese Änderung nicht gesendet. Prüfen Sie das Enddatum in dieser Zeile und versuchen Sie es in einer Minute erneut, falls es noch das alte ist.",
  "Extended {here}'s access to {there}": "Zugriff von {here} auf {there} verlängert",
  "Extend now": "Jetzt verlängern",
  "This access changed less than a minute ago. It ends {date}.":
    "Dieser Zugriff wurde vor weniger als einer Minute geändert. Er endet am {date}.",
  "This access changed less than a minute ago.":
    "Dieser Zugriff wurde vor weniger als einer Minute geändert.",
  "Access can change once a minute, so there is nothing more to send now.":
    "Der Zugriff kann einmal pro Minute geändert werden, daher gibt es jetzt nichts weiter zu senden.",
  "Asking {there} for a new term…": "{there} wird um eine neue Laufzeit gebeten…",
  "Still waiting for {there}. On a slow connection this can take more than a minute. You can close this: the line shows the result.":
    "Es wird weiter auf {there} gewartet. Bei langsamer Verbindung kann das länger als eine Minute dauern. Sie können dies schließen: Die Zeile zeigt das Ergebnis.",
  "{here} has no working key on {there}, so this needs a one-time code made on {there}. Paste it under this line first. Work already running there continues.":
    "{here} hat keinen funktionierenden Schlüssel auf {there}, daher ist ein auf {there} erstellter Einmalcode nötig. Fügen Sie ihn zuerst unter dieser Zeile ein. Dort laufende Arbeit geht weiter.",
  "That change did not go through. Refresh Machines and check this line before trying again.":
    "Diese Änderung wurde nicht übernommen. Aktualisieren Sie „Rechner“ und prüfen Sie diese Zeile, bevor Sie es erneut versuchen.",
};
