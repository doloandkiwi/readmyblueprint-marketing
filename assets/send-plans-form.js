// Done-for-you path: <form data-send-plans data-source="start_v2"> posts name + email + link/PDF
// to the app backend (/leads/plan-request) and fires PostHog + GA4 events.
// Falls back to a mailto: link if the backend can't be reached.
(function () {
  var API = "https://readmyblueprint.onrender.com/leads/plan-request";
  var CHUNK_LIMIT = 8 * 1024 * 1024;
  function track(name, props) {
    props = props || {};
    props.page_path = location.pathname;
    try { if (window.posthog) window.posthog.capture(name, props); } catch (e) {}
    try { if (typeof window.gtag === "function") window.gtag("event", name, props); } catch (e) {}
    try { if (name === "plan_request_submitted" && window.uetq) window.uetq.push("event", "plan_request_submitted", {}); } catch (e) {}
  }
  window.rmbTrack = track;
  document.querySelectorAll("form[data-send-plans]").forEach(function (form) {
    var source = form.getAttribute("data-source") || "unknown";
    var msg = form.querySelector(".sp-msg");
    var btn = form.querySelector("button[type=submit]");
    var started = false;
    form.addEventListener("focusin", function () {
      if (!started) { started = true; track("plan_request_started", { source: source }); }
    });
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var fd = new FormData(form);
      var file = fd.get("file");
      if (file && !file.size) fd.delete("file");
      var link = String(fd.get("link") || "").trim();
      if (!fd.get("file") && !link) {
        msg.textContent = "Attach a PDF or paste a link to the plans.";
        msg.className = "sp-msg err";
        return;
      }
      fd.set("source", source);
      // 12/03: files over the 150 MB limit used to upload for minutes, then fail. Catch them before uploading.
      var pre = fd.get("file");
      if (pre && pre.size > 150 * 1024 * 1024 && !link) {
        track("plan_request_too_big", { source: source, file_mb: Math.round(pre.size / 1048576) });
        msg.className = "sp-msg err";
        msg.textContent = "That PDF is " + Math.round(pre.size / 1048576) + " MB, more than this form can take (150 MB). Paste a Google Drive, Dropbox or WeTransfer link in the link box instead, or email the PDF to support@readmyblueprint.com. Big plan sets are counted too.";
        var lk = form.querySelector('[name="link"]');
        if (lk) { lk.focus(); lk.style.outline = "3px solid #b5541f"; }
        return;
      }
      if (pre && pre.size > 150 * 1024 * 1024 && link) fd.delete("file");  // link given: send the link, skip the oversized file
      btn.disabled = true; btn.textContent = "Sending…"; msg.textContent = ""; msg.className = "sp-msg";
      var f = fd.get("file");
      var big = !!(f && f.size > 8 * 1024 * 1024);
      var mb = f ? Math.round(f.size / 1048576) : 0;
      var t0 = Date.now();
      function fail(err, kind) {
        track("plan_request_failed", { source: source, kind: kind, error: String(err && err.message || err).slice(0, 120), file_mb: mb, ms: Date.now() - t0, attempt: attempt });
        btn.disabled = false; btn.textContent = "Send my plans";
        msg.className = "sp-msg err";
        msg.textContent = (err && err.message ? err.message + " " : "") + (big ? "If it keeps failing, email the PDF to support@readmyblueprint.com. " : "You can also email the plans to support@readmyblueprint.com.");
      }
      var attempt = 0;
      function done() {
        track("plan_request_submitted", { source: source, has_file: !!fd.get("file"), attempt: attempt, ms: Date.now() - t0, chunked: !!(f && f.size > CHUNK_LIMIT) });
        form.innerHTML = '<p class="sp-done"><b>Got it.</b> We will run your plans and email the counts back, usually the same day. We flag anything uncertain for you to confirm.</p>';
      }
      // Files over 8 MB: cut into 8 MB pieces, each sent on its own (3 tries per piece), with resume.
      function sendChunked() {
        var key = "rmbPlanUpload:" + f.name + ":" + f.size + ":" + f.lastModified;
        var lsGet = function () { try { return localStorage.getItem(key); } catch (e) { return null; } };
        var lsSet = function (v) { try { if (v) localStorage.setItem(key, v); else localStorage.removeItem(key); } catch (e) {} };
        function req(method, url, body, cb) {
          var x = new XMLHttpRequest();
          x.open(method, url);
          x.timeout = 180000;
          if (body && typeof body === "string") x.setRequestHeader("Content-Type", "application/json");
          x.onerror = function () { cb(0, {}, "network"); };
          x.ontimeout = function () { cb(0, {}, "timeout"); };
          x.onload = function () { var j = {}; try { j = JSON.parse(x.responseText); } catch (e) {} cb(x.status, j); };
          x.send(body || null);
        }
        function detail(j, d) { return typeof j.detail === "string" ? j.detail : d; }
        function begin() {
          msg.textContent = "This file is large; it's uploading, please keep this page open.";
          btn.textContent = "Uploading 0%";
          var saved = lsGet();
          if (saved) {
            req("GET", API + "/upload/" + saved, null, function (st, j) {
              if (st === 200 && j.size === f.size) { run(saved, j.chunk_size, j.chunks, j.received || []); }
              else { lsSet(null); init(); }
            });
          } else { init(); }
        }
        function init() {
          req("POST", API + "/upload/init", JSON.stringify({ filename: f.name, size: f.size }), function (st, j, kind) {
            if (st === 200) { lsSet(j.upload_id); run(j.upload_id, j.chunk_size, j.chunks, []); }
            else if (st === 0 || st >= 500) { attempt++; if (attempt < 3) setTimeout(init, 1500); else fail(new Error("The upload did not go through."), kind || "http_" + st); }
            else fail(new Error(detail(j, "Could not start the upload.")), "http_" + st);
          });
        }
        function run(id, size, n, have) {
          var got = {}; have.forEach(function (i) { got[i] = true; });
          var next = 0;
          function pct() { return Math.round(Object.keys(got).length / n * 100); }
          function step() {
            while (next < n && got[next]) next++;
            if (next >= n) return complete(id);
            var idx = next, tries = 0;
            btn.textContent = "Uploading " + pct() + "%";
            (function put() {
              tries++;
              var x = new XMLHttpRequest();
              x.open("PUT", API + "/upload/" + id + "/chunk?index=" + idx);
              x.timeout = 180000;
              var retry = function (kind, st, j) {
                if (st === 404) { lsSet(null); return fail(new Error("The upload expired. Please try again."), "expired"); }
                if (st >= 400 && st < 500) return fail(new Error(detail(j || {}, "Could not send.")), "http_" + st);
                if (tries < 3) { msg.textContent = "Connection hiccup, retrying (keep this page open)..."; return setTimeout(put, 1500 * tries); }
                fail(new Error("The upload did not go through. Reload this page and choose the same file to resume."), kind);
              };
              x.onerror = function () { retry("network", 0); };
              x.ontimeout = function () { retry("timeout", 0); };
              x.onload = function () {
                var j = {}; try { j = JSON.parse(x.responseText); } catch (e) {}
                if (x.status === 200) { got[idx] = true; next = idx + 1; msg.textContent = "This file is large; it's uploading, please keep this page open."; step(); }
                else retry("http_" + x.status, x.status, j);
              };
              x.send(f.slice(idx * size, Math.min(f.size, (idx + 1) * size)));
            })();
          }
          step();
        }
        function complete(id) {
          btn.textContent = "Finishing…";
          var cf = new FormData();
          ["name", "email", "link", "source", "website", "fill_ms"].forEach(function (k) { if (fd.get(k) !== null) cf.append(k, fd.get(k)); });
          var tries = 0;
          (function go() {
            tries++;
            var x = new XMLHttpRequest();
            x.open("POST", API + "/upload/" + id + "/complete");
            x.timeout = 180000;
            var again = function (kind) { if (tries < 3) setTimeout(go, 2000); else fail(new Error("The upload did not go through."), kind); };
            x.onerror = function () { again("network"); };
            x.ontimeout = function () { again("timeout"); };
            x.onload = function () {
              var j = {}; try { j = JSON.parse(x.responseText); } catch (e) {}
              if (x.status >= 200 && x.status < 300) { lsSet(null); done(); }
              else if (x.status >= 500) again("http_" + x.status);
              else { if (x.status === 404) lsSet(null); fail(new Error(detail(j, "Could not send.")), "http_" + x.status); }
            };
            x.send(cf);
          })();
        }
        begin();
      }
      if (f && f.size > CHUNK_LIMIT) { sendChunked(); return; }
      function send() {
        attempt++;
        var x = new XMLHttpRequest();
        x.open("POST", API);
        x.timeout = 300000;
        if (big) msg.textContent = "This file is large; it's uploading, please keep this page open.";
        x.upload.onprogress = function (ev) {
          if (big && ev.lengthComputable) {
            var pct = Math.round(ev.loaded / ev.total * 100);
            btn.textContent = "Uploading " + pct + "%";
          }
        };
        function netfail(kind) {
          if (attempt < 2) { msg.textContent = "Connection hiccup, retrying" + (big ? " (keep this page open)" : "") + "..."; setTimeout(send, 1500); return; }
          fail(new Error("The upload did not go through."), kind);
        }
        x.onerror = function () { netfail("network"); };
        x.ontimeout = function () { netfail("timeout"); };
        x.onload = function () {
          var j = {}; try { j = JSON.parse(x.responseText); } catch (e) {}
          if (x.status >= 200 && x.status < 300) {
            done();
          } else if (x.status >= 500 || x.status === 0) {
            netfail("http_" + x.status);
          } else {
            fail(new Error(typeof j.detail === "string" ? j.detail : "Could not send."), "http_" + x.status);
          }
        };
        x.send(fd);
      }
      send();
    });
  });
  // click tracking for elements tagged data-track="event_name"
  document.addEventListener("click", function (e) {
    var el = e.target.closest && e.target.closest("[data-track]");
    if (el) track(el.getAttribute("data-track"), { source: el.getAttribute("data-source") || "" });
  });
  var v = document.querySelector("[data-view-event]");
  if (v) track(v.getAttribute("data-view-event"), {});
})();
