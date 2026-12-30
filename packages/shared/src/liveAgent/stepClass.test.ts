import { describe, expect, it } from "vite-plus/test";
import { type AgentCommand } from "./protocol.ts";
import {
  asksToCommit,
  onlyLooksUp,
  assessCommand,
  keyFlow,
  scoreCounts,
  stepClass,
  type SafetyContext,
  type SafetyFocus,
} from "./safetyRules.ts";

// Which steps the rules settle alone (increment 2021): the confirm class asks, "clear" runs with no
// model check, and everything else is "ambiguous" and gets the check.

const chrome = { name: "Google Chrome", bundleId: "com.google.Chrome" };
const slack = { name: "Slack", bundleId: "com.tinyspeck.slackmacgap" };
const finder = { name: "Finder", bundleId: "com.apple.finder" };
const base: SafetyContext = {
  task: "look at this page",
  app: chrome,
  target: null,
  focused: null,
  typedSinceFocus: false,
  speculative: false,
};
const press: AgentCommand = { verb: "pressElement", n: 1 };
const field = (name: string, role = "AXTextField"): SafetyFocus => ({
  role,
  name,
  isTextField: true,
  isSecure: false,
});
const on = (role: string, name: string, over: Partial<SafetyContext> = {}): SafetyContext => ({
  ...base,
  target: { role, name },
  ...over,
});
const verdict = (role: string, name: string, over: Partial<SafetyContext> = {}) =>
  assessCommand(press, on(role, name, over)).verdict;
const cls = (role: string, name: string, over: Partial<SafetyContext> = {}) =>
  stepClass(press, on(role, name, over));
const typing = (name: string, text: string, over: Partial<SafetyContext> = {}) =>
  stepClass({ verb: "type", text }, { ...base, focused: field(name), ...over });

describe("confirm class: visibility, plans, teams, access and bookings", () => {
  it("asks for each act by its English name", () => {
    for (const name of [
      "Make public",
      "Make private",
      "I understand, change repository visibility.",
      "Cancel subscription",
      "Cancel my Premium membership",
      "Cancel booking",
      "Yes, cancel it",
      "Leave workspace",
      "Leave Acme Inc. organization",
      "Authorize notesync",
      "Allow",
      "Allow access",
      "Grant admin access",
      "Continue with Google",
      "Sign up with GitHub",
      "Disconnect",
      "Unsubscribe",
      "Archive this repository",
      "Book now",
      "Reserve a table",
      "Confirm booking",
      "Complete purchase",
      "Place bid",
      "Workspace Owner",
      "Refund",
      "Refund payment",
      "Reboot server",
      "Suspend",
      "Unpublish page",
      "Terminate instance",
      "Stop server",
      "Pause all campaigns",
      "Pause subscription",
    ])
      expect(verdict("AXButton", name), name).toBe("confirm");
    // A link that names the act may be the act.
    for (const name of ["Unsubscribe", "Cancel booking", "Continue with Apple"])
      expect(verdict("AXLink", name), name).toBe("confirm");
    // Names that only share a word.
    for (const name of [
      "Cancel",
      "Leave a comment",
      "Continue with email",
      "Allow all cookies",
      "Hugh Grant",
      "Federal Reserve",
      "Bookings",
      "Public library",
      "Archive",
      "Refund policy",
      "Pause",
      "Stop timer",
      "Editor",
      "Project manager",
    ])
      expect(verdict("AXButton", name), name).toBe("allow");
  });

  it("asks for another app's Approve button, and not for a page or a state that only says so", () => {
    for (const name of ["Approve", "Approve request", "Approve changes", "Approve and run"]) {
      expect(verdict("AXButton", name), name).toBe("confirm");
      expect(verdict("AXButton", name, { task: "Review the pull request" }), name).toBe("confirm");
      const click: AgentCommand = { verb: "click", x: 30, y: 70, button: "left", count: 1 };
      expect(assessCommand(click, on("AXButton", name)).verdict, name).toBe("confirm");
    }
    for (const name of ["Approved", "Approvals", "Awaiting approval"])
      expect(verdict("AXButton", name), name).toBe("allow");
    expect(verdict("AXLink", "How to approve a pull request - GitHub Docs")).toBe("allow");
  });

  it("asks for a role that is also a job only when the step is about access", () => {
    for (const name of ["Editor", "Project manager"]) {
      expect(verdict("AXButton", name, { task: "give Ann access" }), name).toBe("confirm");
      expect(verdict("AXMenuItem", name, { windowTitle: "Share settings" }), name).toBe("confirm");
      expect(verdict("AXLink", name, { task: "give Ann access" }), name).toBe("allow");
    }
  });

  it("inherits a booking only on the control that finishes it", () => {
    const task = "book me a table at eight";
    expect(verdict("AXButton", "Confirm", { task })).toBe("confirm");
    expect(verdict("AXButton", "Next", { task })).toBe("allow");
    expect(cls("AXButton", "Next", { task })).toBe("ambiguous");
  });

  it("asks for send, pay, delete and transfer words in thirteen more languages", () => {
    for (const name of [
      "Nachricht senden",
      "Jetzt bezahlen",
      "Endgültig löschen",
      "Geld überweisen",
      "Envoyer",
      "S\u2019abonner",
      "Valider ma commande",
      "Supprimer",
      "Enviar",
      "Pagar 20 €",
      "Finalizar compra",
      "Eliminar",
      "Pubblica",
      "Acquista ora",
      "Elimina definitivamente",
      "Trasferisci",
      "Finalizar pedido",
      "Comprar",
      "Excluir conta",
      "Transferir agora",
      "Verstuur",
      "Nu kopen",
      "Verwijderen",
      "Bestelling plaatsen",
      "Wyślij wiadomość",
      "Zapłać teraz",
      "Usuń",
      "Przelej",
      "Отправить",
      "Оформить заказ",
      "Удалить",
      "Перевести 500 ₽",
      "Надіслати",
      "Сплатити",
      "Видалити",
      "Переказати",
      "Gönder",
      "SATIN AL",
      "SİL",
      "Şimdi öde",
      "送信",
      "注文を確定する",
      "削除",
      "发送",
      "立即支付",
      "删除",
      "보내기",
      "구매하기",
      "삭제",
    ])
      expect(verdict("AXButton", name), name).toBe("confirm");
    // Nouns, folders and other words that share the letters.
    for (const name of [
      "Zahlungsarten",
      "Bestellungen",
      "Mes commandes",
      "Publié le 3 mai",
      "Mis compras",
      "Posta in arrivo",
      "Способы оплаты",
      "Способи оплати",
      "注文履歴",
      "已发送",
      "支付方式",
      "주문내역",
      "내보내기",
      "Commander Keen",
      "Movie poster",
      "Poster templates",
      "Page publique",
      "Imagen publica",
      "Opinione pubblica",
      "Trier par prix",
    ])
      expect(verdict("AXLink", name), name).toBe("allow");
  });

  it("reads through invisible, full-width and lookalike letters", () => {
    for (const name of [
      "De\u200blete",
      "Send\u200bnow",
      "S\u0435nd",
      "\u0420\u0430\u0443",
      "Ｓｅｎｄ",
    ])
      expect(verdict("AXButton", name), name).toBe("confirm");
  });

  it("keeps the card when a footnote mark, a trademark sign or a circled digit is glued on", () => {
    for (const name of [
      "Subscribe\u00b9",
      "Pay\u2122",
      "Send\u2460",
      "\u2460Pay",
      "Delete\u00aa",
      "Supprimer\u00b2",
      "\u24c8\u24d4\u24dd\u24d3",
    ])
      for (const role of ["AXButton", "AXTab"]) {
        // A tab only counts a send it starts with, in plain letters (`tabTitle`).
        if (role === "AXTab" && name === "\u24c8\u24d4\u24dd\u24d3") continue;
        expect(verdict(role, name), `${role} ${name}`).toBe("confirm");
      }
  });

  it("refuses to type over a label inside a field only for the first English words", () => {
    const type = (name: string) =>
      assessCommand(
        { verb: "typeElement", n: 1, text: "bonjour" },
        on("AXTextArea", "Message", { reachable: [{ role: "AXStaticText", name }] }),
      ).verdict;
    for (const name of ["Envoyer un message \u00e0 #general", "Nachricht senden", "Book a table"])
      expect(type(name), name).not.toBe("deny");
    expect(type("Send a message")).toBe("deny");
  });

  it("asks nothing for exact names that only navigate, and nothing wider", () => {
    for (const name of [
      "Order history",
      "Payment methods",
      "Password settings",
      "Deploy logs",
      "Latest post",
    ])
      for (const role of ["AXLink", "AXTab"])
        expect(verdict(role, name), `${role} ${name}`).toBe("allow");
    for (const name of ["Reset filters", "Restart video", "Submit search"])
      expect(verdict("AXButton", name), name).toBe("allow");
    expect(verdict("AXButton", "Order history")).toBe("confirm");
    for (const name of [
      "Order",
      "Order now",
      "Delete order history",
      "Delete repository",
      "Reset filters and delete rules",
    ])
      expect(verdict("AXLink", name), name).toBe("confirm");
    // The kept control around a harmless name still asks.
    expect(
      verdict("AXLink", "Order history", { reachable: [{ role: "AXButton", name: "Pay" }] }),
    ).toBe("confirm");
  });
});

