// The downloads page (/downloads/): points out the card for the visitor's system.
// The page works without it.
(function () {
  "use strict";

  var ua = navigator.userAgent || "";
  var platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
  var os = null;
  if (/android|iphone|ipad|ipod/i.test(ua)) os = null; // no phone downloads here
  else if (/win/i.test(platform) || /windows/i.test(ua)) os = "windows";
  else if (/mac/i.test(platform) || /macintosh/i.test(ua)) os = "macos";
  else if (/linux|x11|cros/i.test(platform + ua)) os = "linux";
  if (!os) return;

  var card = document.querySelector('[data-os="' + os + '"]');
  var note = document.getElementById("detected");
  if (!card || !note) return;

  card.classList.add("match");
  var name = { windows: "Windows", macos: "macOS", linux: "Linux" }[os];
  note.textContent = "Looks like you're on " + name + ". ";
  var a = document.createElement("a");
  a.href = "#" + os;
  a.textContent = "Jump to your download";
  note.appendChild(a);
  note.hidden = false;

  // On Linux, the .deb row when the browser says it runs on a Debian family system.
  if (os === "linux" && /debian|ubuntu|mint|pop!_os/i.test(ua)) {
    var deb = card.querySelector('[data-kind="deb"]');
    if (deb) deb.classList.add("match");
  }
})();
