// Tells the measuring script when the Latent page is really on screen.
const timer = setInterval(() => {
  if (!document.querySelector('.main, main')) return;
  clearInterval(timer);
  requestAnimationFrame(() => requestAnimationFrame(() => fetch('http://127.0.0.1:48123/ready', { mode: 'no-cors' })));
}, 20);
