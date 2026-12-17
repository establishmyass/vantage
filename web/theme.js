// Runs before the first paint, so a theme picked in Settings never flashes the other one.
const theme = localStorage.getItem('theme');
if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
