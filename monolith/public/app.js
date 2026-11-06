// Progressive enhancement only — every form works without JavaScript. This adds two conveniences
// to the request-a-ride form: a live fare quote as the inputs change, and showing the max-fare
// field only when "Bid for it" is selected.
"use strict";

(function () {
  const form = document.querySelector('[data-quote-form]');
  if (!form) return;

  const out = document.querySelector('[data-quote-output]');
  const bidToggle = form.querySelector('[name="ride_type"]');
  const bidFields = form.querySelector('[data-bid-fields]');

  function syncBidFields() {
    if (!bidToggle || !bidFields) return;
    bidFields.hidden = !bidToggle.checked;
  }

  function readNum(name) {
    const el = form.querySelector('[name="' + name + '"]');
    if (!el) return null;
    const n = Number(el.value);
    return Number.isFinite(n) ? n : null;
  }

  let timer = null;
  async function refreshQuote() {
    if (!out) return;
    const pickup_lat = readNum('pickup_lat');
    const pickup_lng = readNum('pickup_lng');
    const dropoff_lat = readNum('dropoff_lat');
    const dropoff_lng = readNum('dropoff_lng');
    const vt = form.querySelector('[name="vehicle_type"]');
    if (pickup_lat == null || pickup_lng == null || dropoff_lat == null || dropoff_lng == null) {
      out.textContent = '';
      return;
    }
    const params = new URLSearchParams({
      pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
      vehicle_type: vt ? vt.value : 'economy',
    });
    try {
      const res = await fetch('/pricing/quote?' + params.toString());
      if (!res.ok) { out.textContent = ''; return; }
      const q = await res.json();
      out.textContent =
        'Estimated fare: ฿' + (q.fare_cents / 100).toFixed(2) +
        ' · ' + q.distance_km + ' km · ' + q.zone_name +
        ' · ' + q.vehicle_type + ' ×' + q.vehicle_multiplier;
    } catch (_e) {
      out.textContent = '';
    }
  }

  function scheduleRefresh() {
    clearTimeout(timer);
    timer = setTimeout(refreshQuote, 250);
  }

  form.addEventListener('input', scheduleRefresh);
  form.addEventListener('change', function () { syncBidFields(); scheduleRefresh(); });
  syncBidFields();
  refreshQuote();
})();