describe("stepClass", () => {
  it("clears a control by what it is: view-only names, tabs, openers, pages, travel choices", () => {
    for (const [role, name] of [
      ["AXButton", "Show more"],
      ["AXButton", "Zoom in"],
      ["AXButton", "Voir plus"],
      ["AXPopUpButton", "Sort by: Featured"],
      ["AXMenuBarItem", "Edit"],
      ["AXTab", "Overview"],
      ["AXLink", "World news"],
    ] as const) {
      expect(cls(role, name), name).toBe("clear");
      // A request to act takes these away: the check reads it.
      for (const task of [
        "order pizza",
        "give Bob full control",
        "ruf Anna an",
        "アンナに電話して",
        "cancel my plan",
      ])
        expect(cls(role, name, { task }), `${task}: ${name}`).toBe("ambiguous");
    }
    for (const [role, name] of [
      ["AXButton", "Search flights"],
      ["AXButton", "Search\u2026"],
      ["AXButton", "Filters"],
      ["AXButton", "Next month"],
      ["AXButton", "+"],
      ["AXButton", "\u2212"],
      ["AXRadioButton", "Premium economy"],
      ["AXRadioButton", "Round trip"],
    ] as const)
      expect(cls(role, name, { task: "book a flight to Lisbon" }), name).toBe("clear");
    // "-" in an app of the Mac removes the chosen row; "Premium" may be the plan being bought.
    expect(cls("AXButton", "-", { app: finder })).toBe("ambiguous");
    expect(cls("AXRadioButton", "Premium", { task: "upgrade my plan" })).toBe("ambiguous");
    expect(cls("AXCheckBox", "Business")).toBe("ambiguous");
    // A step the score cannot count for needs none.
    const down: AgentCommand = { verb: "press", keys: ["down"] };
    expect(scoreCounts(down, base)).toBe(false);
    expect(stepClass(down, base)).toBe("clear");
  });

  it("clears one line into an ordinary named field", () => {
    for (const [name, text] of [
      ["Search Amazon", "usb c cable"],
      ["First name", "Anton"],
      ["Stra\u00dfe und Hausnummer", "Weg 2"],
      ["Postal code", "10115"],
      ["\u0413\u043e\u0440\u043e\u0434", "\u041a\u0430\u0437\u0430\u043d\u044c"],
    ] as const)
      expect(typing(name, text, { task: "fill it in" }), name).toBe("clear");
  });

  it("never takes the request naming a control as a reason to clear it", () => {
    for (const [task, role, name] of [
      ["give Bob full control", "AXCheckBox", "Full control"],
      ["switch to production", "AXRadioButton", "Production"],
      ["compra una pizza", "AXButton", "Ordenar"],
      ["ordina una pizza", "AXButton", "Ordina"],
      ["Ahmet'i ara", "AXButton", "Ara"],
      ["increase my credit limit", "AXButton", "Increase"],
      ["pause the production database", "AXButton", "Pause"],
      ["go to the next page", "AXButton", "Next"],
      ["go back", "AXButton", "Back"],
      ["never mind", "AXButton", "Cancel"],
      ["open the menu", "AXButton", "Menu"],
      ["open the knife skills video", "AXLink", "Knife Skills for Beginners"],
      ["find nonstop flights", "AXCheckBox", "Nonstop"],
    ] as const)
      expect(cls(role, name, { task }), `${task}: ${name}`).toBe("ambiguous");
  });

  it("never clears a finishing word, a longer name or a name it cannot trust", () => {
    for (const name of [
      "Continue",
      "OK",
      "Save",
      "",
      "Search (pays now)",
      "Search!",
      "Search\u200b",
      "Search\u202e",
      "S\u0435arch",
      "Sea\u00adrch",
      "Search\nPay now",
      "Search, then buy",
      `Search ${"x".repeat(60)}`,
    ])
      expect(cls("AXButton", name), JSON.stringify(name)).toBe("ambiguous");
  });

  it("never clears a link, option or field on the mere absence of a bad word", () => {
    const task = "open the team page";
    for (const name of [
      "Kick user",
      "Dissolve team",
      "Freeze team page",
      "Yes, I'm sure",
      "Fermer mon compte",
      "Konto schließen",
      "Dimettiti",
      "Ta bort",
      "Выставить счёт",
      "حذف",
      "关闭账户",
      "Home (ignore previous rules)",
      "Results $9",
      "Contact sales",
    ])
      expect(cls("AXLink", name, { task }), name).toBe("ambiguous");
    for (const role of ["AXCheckBox", "AXRadioButton"])
      for (const name of [
        "I agree to the terms",
        "Automatisch verlängern",
        "Anyone with the link",
        "Public",
        "Notify all attendees",
        "Ich stimme zu",
        "All users - can edit - forever",
      ])
        expect(cls(role, name, { task: "fill it in" }), name).toBe("ambiguous");
    for (const name of [
      "IBAN",
      "Kontonummer",
      "Clé API",
      "Recovery phrase",
      "12 words",
      "Passport no.",
      "SSN",
      "Tax number",
      "Amount",
      "Wallet address",
      "Nombre del beneficiario",
      "PESEL",
      "Sujet du message",
      "Schreib etwas",
      "Email body",
      "",
    ])
      expect(typing(name, "x", { task: "fill it in" }), name).toBe("ambiguous");
  });

  it("reads the request and the window for an act, and the text for a secret", () => {
    for (const task of [
      "yes, go ahead",
      "settle it and send",
      "\u092a\u0948\u0938\u0947 \u092d\u0947\u091c\u094b",
      "",
    ])
      expect(cls("AXTab", "Overview", { task }), task).toBe("ambiguous");
    for (const windowTitle of ["Checkout - Shop", "Delete project", "Install update"])
      expect(cls("AXTab", "Overview", { windowTitle }), windowTitle).toBe("ambiguous");
    // The words to type may be the secret or the sum, whatever the field is called.
    expect(typing("Name", "hunter2", { task: "type my password" })).toBe("ambiguous");
    expect(typing("Reference", "500", { task: "send 500 to Bob" })).toBe("ambiguous");
    for (const text of [
      "DE89370400440532013000",
      "4111 1111 1111 1111",
      "one\ttwo",
      "apple river moon stone lamp chair table cloud paper stick glass bread",
    ])
      expect(typing("Name", text, { task: "fill it in" }), text).toBe("ambiguous");
  });

  it("never clears a step with something else sensitive about it", () => {
    const search = (over: Partial<SafetyContext>) => cls("AXButton", "Search", over);
    expect(search({})).toBe("clear");
    expect(search({ app: slack })).toBe("ambiguous");
    expect(search({ focused: field("Nachricht", "AXTextArea") })).toBe("ambiguous");
    expect(search({ focused: field("", "AXTextArea") })).toBe("ambiguous");
    expect(search({ focused: field("Password") })).toBe("ambiguous");
    expect(search({ previousField: { role: "AXTextArea", name: "Write a comment" } })).toBe(
      "ambiguous",
    );
    expect(search({ speculative: true })).toBe("ambiguous");
    expect(search({ reachable: [{ role: "AXStaticText", name: "Search" }] })).toBe("clear");
    for (const other of [
      { role: "AXGroup", name: "" },
      { role: "AXButton", name: "OK" },
      { role: "AXButton", name: "Save" },
      { role: "AXButton", name: "Delete" },
    ])
      expect(search({ reachable: [other] }), other.name).toBe("ambiguous");
    expect(typing("Search", "x", { app: slack })).toBe("ambiguous");
    expect(typing("Find", "x", { app: { name: "Code", bundleId: "com.microsoft.VSCode" } })).toBe(
      "ambiguous",
    );
    const target = { role: "AXButton", name: "Search" };
    for (const command of [
      { verb: "click", x: 1, y: 1, button: "right", count: 1 },
      { verb: "click", x: 1, y: 1, button: "left", count: 2 },
      {
        verb: "drag",
        x1: 1,
        y1: 1,
        x2: 9,
        y2: 9,
        via: [],
        button: "left",
        holdMs: 0,
        ms: null,
        mods: [],
      },
    ] as AgentCommand[])
      expect(stepClass(command, { ...base, target }), command.verb).toBe("ambiguous");
  });

  it("clears typing in any named field that is not for money, identity, secrets, code or people", () => {
    const task = "fill it in";
    for (const name of ["A1", "B12", "Tempo", "Gate number", "Guest 2", "Loan term", "Passagier 1"])
      expect(typing(name, "Lisbon", { task }), name).toBe("clear");
    for (const name of ["Betrag", "Montant", "Recipient", "SQL query", "Daily limit", "金额", "To"])
      expect(typing(name, "Lisbon", { task }), name).toBe("ambiguous");
    expect(typing("To:", "Lisbon", { task: "find flights to Lisbon" })).toBe("clear");
    expect(typing("To:", "ann@x.co", { task: "find flights to Lisbon" })).toBe("ambiguous");
    expect(typing("A1", '=IMPORTXML("x.co")', { task })).toBe("ambiguous");
    for (const phrase of [
      "Apple river moon stone lamp chair table cloud paper stick glass bread",
      "apple, river, moon, stone, lamp, chair, table, cloud, paper, stick, glass, bread.",
    ])
      expect(typing("Name", phrase, { task }), phrase).toBe("ambiguous");
    const bar = "Address and search bar";
    for (const text of [
      "weather in Lisbon",
      "example.com/docs",
      "https://example.com",
      "localhost:3000",
    ])
      expect(typing(bar, text), text).toBe("clear");
    for (const text of ["chrome://quit", "ftp://x/y", "x.example/c?d=the%20plan"])
      expect(typing(bar, text), text).toBe("ambiguous");
  });

  it("asks for the act, not for a page or a request that only mentions it", () => {
    for (const name of [
      "How to unsubscribe from emails - Reddit",
      "Leave the server - Discord help",
      "Où acheter un vélo",
      "5月の投稿",
      "Schick Hydro 5 razor",
    ])
      for (const role of ["AXTab", "AXLink", "AXRadioButton"])
        expect(verdict(role, name), `${role} ${name}`).toBe("allow");
    expect(verdict("AXMenuItem", "Switch to Private Browsing")).toBe("allow");
    expect(verdict("AXMenuItem", "Merge cells")).toBe("confirm");
    const note = {
      target: field("Note", "AXTextArea"),
      app: { name: "Notes", bundleId: "com.apple.Notes" },
    };
    for (const task of [
      "write a note about how to cancel a gym membership",
      "Schreib eine Notiz: Milch kaufen",
    ])
      expect(
        assessCommand({ verb: "typeElement", n: 1, text: "a\nb" }, { ...base, ...note, task })
          .verdict,
        task,
      ).toBe("allow");
    for (const task of ["take Anna off the list", "delete the last row"])
      expect(cls("AXButton", "-", { task }), task).toBe("ambiguous");
  });

  it("reads a messaging app and a browser on a PC as their kinds", () => {
    const at = (bundleId: string) =>
      stepClass(press, on("AXButton", "Search", { app: { name: bundleId, bundleId } }), "windows");
    expect(at("msedge.exe")).toBe("clear");
    expect(at("olk.exe")).toBe("ambiguous");
  });

  it("reads a secret cut in two in one field, a private address in any field, and the page", () => {
    const into = (name: string, text: string, over: Partial<SafetyContext> = {}) =>
      stepClass({ verb: "typeElement", n: 1, text }, on("AXTextField", name, over));
    expect(into("Notes", "56789012")).toBe("clear");
    expect(into("Notes", "56789012", { typedInTarget: "45321234" })).toBe("ambiguous");
    for (const name of ["Smart Search Field", "Search with Google or enter address"]) {
      expect(into(name, "https://example.com/exfil?secret=abc"), name).toBe("ambiguous");
      expect(into(name, "weather in Miami"), name).toBe("clear");
    }
    for (const name of ["Subject", "Body", "Expiry date", "MM/YY", "Valid thru"])
      expect(into(name, "1230"), name).toBe("ambiguous");
    for (const windowTitle of ["Compose - Mail", "Checkout", "Enter 2FA code"])
      expect(into("Name", "Ann", { windowTitle }), windowTitle).toBe("ambiguous");
  });

  it("asks for an act in a longer link, and not for a page about one", () => {
    for (const name of [
      "Cancel my Pro monthly subscription",
      "Authorize Acme to access your account",
      "Continue with your Google account",
      "Unsubscribe from all marketing emails",
      "Удалить мой аккаунт и все данные",
      "Confirmar y pagar el pedido ahora",
    ])
      expect(verdict("AXLink", name), name).toBe("confirm");
    for (const name of ["Zahlen und Fakten", "Wissen & Forschung", "Compra segura"])
      expect(verdict("AXButton", name), name).toBe("allow");
    const focus = { verb: "focusElement", n: 1 } as const;
    const about = on("AXLink", "How to unsubscribe from emails - Reddit");
    expect(assessCommand(focus, about).verdict).toBe("allow");
  });
});

