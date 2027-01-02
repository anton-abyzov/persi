import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessEs: PhraseCatalog = {
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "Sus agentes podrían entonces iniciar hilos en {here}. Nada cambia hasta que lo permitas.",
  "Choose Allow… on {there}. Its card in Settings > Machines follows it.":
    "Elige «Permitir…» en {there}. Su tarjeta en Ajustes > Equipos muestra el estado.",
  "{here} can't start work on {there} any more": "{here} ya no puede iniciar trabajo en {there}",
  "{here} can start work on {there} only until {date}":
    "{here} solo puede iniciar trabajo en {there} hasta el {date}",
  "Asking…": "Enviando solicitud…",
  "Ask {there}": "Pedir a {there}",
  "This access does not renew by itself.": "Este acceso no se renueva solo.",
  "Ask {there}, then choose Allow… there.": "Pídeselo a {there} y elige allí «Permitir…».",
  "On {there}, open Settings > Machines and choose Allow… on {here}'s card.":
    "En {there}, abre Ajustes > Equipos y elige «Permitir…» en la tarjeta de {here}.",
  "Ask {there} to let {here} start work there":
    "Pedir a {there} que permita a {here} iniciar trabajo allí",
  "Use a code from the terminal": "Usar un código de la terminal",
  "Only for a machine without an app window. A command in {there}'s terminal makes the code; no screen there shows one. It works once, for a few minutes, for this machine only.":
    "Solo para un equipo sin ventana de la app. Un comando en la terminal de {there} crea el código; ninguna pantalla de allí lo muestra. Sirve una vez, durante unos minutos y solo para este equipo.",
  "Code from {there}'s terminal": "Código de la terminal de {there}",
  "One of the two machines receives a key to the other for a year: terminals, files, settings and sign-ins, plus access, updates and skills, at Full access. It may use every project and sign-in there; limits set before are cleared. Change or stop it in Settings > Machines.":
    "Uno de los dos equipos recibe una clave del otro durante un año: terminales, archivos, ajustes e inicios de sesión, además de acceso, actualizaciones y habilidades, con acceso total. Puede usar todos los proyectos e inicios de sesión de allí; los límites anteriores se eliminan. Cámbialo o deténlo en Ajustes > Equipos.",
  "Asked {there} at {time}. It has not read this yet, which can take a minute.":
    "Solicitud enviada a {there} a las {time}. Aún no la ha leído; puede tardar un minuto.",
  "If nothing shows there:": "Si allí no aparece nada:",
  "{there} has the request. Choose Allow… there.":
    "{there} tiene la solicitud. Elige allí «Permitir…».",
  "{there} chose Not now. You can ask again at {time}.":
    "En {there} se eligió «Ahora no». Puedes volver a pedirlo a las {time}.",
  "Could not ask that machine. Refresh, then retry.":
    "No se pudo enviar la solicitud a ese equipo. Actualiza y vuelve a intentarlo.",
  "Could not save this answer. Try again.":
    "No se pudo guardar esta respuesta. Vuelve a intentarlo.",
  "This machine's key there does not work any more, so it cannot renew by itself. On that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "La clave de este equipo ya no funciona allí, así que no puede renovarse solo. En ese equipo, abre Ajustes > Equipos y elige «Permitir…» en la tarjeta de este equipo.",
  "That machine did not accept the code. A code works once, for a few minutes, and only for this machine. Without a code: on that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "Ese equipo no aceptó el código. Un código sirve una vez, durante unos minutos y solo para este equipo. Sin código: en ese equipo, abre Ajustes > Equipos y elige «Permitir…» en la tarjeta de este equipo.",
  "Could not save this ask on this machine. Try again.":
    "No se pudo guardar esta solicitud en este equipo. Vuelve a intentarlo.",
  "That machine has no key to this one, so it cannot read an ask. On that machine, open Settings > Machines and allow this machine there.":
    "Ese equipo no tiene una clave de este, así que no puede leer una solicitud. En ese equipo, abre Ajustes > Equipos y permite allí este equipo.",
  "It also gets a key to this machine for a year: terminals, files, settings and sign-ins, plus access, updates and skills. It may use every project and sign-in here; limits set before are cleared.":
    "También recibe una clave de este equipo durante un año: terminales, archivos, ajustes e inicios de sesión, además de acceso, actualizaciones y habilidades. Puede usar todos los proyectos e inicios de sesión de aquí; los límites anteriores se eliminan.",
  "Work access from {to} to {from} stays the same.":
    "El permiso para enviar trabajo de {to} a {from} no cambia.",
  "{from} uses a management key for {to}. New keys last a year. The key covers terminals, files, settings, sign-ins, access, updates and skills.":
    "{from} usa una clave para administrar {to}. Las claves nuevas duran un año. Abarca terminales, archivos, ajustes, inicios de sesión, acceso, actualizaciones y habilidades.",
  "Secret file transfers ask first. A saved OpenAI key for live voice can sync automatically.":
    "Se pide permiso antes de transferir archivos secretos. Una clave de OpenAI guardada para voz en directo puede sincronizarse automáticamente.",
  "No reply yet. The change may still take effect. Refresh Machines to check before trying again.":
    "Aún no hay respuesta. El cambio puede aplicarse más tarde. Actualiza Máquinas y comprueba el resultado antes de reintentar.",
  "Refresh Machines and check the result before retrying.":
    "Actualiza Máquinas y comprueba el resultado antes de reintentar.",
  "{from} asks to start work on {to}": "{from} pide iniciar trabajo en {to}",
  "Persi on {device} can now open {machine}. Agent access is unchanged.":
    "Persi en {device} ya puede abrir {machine}. El acceso de los agentes no cambia.",
  "These codes let this app open the machines above. Agent access is unchanged.":
    "Estos códigos permiten a esta app abrir las máquinas anteriores. El acceso de los agentes no cambia.",
  "This code lets this app open {machine}. It does not let agents start work there.":
    "Este código permite a esta app abrir {machine}. No autoriza a los agentes a iniciar trabajo allí.",
  "Choose which machine may send work here. A device code only approves app access.":
    "Elige qué máquina puede enviar trabajo aquí. El código de dispositivo solo autoriza el acceso de la app.",
  "Agents on {from} can start threads on {to} with up to {level}.":
    "Los agentes de {from} pueden iniciar hilos en {to} con un nivel máximo de {level}.",
  "This allows every project and sign-in on {to} and clears previous limits.":
    "Esto permite usar todos los proyectos e inicios de sesión de {to} y borra los límites anteriores.",
  "Optional app connection": "Conexión opcional de la app",
  "This link lets Persi on {from} open {to}. Depending on your permissions, that includes chats, terminals, files, settings and sign-ins. Agent access is unchanged.":
    "Este enlace permite a Persi en {from} abrir {to}. Según tus permisos, incluye chats, terminales, archivos, ajustes e inicios de sesión. El acceso de los agentes no cambia.",
  "Saved access for {machine}": "Acceso guardado para {machine}",
  "Access is still off. Choose Allow… on {machine}’s card to review a new grant.":
    "El acceso sigue desactivado. Elige «Permitir…» en la tarjeta de {machine} para revisar un nuevo permiso.",
  "Could not verify agent access from {from} to {to}.":
    "No se pudo verificar el acceso de los agentes de {from} a {to}.",
  Optional: "Opcional",
  "Stopping…": "Deteniendo…",
  "Agent access is unchanged.": "El acceso de los agentes no cambia.",
  "Connect app": "Conectar app",
  "One way": "Un sentido",
  "Both ways": "Ambos sentidos",
  "Review this direction in Set up and repair below.":
    "Revisa este sentido en «Configurar y reparar» más abajo.",
  "Connect this app to {machine} to open its projects. Agent access is unchanged.":
    "Conecta esta app a {machine} para abrir sus proyectos. El acceso de los agentes no cambia.",
  "This app can open {machine}’s projects.": "Esta app puede abrir los proyectos de {machine}.",
  "Allow agents on {from} to start work on {to}":
    "Permitir que los agentes de {from} inicien trabajo en {to}",
  "Let {from} manage {to}?": "¿Permitir que {from} administre {to}?",
  "Add lets {hereLabel} manage {machineLabel}. Allow separately lets its agents start work there.":
    "Añadir permite que {hereLabel} administre {machineLabel}. Permitir autoriza por separado a sus agentes a iniciar trabajo allí.",
  "On {machineLabel}, open Settings > Machines and choose Allow… on {hereLabel}'s card.":
    "En {machineLabel}, abre Ajustes > Máquinas y elige «Permitir…» en la tarjeta de {hereLabel}.",
  "{there} has not read this yet. Older versions of Persi cannot show requests.":
    "{there} aún no ha leído la solicitud. Las versiones antiguas de Persi no muestran solicitudes.",
  "Automatic renewal failed. Persi will retry.":
    "Falló la renovación automática. Persi lo intentará de nuevo.",
  "Expired. Choose Allow… on {machine}’s card to review a new grant.":
    "Caducado. Elige «Permitir…» en la tarjeta de {machine} para revisar un nuevo permiso.",
  "Add a management key. You can allow agent work separately.":
    "Añade una clave de administración. Puedes permitir el trabajo de los agentes por separado.",
  "Chosen sign-ins": "Inicios de sesión elegidos",
  "This removes these limits on {to}: {limits}.": "Se eliminarán estos límites en {to}: {limits}.",
  "Remove limits and allow": "Quitar límites y permitir",
  "Stop {from} starting work on {to}?": "¿Impedir que {from} inicie trabajo en {to}?",
  "To undo, choose Allow… on {machine}’s card.":
    "Para deshacerlo, elige Permitir… en la tarjeta de {machine}.",
  "{from} stopped sending work. {to} did not reply. Access stays listed there until it expires. Revoke it on {to} under Settings > Machines > Who can run work here.":
    "{from} dejó de enviar trabajo. {to} no respondió. El acceso seguirá en la lista hasta que caduque. Revócalo en {to}, en Ajustes > Máquinas > Quién puede ejecutar trabajo aquí.",
  "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.":
    "Persi tratará {from} como tu propio equipo. Podrá reenviar trabajo de otro equipo a {to} y podría obtener permiso para gestionar las tareas programadas allí.",
  "Making a new key can lift a previous stop. Old sessions stay revoked.":
    "Crear una clave nueva puede levantar un bloqueo anterior. Las sesiones antiguas siguen revocadas.",
  "This gives access to every project and sign-in on {to} and can clear existing limits.":
    "Esto da acceso a todos los proyectos e inicios de sesión de {to} y puede eliminar los límites existentes.",
  "Pair and clear limits": "Vincular y quitar límites",
  "{from} can manage {to}. Check agent access on the machine card.":
    "{from} puede administrar {to}. Revisa el acceso de los agentes en la tarjeta del equipo.",
  "{machine} now answers at its new address.": "{machine} ya responde en su nueva dirección.",
  "A join line lets the chosen machine manage this one. Allow agent work separately.":
    "La línea de vinculación permite al equipo elegido administrar este equipo. Autoriza el trabajo de los agentes por separado.",
  "This line lets {from} manage {to} once added. Keep it private.":
    "Cuando se añada esta línea, {from} podrá administrar {to}. Mantenla en privado.",
  "Agents here can already start work on {machines}. To manage a new machine from here, make the line on that machine and paste it here.":
    "Los agentes de aquí ya pueden iniciar trabajo en {machines}. Para administrar un equipo nuevo desde aquí, crea la línea allí y pégala aquí.",
  "Allow agent work separately. A new key can clear existing limits.":
    "Autoriza el trabajo de los agentes por separado. Una clave nueva puede quitar los límites existentes.",
  "Ends {date}. It does not renew by itself.": "Termina el {date}. No se renueva por sí solo.",
  "Agents on {here} can start work on {there} with {level}.":
    "Los agentes de {here} pueden empezar trabajo en {there} con {level}.",
  "Agents on {here} can start work on {there}.":
    "Los agentes de {here} pueden empezar trabajo en {there}.",
  "This access ends {date}.": "Este acceso termina el {date}.",
  "Extend starts a new term now. {there} sets its length, normally 30 days. It replaces the time left and does not add to it.":
    "Prolongar inicia ahora un plazo nuevo. {there} fija su duración, normalmente 30 días. Sustituye el tiempo restante y no se suma a él.",
  "Nobody has to approve it on {there}, and work already running there continues.":
    "Nadie tiene que aprobarlo en {there}, y el trabajo que ya está en marcha allí continúa.",
  "{here} does not renew this access by itself, so it ends unless you extend it. Screen sharing and remote unlock have their own dates and do not change.":
    "{here} no renueva este acceso por sí solo, así que termina si no lo prolongas. Compartir pantalla y el desbloqueo remoto tienen sus propias fechas y no cambian.",
  "Extended. {here} can start work on {there} until {date}.":
    "Prolongado. {here} puede empezar trabajo en {there} hasta el {date}.",
  "Extended. {here} can start work on {there}.":
    "Prolongado. {here} puede empezar trabajo en {there}.",
  "Before this it ended {date}.": "Antes terminaba el {date}.",
  "This access changed less than a minute ago, so this change was not sent. Check the end date on this line and try again in a minute if it is still the old one.":
    "Este acceso cambió hace menos de un minuto, así que este cambio no se envió. Revisa la fecha de fin en esta línea y vuelve a intentarlo en un minuto si sigue siendo la anterior.",
  "Extended {here}'s access to {there}": "Acceso de {here} a {there} prolongado",
  "Extend now": "Prolongar ahora",
  "This access changed less than a minute ago. It ends {date}.":
    "Este acceso cambió hace menos de un minuto. Termina el {date}.",
  "This access changed less than a minute ago.": "Este acceso cambió hace menos de un minuto.",
  "Access can change once a minute, so there is nothing more to send now.":
    "El acceso puede cambiar una vez por minuto, así que ahora no hay nada más que enviar.",
  "Asking {there} for a new term…": "Pidiendo a {there} un plazo nuevo…",
  "Still waiting for {there}. On a slow connection this can take more than a minute. You can close this: the line shows the result.":
    "Seguimos esperando a {there}. Con una conexión lenta puede tardar más de un minuto. Puedes cerrar esto: la línea muestra el resultado.",
  "{here} has no working key on {there}, so this needs a one-time code made on {there}. Paste it under this line first. Work already running there continues.":
    "{here} no tiene una clave que funcione en {there}, así que hace falta un código de un solo uso creado en {there}. Pégalo primero debajo de esta línea. El trabajo que ya está en marcha allí continúa.",
  "That change did not go through. Refresh Machines and check this line before trying again.":
    "Ese cambio no se aplicó. Actualiza Equipos y revisa esta línea antes de volver a intentarlo.",
};
