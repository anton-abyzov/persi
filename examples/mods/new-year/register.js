// New Year mode: asks the app for its winter scene and counts down to the new
// year in the sidebar. The app draws the scene and decides when the season
// ends, so the season is not set here. This file needs no permissions.
export function register(on) {
  const DAY = 86_400_000;
  let shown = true;
  let today = new Date().toDateString();

  // Whole local days, so a clock change does not shift the count.
  const daysLeft = (now) =>
    Math.round(
      (Date.UTC(now.getFullYear() + 1, 0, 1) -
        Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) /
        DAY,
    );

  // A calendar greeting of its own: it does not say whether the scene shows.
  const greeting = (now) => {
    if (now.getMonth() === 0 && now.getDate() <= 8) return `Happy ${now.getFullYear()}!`;
    if (now.getMonth() !== 11) return undefined;
    const days = daysLeft(now);
    return `${days} ${days === 1 ? "day" : "days"} to ${now.getFullYear() + 1}`;
  };

  const show = ($) => {
    // An app from before scenes has no such call; the countdown still works.
    $.ui.scene?.(shown ? "winter" : undefined);
    $.ui.status(shown ? greeting(new Date()) : undefined);
  };

  on("app.start", ($, e, next) => {
    $.command.register({ name: "new-year", description: "Open New Year mode" });
    $.command.register({ name: "winter-scene", description: "Show or hide the winter scene" });
    show($);
    setInterval(() => {
      const now = new Date();
      if (now.toDateString() !== today) {
        today = now.toDateString();
        if (shown && now.getMonth() === 0 && now.getDate() === 1) {
          $.ui.toast(`Happy New Year ${now.getFullYear()}!`);
        }
        $.ui.redraw("new-year");
      }
      $.ui.status(shown ? greeting(now) : undefined);
    }, 60_000);
    return next(e);
  });

  const toggle = ($) => {
    shown = !shown;
    show($);
  };

  on("command.run", { name: "new-year" }, ($) =>
    $.ui.open({ id: "new-year", title: "New Year mode" }),
  );
  on("command.run", { name: "winter-scene" }, ($) => toggle($));

  on("ui.render", { component: "Pane", requestId: "new-year" }, ($) =>
    h(
      "Box",
      { gap: 3 },
      h("Text", { tone: "strong" }, greeting(new Date()) ?? "New Year mode"),
      h(
        "Text",
        { tone: "muted" },
        "Snow, a Santa hat on the logo, and lights on the coordinator's input. The app shows them only during the season. Hiding them lasts until this window reloads.",
      ),
      h(
        "Box",
        { direction: "row" },
        h("Button", { onPress: () => toggle($) }, shown ? "Hide the scene" : "Show the scene"),
      ),
    ),
  );
}
