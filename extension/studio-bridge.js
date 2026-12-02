(() => {
  let claim = 0;
  const pause = () => window.dispatchEvent(new Event('sonora-studio-pause'));
  window.addEventListener('sonora-studio-playback', async () => {
    const attempt = ++claim;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'sonora-claim-playback', player: 'studio' });
      if (result?.ok && result.data?.owned) return;
    } catch {}
    if (attempt === claim) pause();
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'sonora-pause-playback' || !message.studio) return;
    claim++;
    pause();
    respond({ ok: true });
  });
})();
