/**
 * The language of the interface in this browser. It does not touch messages, titles, drafts or anything else that the
 * owner or Zorro wrote, and it does not change the language Zorro answers in.
 *
 *   zorroLanguage.t("chats.unread", { count: 3 })   the text; {count} also picks between singular and plural
 *   zorroLanguage.locale                            "en", "es" or "fr": what is shown now
 *   zorroLanguage.tag                               the same with the region of this browser, such as "en-GB", for Intl
 *   zorroLanguage.choices                           every language, with its name in that language
 *   zorroLanguage.get()                             what was chosen, or "" while it follows the browser
 *   zorroLanguage.set("fr")                         keeps it and shows it, here and in the other tabs. "" follows the browser
 *   zorroLanguage.name("fr")                        a language's name in the current one
 *   zorroLanguage.date(at), .time(at), .dateTime(at)   each takes Intl.DateTimeFormat options instead of the usual ones
 *   zorroLanguage.age(at), .ago(at)                 "5m" and "5m ago"
 *   zorroLanguage.list(["a", "b"])                  "a and b"
 *   zorroLanguage.shortcut({ key: "k", shift }, mac)   the keys as they are written on the keyboard
 *   zorroLanguage.translate(root)                   fills in the marked elements of a part that was added later
 *
 * Load it in the head without "defer", before every script that uses it.
 *
 * Text that is in the HTML is marked with its key, and nothing without a mark is changed:
 *
 *   <a data-t="nav.settings">Settings</a>
 *   <button data-t-aria-label="chats.new" data-t-title="chats.new" aria-label="New chat" title="New chat"></button>
 *   <input data-t-placeholder="search.short" placeholder="Search">
 *
 * An element with children keeps its text, so words beside a child need a span of their own. Do not mark what a script
 * fills in: that script calls t(), and draws again on the window's "zorro-language" event.
 */
