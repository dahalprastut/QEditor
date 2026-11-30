// Follows the system light/dark setting: Q's Night theme when dark, Day when light.
(() => {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const apply = () => { document.documentElement.dataset.theme = mq.matches ? 'night' : 'day'; };
  apply();
  mq.addEventListener('change', apply);
})();
