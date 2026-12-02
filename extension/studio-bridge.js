(() => {
  window.addEventListener('sonora-studio-playback', () => {
    chrome.runtime.sendMessage({ type: 'sonora-claim-playback', player: 'studio' }).catch(() => {});
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'sonora-pause-playback' || !message.studio) return;
    window.dispatchEvent(new Event('sonora-studio-pause'));
    respond({ ok: true });
  });
})();
