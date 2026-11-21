// Applies the stored theme before first paint (external file so a strict CSP can stay script-src 'self').
try {
  var t = localStorage.getItem('warrener.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch (e) {
  /* storage unavailable: follow the system preference */
}
