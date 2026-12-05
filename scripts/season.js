// THE season switch: set LIVE_SEASON = "christmas" to show every [data-season-only="christmas"] block
// (home band, breads section, nav link) and hide [data-season-hide="christmas"]; "" turns it all off.
// When flipping it, bump season.js?v= on index.html and breads.html.
// ?preview=christmas shows it for this tab only; ?preview=off clears the preview.
(function () {
  var LIVE_SEASON = "christmas";
  var KNOWN_SEASONS = ["christmas"];
  var STORAGE_KEY = "tranche.previewSeason";
  var season = LIVE_SEASON;
  var preview = new URLSearchParams(window.location.search).get("preview");

  try {
    if (preview === "off") {
      sessionStorage.removeItem(STORAGE_KEY);
    } else if (KNOWN_SEASONS.indexOf(preview) !== -1) {
      sessionStorage.setItem(STORAGE_KEY, preview);
    }
    season = sessionStorage.getItem(STORAGE_KEY) || season;
  } catch (error) {
    if (KNOWN_SEASONS.indexOf(preview) !== -1) season = preview;
  }

  if (season) {
    document.documentElement.setAttribute("data-season", season);
  }
})();