(() => {
  "use strict";
  if (window.zorroLanguage) return;

  const CHOICES = { en: "English", es: "Español", fr: "Français" };
  const CODES = Object.keys(CHOICES);

  /** Every text in the order of CHOICES. One that is missing is shown in English. */
  const TEXTS = {
    // Shared
    "action.cancel": ["Cancel", "Cancelar", "Annuler"],
    "action.save": ["Save", "Guardar", "Enregistrer"],
    "action.close": ["Close", "Cerrar", "Fermer"],
    "action.clear": ["Clear", "Borrar", "Effacer"],
    "action.back": ["Back", "Volver", "Retour"],
    "action.retry": ["Try again", "Reintentar", "Réessayer"],
    "action.download": ["Download", "Descargar", "Télécharger"],
    "state.loading": ["Loading…", "Cargando…", "Chargement…"],
    "state.saved": ["Saved.", "Guardado.", "Enregistré."],
    "state.unavailable": ["Unavailable", "No disponible", "Indisponible"],
    "state.failed": ["That didn’t go through. Try again.", "No se ha podido completar. Inténtalo de nuevo.", "L’opération n’a pas abouti. Réessayez."],
    "time.now": ["now", "ahora", "à l’instant"],
    "time.ago": ["{time} ago", "hace {time}", "il y a {time}"],

    // The rail and the pages
    "nav.main": ["Main", "Principal", "Principale"],
    "nav.pages": ["Pages", "Páginas", "Pages"],
    "nav.more": ["More pages", "Más páginas", "Plus de pages"],
    "nav.chat": ["Chat", "Chat", "Discussion"],
    "nav.search": ["Search", "Buscar", "Rechercher"],
    "nav.feed": ["Feed", "Novedades", "Fil"],
    "nav.ideas": ["Ideas", "Ideas", "Idées"],
    "nav.goals": ["Goals", "Objetivos", "Objectifs"],
    "nav.library": ["Library", "Biblioteca", "Bibliothèque"],
    "nav.space.add": ["Add a space", "Añadir un espacio", "Ajouter un espace"],
    "nav.space.untitled": ["Untitled space", "Espacio sin título", "Espace sans titre"],
    "nav.settings": ["Settings", "Ajustes", "Réglages"],
    "nav.shortcuts": ["Shortcuts", "Atajos", "Raccourcis"],
    "nav.desk": ["Desk", "Escritorio", "Bureau"],
    "nav.actions": ["Actions", "Acciones", "Actions"],
    "nav.approvals": ["Approvals", "Aprobaciones", "Approbations"],
    "nav.tasks": ["Tasks", "Tareas", "Tâches"],
    "nav.files": ["Files", "Archivos", "Fichiers"],
    "nav.knowledge": ["Knowledge", "Conocimientos", "Connaissances"],
    "nav.skills": ["Skills", "Habilidades", "Compétences"],
    "nav.workspace": ["Workspace", "Espacio de trabajo", "Espace de travail"],
    "nav.computer": ["Computer", "Ordenador", "Ordinateur"],
    "nav.connections": ["Connections", "Conexiones", "Connexions"],
    "nav.channels": ["Channels", "Canales", "Canaux"],
    "nav.preferences": ["Preferences", "Preferencias", "Préférences"],
    "nav.feedback": ["Feedback", "Comentarios", "Commentaires"],

    // The chat list
    "chats.region": ["Chats and pages", "Chats y páginas", "Discussions et pages"],
    "chats.main": ["Main chat", "Chat principal", "Discussion principale"],
    "chats.side": ["Side chats", "Chats secundarios", "Discussions secondaires"],
    "chats.new": ["New chat", "Nuevo chat", "Nouvelle discussion"],
    "chats.archived": ["Archived", "Archivados", "Archivées"],
    "chats.archived.region": ["Archived chats", "Chats archivados", "Discussions archivées"],
    "chats.back": ["Back to chats", "Volver a los chats", "Retour aux discussions"],
    "chats.pinned": ["Pinned", "Fijado", "Épinglée"],
    "chats.unread": [
      "{count} unread",
      { one: "{count} sin leer", other: "{count} sin leer" },
      { one: "{count} non lu", other: "{count} non lus" },
    ],
    "chats.empty": ["Nothing yet", "Nada todavía", "Rien pour l’instant"],
    "chats.working": ["Working…", "Trabajando…", "En cours…"],
    "chats.you": ["You: {text}", "Tú: {text}", "Vous\u00a0: {text}"],
    "chats.options": ["Options for {title}", "Opciones de {title}", "Options de {title}"],
    "chats.width": ["Width of the chat list", "Ancho de la lista de chats", "Largeur de la liste des discussions"],
    "chats.width.help": [
      "Drag, or use the arrow keys. Double-click or Enter resets.",
      "Arrastra o usa las flechas. Doble clic o Intro restablece el ancho.",
      "Faites glisser ou utilisez les flèches. Un double-clic ou Entrée rétablit la largeur.",
    ],
    "chats.menu.fresh": ["Start a fresh context", "Empezar un contexto nuevo", "Commencer un nouveau contexte"],
    "chats.menu.summarise": ["Summarise earlier messages for Zorro", "Resumir los mensajes anteriores para Zorro", "Résumer les messages précédents pour Zorro"],
    "chats.menu.rename": ["Rename", "Cambiar nombre", "Renommer"],
    "chats.menu.pin": ["Pin", "Fijar", "Épingler"],
    "chats.menu.unpin": ["Unpin", "Dejar de fijar", "Désépingler"],
    "chats.menu.unread": ["Mark as unread", "Marcar como no leído", "Marquer comme non lue"],
    "chats.menu.archive": ["Archive", "Archivar", "Archiver"],
    "chats.menu.restore": ["Restore from archive", "Sacar del archivo", "Sortir des archives"],
    "chats.menu.delete": ["Delete chat", "Eliminar chat", "Supprimer la discussion"],
    "chats.rename.title": ["Rename chat", "Cambiar nombre del chat", "Renommer la discussion"],
    "chats.rename.label": ["Name", "Nombre", "Nom"],
    "chats.delete.title": ["Delete “{title}”?", "¿Eliminar «{title}»?", "Supprimer «\u00a0{title}\u00a0»\u00a0?"],
    "chats.delete.about": [
      "It leaves every list and search, and anything Zorro is doing in it stops. This cannot be undone.",
      "Desaparece de todas las listas y búsquedas, y se detiene lo que Zorro esté haciendo en él. No se puede deshacer.",
      "Elle disparaît de toutes les listes et recherches, et ce que Zorro y fait s’arrête. Cette action est irréversible.",
    ],

    // The conversation
    "chat.agent.idle": ["Idle", "Inactivo", "Inactif"],
    "chat.agent.working": ["Working", "Trabajando", "Au travail"],
    "chat.agent.waiting": ["Waiting", "En espera", "En attente"],
    "chat.call": ["Call", "Llamar", "Appeler"],
    "chat.options": ["Chat options", "Opciones del chat", "Options de la discussion"],
    "chat.message": ["Message Zorro", "Escribe a Zorro", "Écrire à Zorro"],
    "chat.send": ["Send", "Enviar", "Envoyer"],
    "chat.stop": ["Stop", "Detener", "Arrêter"],
    "chat.sending": ["Sending…", "Enviando…", "Envoi…"],
    "chat.sent": ["Sent", "Enviado", "Envoyé"],
    "chat.thinking": ["Thinking…", "Pensando…", "Réflexion…"],
    "chat.reconnecting": ["Reconnecting…", "Reconectando…", "Reconnexion…"],
    "chat.earlier": ["Earlier messages", "Mensajes anteriores", "Messages précédents"],
    "chat.latest": ["↓ Latest", "↓ Más recientes", "↓ Plus récents"],
    "chat.files": [
      { one: "{count} file", other: "{count} files" },
      { one: "{count} archivo", other: "{count} archivos" },
      { one: "{count} fichier", other: "{count} fichiers" },
    ],
    "chat.reply": ["Reply", "Responder", "Répondre"],
    "chat.reply.label": ["Reply to this message", "Responder a este mensaje", "Répondre à ce message"],
    "chat.reply.cancel": ["Cancel reply", "Cancelar respuesta", "Annuler la réponse"],
    "chat.reply.error": ["Couldn’t load the original message.", "No se pudo cargar el mensaje original.", "Impossible de charger le message d’origine."],
    "chat.reply.lost": ["The original message is unavailable. Your draft is now a new message.", "El mensaje original ya no está disponible. Tu borrador es ahora un mensaje nuevo.", "Le message d’origine est indisponible. Votre brouillon est désormais un nouveau message."],
    "chat.reply.self": ["Replying to yourself: {text}", "Respondes a tu mensaje: {text}", "Réponse à votre message\u00a0: {text}"],
    "chat.reply.zorro": ["Replying to Zorro: {text}", "Respondes a Zorro: {text}", "Réponse à Zorro\u00a0: {text}"],
    "chat.message.options": ["Message options", "Opciones del mensaje", "Options du message"],
    "chat.message.copy": ["Copy text", "Copiar texto", "Copier le texte"],
    "chat.message.copied": ["Copied.", "Copiado.", "Copié."],
    "chat.message.hide": ["Hide from Zorro", "Ocultar a Zorro", "Masquer à Zorro"],
    "chat.message.show": ["Let Zorro see it again", "Permitir que Zorro lo vea de nuevo", "Laisser Zorro le revoir"],
    "chat.message.hidden": ["Hidden from Zorro", "Oculto para Zorro", "Masqué à Zorro"],
    "chat.message.delete": ["Delete message", "Eliminar mensaje", "Supprimer le message"],
    "chat.branch": ["Continue in side chat", "Continuar en un chat secundario", "Continuer dans une discussion secondaire"],
    "chat.branch.opening": ["Opening a side chat…", "Abriendo un chat secundario…", "Ouverture d’une discussion secondaire…"],
    "chat.send.unsure": [
      "Send unconfirmed. Check the chat before retrying.",
      "No se ha confirmado el envío. Revisa el chat antes de volver a intentarlo.",
      "Envoi non confirmé. Vérifiez la discussion avant de réessayer.",
    ],
    "chat.send.dismiss": ["Dismiss send warning", "Cerrar el aviso de envío", "Masquer l’avertissement d’envoi"],
    "chat.branch.unsure": [
      "Couldn’t confirm the side chat. Check the chat list before trying again.",
      "No se ha podido confirmar el chat secundario. Mira la lista de chats antes de intentarlo de nuevo.",
      "La discussion secondaire n’a pas pu être confirmée. Vérifiez la liste des discussions avant de réessayer.",
    ],
    "chat.branch.from": ["Continued from", "Continuación de", "Suite de"],
    "chat.branch.gone": [
      "The message this chat continues from is no longer available.",
      "El mensaje del que parte este chat ya no está disponible.",
      "Le message dont part cette discussion n’est plus disponible.",
    ],
    "chat.channel": [
      "This chat is in {provider}, so write there. To go on here, open a message’s options and continue in a side chat.",
      "Este chat está en {provider}: escribe allí. Para seguir aquí, abre las opciones de un mensaje y continúa en un chat secundario.",
      "Cette discussion est dans {provider}\u00a0: écrivez là-bas. Pour poursuivre ici, ouvrez les options d’un message et continuez dans une discussion secondaire.",
    ],
    "chat.channel.manage": ["Manage channels", "Gestionar canales", "Gérer les canaux"],
    "chat.approvals": ["Waiting for your approval", "Pendiente de tu aprobación", "En attente de votre approbation"],
    "chat.approvals.count": [
      { one: "{count} request needs your approval", other: "{count} requests need your approval" },
      { one: "{count} solicitud necesita tu aprobación", other: "{count} solicitudes necesitan tu aprobación" },
      { one: "{count} demande attend votre approbation", other: "{count} demandes attendent votre approbation" },
    ],
    "chat.actions.count": [
      { one: "{count} action needs your approval", other: "{count} actions need your approval" },
      { one: "{count} acción necesita tu aprobación", other: "{count} acciones necesitan tu aprobación" },
      { one: "{count} action attend votre approbation", other: "{count} actions attendent votre approbation" },
    ],
    "chat.welcome": ["What’s on your mind?", "¿Qué tienes en mente?", "À quoi pensez-vous\u00a0?"],
    "chat.welcome.plan": ["Plan my day", "Planificar mi día", "Planifier ma journée"],
    "chat.welcome.reminder": ["Set a reminder", "Crear un recordatorio", "Créer un rappel"],
    "chat.welcome.goal": ["Start a goal", "Empezar un objetivo", "Commencer un objectif"],

    // Search: in the chat list, and finder.js over everything
    "search.short": ["Search", "Buscar", "Rechercher"],
    "search.messages": ["Search messages", "Buscar mensajes", "Rechercher dans les messages"],
    "search.here": ["Only in this chat", "Solo en este chat", "Seulement dans cette discussion"],
    "search.everything": ["Search everything", "Buscar en todo", "Rechercher partout"],
    "search.sources": ["Search {sources}", "Buscar en {sources}", "Rechercher\u00a0: {sources}"],
    "search.clear": ["Clear search", "Borrar búsqueda", "Effacer la recherche"],
    "search.searching": ["Searching…", "Buscando…", "Recherche…"],
    "search.failed": ["Search didn’t work. Try again.", "La búsqueda no ha funcionado. Inténtalo de nuevo.", "La recherche a échoué. Réessayez."],
    "search.failed.sources": ["Couldn’t search {sources}.", "No se ha podido buscar en {sources}.", "Recherche impossible\u00a0: {sources}."],
    "search.results": ["Results", "Resultados", "Résultats"],
    "search.recent": ["Recent chats", "Chats recientes", "Discussions récentes"],
    "search.none": ["Nothing found.", "No se ha encontrado nada.", "Aucun résultat."],
    "search.none.messages": ["No messages found.", "No se han encontrado mensajes.", "Aucun message trouvé."],
    "search.none.chats": ["No chats yet.", "Todavía no hay chats.", "Aucune discussion pour l’instant."],
    "search.more": ["More results", "Más resultados", "Plus de résultats"],
    "search.narrow": ["Best matches. Add a word to narrow them down.", "Mejores coincidencias. Añade una palabra para acotarlas.", "Meilleurs résultats. Ajoutez un mot pour préciser."],
    "search.help": [
      "Type to search. ↑ ↓ to choose, Enter to open.",
      "Escribe para buscar. ↑ ↓ para elegir, Intro para abrir.",
      "Saisissez du texte pour rechercher. ↑ ↓ pour choisir, Entrée pour ouvrir.",
    ],
    "search.count": [
      { one: "{count} result", other: "{count} results" },
      { one: "{count} resultado", other: "{count} resultados" },
      { one: "{count} résultat", other: "{count} résultats" },
    ],
    "search.by.you": ["You in {title}", "Tú en {title}", "Vous dans {title}"],
    "search.by.zorro": ["Zorro in {title}", "Zorro en {title}", "Zorro dans {title}"],
    "search.kind.chat": ["Chat", "Chat", "Discussion"],
    "search.kind.message": ["Message", "Mensaje", "Message"],
    "search.kind.goal": ["Goal", "Objetivo", "Objectif"],
    "search.kind.file": ["File", "Archivo", "Fichier"],
    "search.kind.space": ["Space", "Espacio", "Espace"],
    "search.source.chats": ["chats", "chats", "discussions"],
    "search.source.goals": ["goals", "objetivos", "objectifs"],
    "search.source.files": ["files", "archivos", "fichiers"],
    "search.source.spaces": ["spaces", "espacios", "espaces"],

    // Keys, and what they do
    "key.shift": ["Shift", "Mayús", "Maj"],
    "key.ctrl": ["Ctrl", "Ctrl", "Ctrl"],
    "key.enter": ["Enter", "Intro", "Entrée"],
    "key.escape": ["Esc", "Esc", "Échap"],
    "shortcut.side": ["Show or hide side chats", "Mostrar u ocultar los chats secundarios", "Afficher ou masquer les discussions secondaires"],
    "shortcut.call": ["Start a call", "Iniciar una llamada", "Démarrer un appel"],
    "shortcut.chat": ["Open the chat", "Abrir el chat", "Ouvrir la discussion"],
    "shortcut.here": ["Search in this chat", "Buscar en este chat", "Rechercher dans cette discussion"],
    "shortcut.compose": ["Go to the message box", "Ir al cuadro de mensaje", "Aller au champ de message"],
    "shortcut.stop": ["Stop the answer", "Detener la respuesta", "Arrêter la réponse"],
    "shortcut.files": ["Search files", "Buscar archivos", "Rechercher des fichiers"],
    "shortcut.send": ["Send the message", "Enviar el mensaje", "Envoyer le message"],
    "shortcut.line": ["New line", "Nueva línea", "Nouvelle ligne"],
    "shortcut.cancel": ["Cancel a reply, dictation or live voice", "Cancelar una respuesta, el dictado o la voz en directo", "Annuler une réponse, la dictée ou la voix en direct"],
    "shortcut.settings": ["Open settings", "Abrir los ajustes", "Ouvrir les réglages"],
    "shortcut.back": ["Go back, then close", "Volver y luego cerrar", "Revenir, puis fermer"],

    // The settings window
    "settings.search": ["Search settings", "Buscar en los ajustes", "Rechercher dans les réglages"],
    "settings.categories": ["Settings categories", "Categorías de ajustes", "Catégories de réglages"],
    "settings.close": ["Close settings", "Cerrar los ajustes", "Fermer les réglages"],
    "settings.back": ["Back to {title}", "Volver a {title}", "Retour à {title}"],
    "settings.none": ["No settings found.", "No se han encontrado ajustes.", "Aucun réglage trouvé."],
    "settings.found": [
      "{count} found",
      { one: "{count} encontrado", other: "{count} encontrados" },
      { one: "{count} trouvé", other: "{count} trouvés" },
    ],
    "settings.unsaved": ["Leave without saving your changes?", "¿Salir sin guardar los cambios?", "Quitter sans enregistrer les modifications\u00a0?"],
    "settings.general": ["General", "General", "Général"],
    "settings.status": ["Server status", "Estado del servidor", "État du serveur"],
    "settings.browser": ["Browser", "Navegador", "Navigateur"],
    "settings.connectors": ["Connectors", "Conectores", "Connecteurs"],
    "settings.computer": ["Computer use", "Uso del ordenador", "Utilisation de l’ordinateur"],
    "settings.files": ["File system", "Sistema de archivos", "Système de fichiers"],
    "settings.dictation": ["Dictation", "Dictado", "Dictée"],
    "settings.wallet": ["Wallet", "Cartera", "Portefeuille"],
    "settings.passwords": ["Passwords", "Contraseñas", "Mots de passe"],
    "settings.permissions": ["Permissions", "Permisos", "Autorisations"],
    "settings.channels": ["Messaging channels", "Canales de mensajería", "Canaux de messagerie"],
    "settings.devices": ["Devices", "Dispositivos", "Appareils"],
    "settings.data": ["Data controls", "Control de datos", "Gestion des données"],
    "settings.memory": ["Download memory", "Descargar la memoria", "Télécharger la mémoire"],
    "settings.memory.about": [
      "The dated memory files, USER.md and MEMORY.md, as one JSON file. No chats.",
      "Los archivos de memoria con fecha, USER.md y MEMORY.md, en un solo archivo JSON. Sin chats.",
      "Les fichiers de mémoire datés, USER.md et MEMORY.md, en un seul fichier JSON. Sans les discussions.",
    ],
    "settings.memory.confirm": [
      "Download Zorro’s memory to this device? The file has the text of the dated memory files, USER.md and MEMORY.md, but no chats or attachments. It is not encrypted: anyone who opens it can read what Zorro remembers about you. Zorro gives it to this browser and sends it nowhere else.",
      "¿Descargar la memoria de Zorro en este dispositivo? El archivo contiene el texto de los archivos de memoria con fecha, USER.md y MEMORY.md, pero no los chats ni los adjuntos. No está cifrado: quien lo abra puede leer lo que Zorro recuerda de ti. Zorro lo entrega a este navegador y no lo envía a ningún otro sitio.",
      "Télécharger la mémoire de Zorro sur cet appareil\u00a0? Le fichier contient le texte des fichiers de mémoire datés, USER.md et MEMORY.md, mais ni les discussions ni les pièces jointes. Il n’est pas chiffré\u00a0: toute personne qui l’ouvre peut lire ce que Zorro retient de vous. Zorro le remet à ce navigateur et ne l’envoie nulle part ailleurs.",
    ],
    // The page never learns whether the file was saved, so this must not say that it was.
    "settings.download.requested": [
      "Download requested. Check your downloads.",
      "Descarga solicitada. Comprueba tus descargas.",
      "Téléchargement demandé. Vérifiez vos téléchargements.",
    ],
    "settings.memory.empty": [
      "There are no memory files to download yet.",
      "Todavía no hay archivos de memoria que descargar.",
      "Il n’y a pas encore de fichiers de mémoire à télécharger.",
    ],
    "settings.memory.odd": [
      "Zorro answered in a form that this page does not know. Nothing was downloaded.",
      "Zorro ha respondido en un formato que esta página no conoce. No se ha descargado nada.",
      "Zorro a répondu dans un format que cette page ne connaît pas. Rien n’a été téléchargé.",
    ],
    "settings.deleted": ["Deleted chats", "Chats eliminados", "Discussions supprimées"],
    "settings.deleted.about": [
      "Deleting a chat takes it out of every list and search. Its records can stay in the database on the computer that runs Zorro, and in backups. Zorro also keeps what it learned from the chat, until you forget those facts in Knowledge.",
      "Eliminar un chat lo quita de todas las listas y búsquedas. Sus registros pueden seguir en la base de datos del ordenador que ejecuta Zorro y en las copias de seguridad. Zorro también conserva lo que aprendió del chat hasta que olvides esos datos en Knowledge.",
      "Supprimer une discussion la retire de toutes les listes et recherches. Ses données peuvent rester dans la base de données de l’ordinateur qui exécute Zorro et dans les sauvegardes. Zorro garde aussi ce qu’il a appris de la discussion, jusqu’à ce que vous supprimiez ces faits dans Knowledge.",
    ],
    "settings.voice": ["Voice and avatar", "Voz y avatar", "Voix et avatar"],
    "settings.help": ["Help", "Ayuda", "Aide"],
    "settings.logout": ["Log out", "Cerrar sesión", "Se déconnecter"],
    "settings.appearance": ["Appearance", "Apariencia", "Apparence"],
    "settings.theme": ["Theme", "Tema", "Thème"],
    "settings.theme.dark": ["Dark", "Oscuro", "Sombre"],
    "settings.theme.light": ["Light", "Claro", "Clair"],
    "settings.theme.system": ["Match this device", "Igual que este dispositivo", "Comme cet appareil"],
    "settings.accent": ["Accent colour", "Color de acento", "Couleur d’accentuation"],
    "settings.size": ["Text size", "Tamaño del texto", "Taille du texte"],
    "settings.motion": ["Reduce motion", "Reducir movimiento", "Réduire les animations"],
    "settings.notifications": ["Notifications", "Notificaciones", "Notifications"],
    "settings.keyboard": ["Keyboard shortcuts", "Atajos de teclado", "Raccourcis clavier"],
    "settings.language": ["Language", "Idioma", "Langue"],
    "settings.language.interface": ["Interface language", "Idioma de la interfaz", "Langue de l’interface"],
    "settings.language.about": [
      "Kept in this browser. Some pages are only in English. It does not change the language Zorro answers in.",
      "Se guarda en este navegador. Algunas páginas solo están en inglés. No cambia el idioma en el que responde Zorro.",
      "Conservée dans ce navigateur. Certaines pages sont seulement en anglais. La langue des réponses de Zorro ne change pas.",
    ],
    "settings.language.browser": ["Follow this browser", "Igual que este navegador", "Comme ce navigateur"],
    "settings.language.speech": ["Speech language", "Idioma de la voz", "Langue de la voix"],
    "settings.language.speech.about": ["Follows your browser: {language}.", "Sigue el de tu navegador: {language}.", "Suit celle de votre navigateur\u00a0: {language}."],
  };

  // ---- The choice ----

  const KEY = "zorro.language";
  /** What the browser refused to store. It lasts until the page closes. */
  let unsaved;
  function get() {
    let value = unsaved;
    try {
      value ??= localStorage.getItem(KEY);
    } catch {
      // Storage is blocked.
    }
    return Object.hasOwn(CHOICES, value ?? "") ? value : "";
  }
  function set(code) {
    if (code !== "" && !Object.hasOwn(CHOICES, code)) throw new Error("There is no such language.");
    try {
      localStorage.setItem(KEY, code);
      unsaved = undefined;
    } catch {
      unsaved = code;
    }
    refresh();
  }

  const languageOf = (tag) => tag.toLowerCase().split("-")[0];
  /** What this browser asks for, without what Intl would refuse: some systems report "en-US@posix". */
  function wanted() {
    const tags = navigator.languages?.length ? navigator.languages : [navigator.language];
    return tags.filter((tag) => {
      try {
        return Intl.DateTimeFormat.supportedLocalesOf(tag ?? []).length > 0;
      } catch {
        return false;
      }
    });
  }

  let locale, tag;
  /** Shows the language that applies now. Says so only when it is another one than before. */
  function refresh() {
    const tags = wanted(), before = tag;
    locale = get() || (tags.map(languageOf).find((code) => Object.hasOwn(CHOICES, code)) ?? "en");
    tag = tags.find((asked) => languageOf(asked) === locale) ?? locale;
    if (tag === before) return;
    document.documentElement.lang = locale;
    if (document.readyState !== "loading") translate();
    if (before) window.dispatchEvent(new CustomEvent("zorro-language", { detail: locale }));
  }

  // ---- Texts ----

  function t(key, vars = {}) {
    if (!Object.hasOwn(TEXTS, key)) return key;
    const texts = TEXTS[key], own = texts[CODES.indexOf(locale)];
    const text = own ?? texts[0];
    const form = typeof text === "string" ? text
      : text[new Intl.PluralRules(own ? locale : "en").select(vars.count)] ?? text.other;
    // In one pass, so that braces in a title stay what they are.
    return form.replace(/\{(\w+)\}/g, (all, name) => {
      if (!Object.hasOwn(vars, name)) return all;
      return typeof vars[name] === "number" ? new Intl.NumberFormat(tag).format(vars[name]) : String(vars[name]);
    });
  }

  function translate(root = document) {
    for (const element of root.querySelectorAll("[data-t]"))
      if (!element.childElementCount) element.textContent = t(element.getAttribute("data-t"));
    for (const name of ["aria-label", "title", "placeholder"])
      for (const element of root.querySelectorAll(`[data-t-${name}]`))
        element.setAttribute(name, t(element.getAttribute(`data-t-${name}`)));
  }

  function name(code) {
    try {
      return new Intl.DisplayNames(tag, { type: "language" }).of(code);
    } catch {
      return String(code);
    }
  }
  const list = (names) => new Intl.ListFormat(tag).format(names);
  const shortcut = ({ key, shift }, mac = false) =>
    (mac ? `${shift ? "⇧" : ""}⌘` : `${t("key.ctrl")}+${shift ? `${t("key.shift")}+` : ""}`) + key.toUpperCase();

  // ---- Dates and times: `at` is what Date takes. Without a real date they give nothing. ----

  const formatter = (usual) => (at, options = usual) => {
    const date = new Date(at);
    return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat(tag, options).format(date);
  };
  const date = formatter({ dateStyle: "medium" });
  const time = formatter({ timeStyle: "short" });
  const dateTime = formatter({ dateStyle: "medium", timeStyle: "short" });

  const minutesSince = (at, now) => Math.floor((now - new Date(at).getTime()) / 60e3);
  const amount = (value, unit) =>
    new Intl.NumberFormat(tag, { style: "unit", unit, unitDisplay: "narrow" }).format(Math.floor(value));
  const HOUR = 60, DAY = 24 * HOUR, WEEK = 7 * DAY;
  const short = (minutes) => minutes < HOUR ? amount(minutes, "minute")
    : minutes < DAY ? amount(minutes / HOUR, "hour")
    : minutes < WEEK ? amount(minutes / DAY, "day") : amount(minutes / WEEK, "week");
  /** As short as it gets, for a list. After a week, the day. */
  function age(at, now = Date.now()) {
    const minutes = minutesSince(at, now);
    if (minutes < 1) return t("time.now");
    return minutes < WEEK ? short(minutes) : date(at, { month: "short", day: "numeric" });
  }
  /** After five weeks, the date. */
  function ago(at, now = Date.now()) {
    const minutes = minutesSince(at, now);
    if (minutes < 1) return t("time.now");
    return minutes < 5 * WEEK ? t("time.ago", { time: short(minutes) }) : date(at);
  }

  refresh();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => translate());
  window.addEventListener("storage", refresh); // another tab
  window.addEventListener("languagechange", refresh); // the browser's own setting
  // A phone freezes the tabs it does not show, and those may not hear of a change made meanwhile.
  window.addEventListener("pageshow", refresh);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

  window.zorroLanguage = Object.freeze({
    choices: Object.freeze(CHOICES),
    get locale() { return locale; },
    get tag() { return tag; },
    get, set, t, translate, name, list, shortcut, date, time, dateTime, age, ago,
  });
})();
