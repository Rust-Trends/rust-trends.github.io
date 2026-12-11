// Click-to-load YouTube (component `youtube` in templates/components.html):
// replace the thumbnail link with a youtube-nocookie iframe only on click.
(function () {
  if (window.__ytLite) return;
  window.__ytLite = true;
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a.yt-lite");
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    var f = document.createElement("iframe");
    f.src = "https://www.youtube-nocookie.com/embed/" + encodeURIComponent(a.dataset.id) + "?autoplay=1&rel=0";
    f.title = a.dataset.title || "YouTube video";
    f.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
    f.referrerPolicy = "strict-origin-when-cross-origin";
    f.allowFullscreen = true;
    f.className = "yt-lite yt-lite--on";
    a.replaceWith(f);
    f.focus();
  });
})();
