(() => {
  let claim = 0;
  const pause = () => window.dispatchEvent(new Event('sonora-studio-pause'));
  window.addEventListener('sonora-studio-playback', async () => {
    const attempt = ++claim;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'sonora-claim-playback', player: 'studio' });
      if (attempt === claim && result?.data?.pause === true) pause();
    } catch {}
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!message?.studio) return;
    if (message.type === 'sonora-playback-active') {
      const speech = window.speechSynthesis;
      const active = Boolean(speech?.speaking && !speech.paused)
        || Array.from(document.querySelectorAll('#audio, #audio-next, #job-list audio')).some(player => !player.paused && !player.ended);
      respond({ active });
      return;
    }
    if (message.type !== 'sonora-pause-playback') return;
    claim++;
    pause();
    respond({ ok: true });
  });
})();
