// Runs before the page is drawn, so a night-mode studio never flashes white.
// The choice is saved by web/src/theme.ts. No choice means: follow the computer.
(function () {
  var choice = null;
  try { choice = localStorage.getItem('hw.theme'); } catch (e) { /* storage blocked: follow the computer */ }
  var dark = choice === 'dark' || (choice !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