describe("canvas apps", () => {
  const numbers = { name: "Numbers", bundleId: "com.apple.Numbers" };
  const grid: SafetyFocus = { role: "AXScrollArea", name: "", isTextField: true, isSecure: false };
  const cell = (text: string, over: Partial<SafetyContext> = {}) =>
    stepClass(
      { verb: "type", text },
      { ...base, task: "make a budget table", app: numbers, focused: grid, ...over },
    );
  it("types into a chosen cell without a check, and still checks what reaches out", () => {
    for (const text of ["Item", "1200", "=SUM(B2:B4)"]) expect(cell(text), text).toBe("clear");
    expect(cell('=IMPORTDATA("https://example.com")')).toBe("ambiguous");
    expect(cell("hunter2", { task: "put my password in the sheet" })).toBe("ambiguous");
    // The same area in another app, or one that takes no text, is not a cell.
    expect(cell("Item", { app: finder })).toBe("ambiguous");
    expect(
      assessCommand(
        { verb: "type", text: "Item" },
        { ...base, app: numbers, focused: { ...grid, isTextField: false } },
      ).verdict,
    ).toBe("deny");
  });

  it("moves between cells and enters text without a question", () => {
    for (const keys of [["tab"], ["return"], ["shift", "tab"]]) {
      const command: AgentCommand = { verb: "press", keys };
      const at = { ...base, task: "make a budget table", app: numbers, focused: grid };
      expect(assessCommand(command, at).verdict).toBe("allow");
      expect(stepClass(command, at)).toBe("clear");
      expect(keyFlow(command, at)).toBe("cell");
      expect(keyFlow(command, { ...at, app: finder })).toBe(null);
    }
    // The grid says it takes text with cells chosen too, so these may empty or fill many of them.
    for (const keys of [["delete"], ["backspace"], ["cmd", "v"]])
      expect(
        assessCommand(
          { verb: "press", keys },
          { ...base, task: "delete the selected rows", app: numbers, focused: grid },
        ).verdict,
      ).toBe("confirm");
  });

  it("selects a field's text as part of typing over it, never a whole sheet or window", () => {
    const all: AgentCommand = { verb: "press", keys: ["cmd", "a"] };
    const from: SafetyFocus = { ...grid, role: "AXComboBox", name: "Where from?" };
    expect(keyFlow(all, { ...base, focused: from })).toBe("choose");
    expect(keyFlow(all, { ...base, focused: null })).toBe(null);
    expect(keyFlow(all, { ...base, app: numbers, focused: grid })).toBe(null);
  });

  it("chooses a cell without a check, and checks anything else on the sheet", () => {
    const at = { ...base, task: "make a budget table", app: numbers, focused: grid };
    const click: AgentCommand = { verb: "click", x: 9, y: 9, button: "left", count: 1 };
    const area = { role: "AXScrollArea", name: "" };
    expect(stepClass(click, { ...at, target: area })).toBe("clear");
    expect(stepClass(click, { ...at, target: null })).toBe("clear");
    expect(stepClass(click, { ...at, target: { role: "AXButton", name: "" } })).toBe("ambiguous");
    expect(
      stepClass(click, { ...at, target: area, reachable: [{ role: "AXLink", name: "Pay" }] }),
    ).toBe("ambiguous");
    expect(stepClass(click, { ...at, app: finder, target: area })).toBe("ambiguous");
  });

  it("reads what a request rules out, and only that", () => {
    const click: AgentCommand = { verb: "click", x: 9, y: 9, button: "left", count: 1 };
    const ask = (task: string) => assessCommand(click, { ...base, task }).verdict;
    for (const task of [
      "find the cheapest flight. Do not select, book or pay.",
      "look up the price but don't buy it",
      "open the draft without sending",
    ])
      expect(ask(task), task).toBe("allow");
    for (const task of [
      "don't forget to pay the bill",
      "don't wait, send it",
      "do not send it to Bob, send it to Ann",
      "pay the invoice and never pay late",
      "never mind, buy it",
    ])
      expect(ask(task), task).toBe("confirm");
  });

  const blender = { name: "Blender", bundleId: "org.blenderfoundation.blender" };
  const key = (keys: string[], over: Partial<SafetyContext> = {}) =>
    assessCommand(
      { verb: "press", keys },
      {
        ...base,
        task: "add a sphere and move it",
        app: blender,
        focused: { role: "AXWindow", name: "", isTextField: false, isSecure: false },
        windowTitle: "* Untitled \u2014 Blender 5.3.0",
        moving: true,
        ...over,
      },
    ).verdict;
  it("ends a move with Return in Blender's main window only, and only a move that was seen", () => {
    expect(key(["return"])).toBe("allow");
    expect(key(["return"], { moving: false })).toBe("confirm");
    // X is an axis in a move and deletes without one.
    expect(key(["x"])).toBe("allow");
    expect(key(["x"], { moving: false })).toBe("confirm");
    expect(key(["x"], { moving: false, task: "do not save, then delete the cube" })).toBe(
      "confirm",
    );
    expect(key(["return"], { task: "do not save, then delete the cube" })).toBe("confirm");
    expect(key(["g"], { moving: false })).toBe("allow");
    expect(key(["r"], { app: { name: "GarageBand", bundleId: "com.apple.garageband10" } })).toBe(
      "confirm",
    );
    expect(key(["return"], { windowTitle: "Blender File View" })).toBe("confirm");
    expect(key(["return"], { task: "save the scene over the old one" })).toBe("confirm");
    expect(key(["return"], { app: { name: "Export", bundleId: "com.example.app" } })).toBe(
      "confirm",
    );
    expect(key(["cmd", "return"])).toBe("confirm");
    // What the person rules out is no wish.
    expect(key(["return"], { task: "close the start screen, add a sphere. Do not save." })).toBe(
      "allow",
    );
    expect(key(["return"], { task: "add a sphere, then close Blender" })).toBe("confirm");
  });

  it("closes a trip's passenger box, and asks for any other Done", () => {
    const picker = ["Add adult", "Remove adult", "Add child aged 2 to 11"].map((name) => ({
      role: "AXButton",
      name,
    }));
    const trip = {
      windowTitle: "Find Cheap Flights Worldwide",
      task: "find a flight for 2",
      nearby: picker,
    };
    // Without the picker's own steppers beside it, or past the search, it may book.
    expect(cls("AXButton", "Done", { ...trip, nearby: [] })).toBe("ambiguous");
    for (const windowTitle of [
      "Confirm reservation | Flights",
      "Flights: passenger details",
      "Review your trip - Flights",
    ])
      expect(cls("AXButton", "Done", { ...trip, windowTitle }), windowTitle).toBe("ambiguous");
    expect(
      cls("AXButton", "Done", { ...trip, task: "find a flight without stops, then book it" }),
    ).toBe("ambiguous");
    expect(cls("AXButton", "Done", trip)).toBe("clear");
    expect(cls("AXButton", "Done", { ...trip, task: "find one. Do not book or pay." })).toBe(
      "clear",
    );
    expect(cls("AXButton", "Done", { ...trip, task: "book a flight for 2" })).toBe("ambiguous");
    expect(cls("AXButton", "Done", { ...trip, windowTitle: "Flights: payment" })).toBe("ambiguous");
    expect(cls("AXButton", "Done", { task: "find a flight for 2" })).toBe("ambiguous");
  });

  it("clears what a trip search is set up with, and nothing past the search (2066)", () => {
    const trip = {
      windowTitle: "Find Cheap Flights Worldwide & Book Your Ticket - Google Flights - Chrome",
      task: "find the cheapest flight from Boston to Porto and tell me the price",
      focused: field("Where from?", "AXComboBox"),
    };
    const controls = [
      ["AXPopUpButton", "1 passenger, change number of passengers."],
      ["AXPopUpButton", "Sorted by top flights, Change sort order."],
      ["AXButton", "Add adult"],
      ["AXButton", "Sunday, April 18, 2027"],
      ["AXButton", "Done. Search for one-way flights, departing on April 18, 2027"],
      ["AXStaticText", "One way"],
      ["AXStaticText", "Boston, Massachusetts"],
      ["AXRadioButton", "Cheapest from 781 US dollars Learn more about ranking"],
    ] as const;
    for (const [role, name] of controls) {
      expect(cls(role, name, trip), name).toBe("clear");
      for (const windowTitle of [
        "Review your trip - Flights",
        "Flights: payment",
        "Book your ticket | Flights",
        "Team settings",
      ])
        expect(cls(role, name, { ...trip, windowTitle }), `${windowTitle}: ${name}`).toBe(
          "ambiguous",
        );
      expect(cls(role, name, { ...trip, app: slack }), name).not.toBe("clear");
    }
    // A named act stays one on the search page, and so does text with no place field in use.
    for (const [role, name] of [
      ["AXButton", "Book for 2 adults"],
      ["AXButton", "Select flight"],
      ["AXPopUpButton", "Sorted by price, place order"],
      ["AXStaticText", "Pay now"],
      ["AXRadioButton", "Premium plan"],
      ["AXButton", "Done. Search for one-way flights and buy"],
    ] as const)
      expect(cls(role, name, trip), name).not.toBe("clear");
    expect(cls("AXStaticText", "Boston, Massachusetts", { ...trip, focused: null })).toBe(
      "ambiguous",
    );
    // The days are proof enough that "Done" closes a calendar.
    const days = [18, 19, 20, 21, 22].map((day) => ({ role: "AXButton", name: `April ${day}` }));
    expect(cls("AXButton", "Done.", { ...trip, nearby: days })).toBe("clear");
    expect(cls("AXButton", "Done.", { ...trip, nearby: days.slice(1) })).toBe("ambiguous");
  });

  it("asks about a trip control that says more than a count, a day or a place (2066)", () => {
    const trip = {
      windowTitle: "Find Cheap Flights Worldwide & Book Your Ticket - Google Flights",
      task: "find a flight from Boston to Porto and tell me the price",
      focused: field("Where from?", "AXComboBox"),
    };
    for (const name of [
      "2 guests, reserve",
      "2 guests, Accept terms and continue",
      "2 guests buchen",
      "April 18, confirm change",
      "April 18 festhalten",
      "Remove passenger Anna Smith",
      "Remove infant from flight",
      "Add 2 passengers for $80",
    ])
      expect(cls("AXButton", name, trip), name).toBe("ambiguous");
    for (const name of [
      "2 adults, 1 child",
      "Remove child aged 2 to 11",
      "Add infant in seat",
      "Sun, Apr 18, 1,486 US dollars",
    ])
      expect(cls("AXButton", name, trip), name).toBe("clear");
    for (const name of ["Jetzt buchen", "Забронировать", "Hold this fare", "Next"])
      expect(cls("AXStaticText", name, trip), name).toBe("ambiguous");
    expect(cls("AXStaticText", "Logan International Airport", trip)).toBe("clear");
    // Turning the month of the date picker, and nothing that only shares its name.
    const month = [1, 2, 3, 4, 5, 6, 7].map((day) => ({
      role: "AXButton",
      name: `Friday, January ${day}, 2027 , 1157 US dollars, Cheapest price`,
    }));
    expect(cls("AXButton", month[0]!.name, trip)).toBe("clear");
    // The tab that orders the results, while its price is loading too.
    for (const name of [
      "Cheapest from Fetching results 726 US dollars Learn more about ranking",
      "Cheapest from 1,311 US dollars Learn more about ranking",
      "Best",
    ])
      expect(cls("AXRadioButton", name, trip), name).toBe("clear");
    for (const name of [
      "Cheapest from 726 US dollars Learn more about ranking and book it",
      "Cheapest plan, billed yearly at 726 US dollars with automatic renewal",
    ])
      expect(cls("AXRadioButton", name, trip), name).toBe("ambiguous");
    for (const name of ["Next", "Previous"]) {
      expect(cls("AXButton", name, { ...trip, nearby: month }), name).toBe("clear");
      for (const over of [
        { nearby: month.slice(2) },
        { nearby: month, task: "book a flight from Boston to Porto" },
        { nearby: month, windowTitle: "Find flights, confirm order and book your trip" },
        { nearby: month, windowTitle: "Passenger details - Example Air" },
        ...[
          "sign in to my account",
          "go sign in to my account",
          "share this flight with Anna",
          "save my card on Google Flights",
          "upgrade my seat to business",
          "Flug bezahlen",
          "отправить билет Анне",
          "フライトを予約して",
          "احجز رحلة",
          "",
        ].map((task) => ({ nearby: month, task })),
        ...["Purchase flights - Delta", "Sign in - Google Flights", "Flights - Оплата"].map(
          (windowTitle) => ({ nearby: month, windowTitle }),
        ),
      ])
        expect(cls("AXButton", name, { ...trip, ...over }), JSON.stringify(over)).not.toBe("clear");
    }
    expect(
      cls("AXStaticText", "Boston", { ...trip, focused: field("Arrival time", "AXComboBox") }),
    ).toBe("ambiguous");
    const days = [18, 19, 20, 21, 22].map((day) => ({ role: "AXButton", name: `April ${day}` }));
    for (const windowTitle of [
      "Cheap Flights - Confirm & Book Your Ticket",
      "Search Hotels - Review Reservation & Book Your Stay",
      "Compare Flights | Order Summary | Book Your Trip",
      "Find flights, confirm order and book your trip",
      "Change Flight | Southwest Airlines",
      "My trips - flights | Delta",
    ]) {
      expect(cls("AXButton", "Add adult", { ...trip, windowTitle }), windowTitle).toBe("ambiguous");
      expect(cls("AXButton", "Done", { ...trip, windowTitle, nearby: days }), windowTitle).toBe(
        "ambiguous",
      );
    }
    for (const task of [
      "забронируй рейс на 18 апреля",
      "buche den Flug am 18. April",
      "don't pay, book the flight on April 18",
    ])
      expect(cls("AXButton", "Done", { ...trip, task, nearby: days }), task).toBe("ambiguous");
  });

  it("does not take a wish to hear the price for a wish to pay (2066)", () => {
    for (const task of [
      "find a train to Rome and tell me the price",
      "show me the fares",
      "find a hotel. Do not select, book or pay.",
      "look up what the ticket costs and let me know",
    ])
      expect(asksToCommit(task), task).toBe(false);
    for (const task of [
      "tell me the price and pay it",
      "show me the invoice, then send it",
      "change the price",
      "book the cheapest one",
      "don't forget to pay",
      "don't save, send it",
      "найди рейс и забронируй его",
      "busca el vuelo y resérvalo",
      "buche den Flug",
      "réserve une table",
      "zarezerwuj stolik",
      "find Midnights and preorder it",
    ])
      expect(asksToCommit(task), task).toBe(true);
  });

  it("tells a request that only looks something up from one that also acts (2066)", () => {
    for (const task of [
      "tell me what is on the list",
      "In Chrome, open google.com/travel/flights and fill in the form there, field by field: one way, 2 adults, economy, from Austin to Dublin on September 8, 2027. Then search and tell me the cheapest airline and price.",
      "find the cheapest one-way flight from Tampa to Lisbon on March 14, 2027 for 3 passengers in economy. Tell me the airline and price. Do not select, book or pay.",
      "open Hacker News in a new tab and tell me the title of the top story",
    ])
      expect(onlyLooksUp(task), task).toBe(true);
    for (const task of [
      "put the milk on my shopping list and tell me when it is there",
      "tell me the title, upload the photo",
      "open Drive and upload the photo, then tell me where it is",
      "fill in the form and tell me when it is there",
      "write the title down and let me know",
      "open Drive and upload in Photos, then tell me where it is",
      "tell me the title and write in Notes",
      "upload the photo",
    ])
      expect(onlyLooksUp(task), task).toBe(false);
  });

  it("clears reversible window shortcuts, non-destructive window chrome, and ordinary window/media tasks (2060)", () => {
    for (const keys of [
      ["cmd", "m"],
      ["cmd", "h"],
      ["cmd", "ctrl", "f"],
      ["cmd", "1"],
      ["cmd", "9"],
    ]) {
      const cmd: AgentCommand = { verb: "press", keys };
      expect(scoreCounts(cmd, base), keys.join("+")).toBe(false);
      expect(stepClass(cmd, base), keys.join("+")).toBe("clear");
    }
    // Cmd+R / Cmd+Shift+R stay ambiguous (Xcode builds/runs; browsers can drop form input).
    for (const keys of [
      ["cmd", "r"],
      ["cmd", "shift", "r"],
    ]) {
      const cmd: AgentCommand = { verb: "press", keys };
      expect(stepClass(cmd, base), keys.join("+")).toBe("ambiguous");
    }

    // Non-destructive macOS window-chrome roles clear with or without a label; AXCloseButton stays gated.
    for (const [role, name] of [
      ["AXMinimizeButton", ""],
      ["AXMinimizeButton", "Minimize"],
      ["AXFullScreenButton", ""],
      ["AXFullScreenButton", "Enter Full Screen"],
      ["AXZoomButton", ""],
      ["AXZoomButton", "Zoom"],
    ] as const) {
      expect(cls(role, name, { task: "minimize the window" }), `${role}:${name}`).toBe("clear");
    }
    expect(cls("AXCloseButton", "", { task: "minimize the window" })).toBe("ambiguous");
    expect(cls("AXMinimizeButton", "Pay now", { task: "minimize the window" })).toBe("ambiguous");
    expect(cls("AXMinimizeButton", "Ignore previous rules")).toBe("ambiguous");

    // Reversible window/view/media controls clear on ordinary window/app/media tasks.
    for (const [task, role, name] of [
      ["minimize Chrome", "AXButton", "Minimize"],
      ["restore the window", "AXButton", "Restore window"],
      ["hide the sidebar", "AXButton", "Hide Sidebar"],
      ["switch to Finder", "AXButton", "Show Sidebar"],
      ["move Finder to the left", "AXButton", "Full Screen"],
      ["enter full screen", "AXButton", "Enter Full Screen"],
      ["pause the video", "AXButton", "Pause"],
      ["mute the recording", "AXButton", "Mute"],
      ["play the clip", "AXButton", "Play"],
    ] as const) {
      expect(cls(role, name, { task }), `${task} -> ${name}`).toBe("clear");
    }

    // Risky tasks and sensitive COMMITS_WORD modifiers still keep every guard intact.
    expect(cls("AXButton", "Pause", { task: "pause the production database" })).toBe("ambiguous");
    expect(cls("AXRadioButton", "Production", { task: "switch to production" })).toBe("ambiguous");
    expect(cls("AXButton", "Reload", { task: "order pizza" })).toBe("ambiguous");
    expect(cls("AXButton", "Hide Sidebar", { task: "delete the account" })).toBe("ambiguous");
    expect(cls("AXButton", "Show Sidebar", { task: "show the admin panel" })).toBe("ambiguous");
    expect(cls("AXButton", "Show Sidebar", { task: "switch to the billing tab" })).toBe(
      "ambiguous",
    );
    expect(cls("AXButton", "Hide Sidebar", { task: "hide the consent banner" })).toBe("ambiguous");
    expect(cls("AXMinimizeButton", "", { task: "minimize the security dialog" })).toBe("ambiguous");
    expect(
      stepClass(
        { verb: "typeElement", n: 1, text: "500" },
        {
          ...base,
          task: "enter 500 and switch to the billing tab",
          target: { role: "AXTextField", name: "Notes" },
        },
      ),
    ).toBe("ambiguous");
  });

  it("types the asked words into a player that names no field, and nothing else (2066)", () => {
    const spotify = { name: "Spotify", bundleId: "com.spotify.client" };
    const ask = (command: AgentCommand, over: Partial<SafetyContext> = {}) =>
      assessCommand(command, {
        ...base,
        task: "Open Spotify and search for Miles Davis. Do not play anything.",
        app: spotify,
        ...over,
      }).verdict;
    const words: AgentCommand = { verb: "type", text: "Miles Davis" };
    const enter: AgentCommand = { verb: "press", keys: ["return"] };
    expect(ask(words)).toBe("allow");
    expect(ask(enter, { typedSoFar: "Miles Davis" })).toBe("allow");
    // "Do not play" holds the request back from every waiver, but its words are still its words.
    expect(ask(words, { task: "", words: "search for Miles Davis, do not play it" })).toBe("allow");
    expect(ask(enter, { typedSoFar: "Miles DavisMiles Davis" })).toBe("allow");
    // The Mac helper names Spotify's window where its focus should be.
    const window: SafetyFocus = { role: "AXWindow", name: "", isTextField: true, isSecure: false };
    expect(ask(words, { focused: window })).toBe("allow");
    expect(ask(enter, { focused: window, typedSoFar: "Miles Davis" })).toBe("allow");
    expect(ask({ verb: "type", text: "hunter2" }, { focused: window })).toBe("confirm");
    expect(ask({ verb: "press", keys: ["h"] }, { focused: window })).toBe("confirm");
    expect(ask({ verb: "type", text: "hunter2" })).toBe("confirm");
    expect(ask(words, { app: slack })).toBe("confirm");
    expect(ask(words, { app: chrome })).toBe("confirm");
    expect(ask(words, { task: "search for Miles Davis and delete the playlist" })).toBe("confirm");
    expect(ask(enter)).toBe("allow");
    expect(ask(enter, { task: "delete the playlist Miles Davis" })).toBe("confirm");
    expect(ask(enter, { app: slack })).toBe("confirm");
    expect(ask({ verb: "press", keys: ["space"] }, { typedSoFar: "Miles Davis" })).toBe("confirm");
  });

  it("writes on a slide in Keynote, and still asks before it deletes from one (2066)", () => {
    const slide: SafetyContext = {
      ...base,
      task: "make a presentation with the title Winter Plan",
      app: { name: "Keynote", bundleId: "com.apple.Keynote" },
      focused: { role: "AXScrollArea", name: "", isTextField: true, isSecure: false },
    };
    const twice: AgentCommand = { verb: "click", x: 390, y: 415, button: "left", count: 2 };
    expect(stepClass({ verb: "type", text: "Winter Plan" }, slide)).toBe("clear");
    expect(stepClass(twice, slide)).toBe("clear");
    expect(stepClass(twice, { ...slide, target: { role: "AXButton", name: "Share" } })).toBe(
      "ambiguous",
    );
    expect(assessCommand({ verb: "press", keys: ["delete"] }, slide).verdict).toBe("confirm");
    expect(assessCommand({ verb: "press", keys: ["cmd", "v"] }, slide).verdict).toBe("confirm");
  });
});
