// ODDSAY landing page — progressive enhancement only.
// Shows a countdown to the next 900-second round boundary (UTC :00/:15/:30/:45).
(function () {
  "use strict";

  var ROUND_SECONDS = 900;

  var el = document.getElementById("next-round");
  if (!el) return;

  function format(seconds) {
    var m = Math.floor(seconds / 60);
    var s = seconds % 60;
    return m + ":" + (s < 10 ? "0" + s : String(s));
  }

  function tick() {
    var now = Math.floor(Date.now() / 1000);
    var remaining = ROUND_SECONDS - (now % ROUND_SECONDS);
    el.textContent = "Next round starts in " + format(remaining) + ".";
  }

  tick();
  setInterval(tick, 1000);
})();
