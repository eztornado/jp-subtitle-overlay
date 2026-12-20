/* ============================================================
   JP Overlay — puente YouTube (world: MAIN)
   Corre en el contexto de la página para poder leer
   ytInitialPlayerResponse / la API interna del reproductor,
   y reenvía la lista de pistas de subtítulos al content script
   (world: ISOLATED) mediante un CustomEvent.
   ============================================================ */
(() => {
  let lastVideoId = null;

  function getPlayerResponse() {
    try {
      const mp = document.getElementById("movie_player");
      if (mp && typeof mp.getPlayerResponse === "function") {
        const pr = mp.getPlayerResponse();
        if (pr && pr.captions) return pr;
      }
    } catch (e) {}
    if (window.ytInitialPlayerResponse) return window.ytInitialPlayerResponse;
    return null;
  }

  function extract() {
    const pr = getPlayerResponse();
    if (!pr) return;
    const videoId = pr.videoDetails && pr.videoDetails.videoId;
    if (!videoId || videoId === lastVideoId) return;
    const tracks =
      pr.captions &&
      pr.captions.playerCaptionsTracklistRenderer &&
      pr.captions.playerCaptionsTracklistRenderer.captionTracks;
    if (Array.isArray(tracks) && tracks.length) {
      lastVideoId = videoId;
      // clonado plano: el detail cruza worlds por structured clone
      const safe = tracks.map((t) => ({
        baseUrl: t.baseUrl,
        langCode: t.langCode || t.languageCode || "",
        kind: t.kind || "",
        name:
          (t.name &&
            (t.name.simpleText ||
              (t.name.runs && t.name.runs[0] && t.name.runs[0].text))) ||
          "",
      }));
      const isLive =
        !!(pr.videoDetails && pr.videoDetails.isLive) ||
        (pr.playabilityStatus && pr.playabilityStatus.status === "LIVE_STREAM_OFFLINE") ||
        (pr.videoDetails && pr.videoDetails.duration === "0");
      window.dispatchEvent(
        new CustomEvent("jpo:caption-tracks", {
          detail: { videoId, tracks: safe, isLive },
        })
      );
    }
  }

  // Sondeo inicial (la página tarda en definir el player)
  const iv = setInterval(extract, 800);
  setTimeout(() => clearInterval(iv), 30000);

  // Navegación SPA de YouTube
  window.addEventListener("yt-navigate-finish", () => {
    lastVideoId = null;
    setTimeout(extract, 400);
    setTimeout(extract, 1500);
    setTimeout(extract, 3500);
  });
  document.addEventListener("DOMContentLoaded", extract);
})();
