// Runs before the app paints so no page flashes the wrong theme.
// Uses the saved choice if there is one; new visitors follow the system (light or dark) setting.
(function () {
  var theme = "system";
  try {
    var saved = JSON.parse(localStorage.getItem("equidy.settings") || "null");
    if (saved && saved.state && /^(dark|light|system)$/.test(saved.state.theme)) theme = saved.state.theme;
  } catch (e) {
    // Storage blocked or unreadable: fall back to the system setting.
  }
  var systemDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  var dark = theme === "dark" || (theme === "system" && systemDark);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();
