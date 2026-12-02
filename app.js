/* ---------------- Map setup ---------------- */
const map = L.map("map").setView([48.8566, 2.3522], 12); // default: Paris

L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

const markerIcon = (color) =>
  L.icon({
    iconUrl: `https://raw.githubusercontent.com/pointhi/leaflet-color-markers/master/img/marker-icon-2x-${color}.png`,
    shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
    iconSize: [25, 41], iconAnchor: [12, 41], popupAnchor: [1, -34],
    shadowSize: [41, 41],
  });

/* ---------------- State ---------------- */
const state = {
  from: null,   // {lat, lon, name}
  to: null,
  profile: "driving",
  routeLine: null,
  stopsLayer: L.layerGroup().addTo(map),
};

/* ---------------- Geocoding (Nominatim) ---------------- */
async function geocode(query) {
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { "Accept-Language": "en" } });
  if (!res.ok) throw new Error("Geocoding failed");
  return res.json();
}

function attachAutocomplete(inputEl, resultsEl, onPick) {
  let debounce;
  inputEl.addEventListener("input", () => {
    clearTimeout(debounce);
    resultsEl.innerHTML = "";
    const q = inputEl.value.trim();
    if (q.length < 3) return;
    debounce = setTimeout(async () => {
      try {
        const items = await geocode(q);
        resultsEl.innerHTML = "";
        for (const it of items) {
          const div = document.createElement("div");
          div.className = "result-item";
          const main = document.createElement("div");
          main.textContent = it.name || it.display_name.split(",")[0];
          const addr = document.createElement("div");
          addr.className = "addr";
          addr.textContent = it.display_name;
          div.append(main, addr);
          div.addEventListener("click", () => {
            resultsEl.innerHTML = "";
            inputEl.value = it.display_name.split(",").slice(0, 2).join(", ");
            onPick({ lat: +it.lat, lon: +it.lon, name: it.display_name });
          });
          resultsEl.appendChild(div);
        }
      } catch (e) {
        resultsEl.innerHTML = "";
      }
    }, 500); // respect Nominatim rate limits
  });
  inputEl.addEventListener("blur", () => setTimeout(() => (resultsEl.innerHTML = ""), 200));
}

function setEndpoint(which, pt) {
  state[which] = pt;
  if (which === "from") {
    if (state.fromMarker) map.removeLayer(state.fromMarker);
    state.fromMarker = L.marker([pt.lat, pt.lon], { icon: markerIcon("green") })
      .addTo(map).bindPopup(`<b>From:</b> ${pt.name}`);
  } else {
    if (state.toMarker) map.removeLayer(state.toMarker);
    state.toMarker = L.marker([pt.lat, pt.lon], { icon: markerIcon("red") })
      .addTo(map).bindPopup(`<b>To:</b> ${pt.name}`);
  }
  fitToPoints();
  maybeRoute();
}

function fitToPoints() {
  const pts = [state.from, state.to, ...(state.stops ?? [])].filter(Boolean);
  if (pts.length) {
    map.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lon])), { padding: [40, 40] });
  }
}

attachAutocomplete(
  document.getElementById("fromInput"),
  document.getElementById("fromResults"),
  (pt) => setEndpoint("from", pt)
);
attachAutocomplete(
  document.getElementById("toInput"),
  document.getElementById("toResults"),
  (pt) => setEndpoint("to", pt)
);

document.getElementById("swapBtn").addEventListener("click", () => {
  const f = state.from, t = state.to;
  const fText = document.getElementById("fromInput").value;
  document.getElementById("fromInput").value = document.getElementById("toInput").value;
  document.getElementById("toInput").value = fText;
  if (f) setEndpoint("to", f);
  if (t) setEndpoint("from", t);
});

/* ---------------- Routing (OSRM) ---------------- */
async function route() {
  const { from, to, profile } = state;
  const info = document.getElementById("routeInfo");
  if (!from || !to) return;
  info.textContent = "Calculating route…";
  const url = `https://router.project-osrm.org/route/v1/${profile}/${from.lon},${from.lat};${to.lon},${to.lat}?overview=full&geometries=geojson`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    if (data.code !== "Ok") throw new Error(data.code);
    const leg = data.routes[0];
    const km = (leg.distance / 1000).toFixed(1);
    const mins = Math.round(leg.duration / 60);

    if (state.routeLine) map.removeLayer(state.routeLine);
    state.routeLine = L.geoJSON(leg.geometry, {
      style: { color: "#4d8fd1", weight: 5, opacity: 0.85 },
    }).addTo(map);

    info.innerHTML =
      `<strong>${km} km</strong> · about <strong>${mins} min</strong> ` +
      `(<span class="muted">${profile}</span>)`;

    fitToPoints();
  } catch (e) {
    info.textContent = "No route found (" + e.message + "). Try another profile or location.";
  }
}

function maybeRoute() {
  if (state.from && state.to) route();
}

document.querySelectorAll(".profile").forEach((btn) =>
  btn.addEventListener("click", () => {
    document.querySelectorAll(".profile").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.profile = btn.dataset.profile;
    if (state.from && state.to) route();
  })
);

/* ---------------- Public transport stops (Overpass) ---------------- */
const TRANSIT_LABELS = {
  bus: "🚌 Bus", tram: "🚋 Tram", train: "🚆 Train",
  subway: "🚇 Subway", light_rail: "🚈 Light rail",
  ferry: "⛴️ Ferry", trolleybus: "🚎 Trolleybus", monorail: "🚝 Monorail",
};

// Multiple Overpass endpoints — the main one rate-limits, so we fall back.
const OVERPASS_ENDPOINTS = [
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];

async function fetchOverpass(query) {
  let lastErr;
  for (const url of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        body: "data=" + encodeURIComponent(query),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function findTransitStops() {
  if (!state.from && !state.to) {
    alert("Set an origin or destination first.");
    return;
  }
  const btn = document.getElementById("transitBtn");
  btn.disabled = true;
  btn.textContent = "Searching…";

  // Build a bbox from the current view of from/to (padded ~1.5 km)
  const anchors = [state.from, state.to].filter(Boolean);
  const lats = anchors.map((a) => a.lat), lons = anchors.map((a) => a.lon);
  const pad = 0.02; // ~2.2 km
  const bbox = `${(Math.min(...lats) - pad).toFixed(5)},${(Math.min(...lons) - pad).toFixed(5)},${(Math.max(...lats) + pad).toFixed(5)},${(Math.max(...lons) + pad).toFixed(5)}`;

  const query = `
    [out:json][timeout:25];
    node["highway"="bus_stop"](${bbox});
    node["railway"~"station|tram_stop|halt|subway_entrance"](${bbox});
    node["public_transport"="stop_position"](${bbox});
    out body 60;`;

  try {
    const data = await fetchOverpass(query);
    const stops = data.elements.filter((el) => el.lat && el.lon);

    state.stopsLayer.clearLayers();
    state.stops = stops.map((s) => ({ lat: s.lat, lon: s.lon }));

    const list = document.getElementById("transitList");
    list.innerHTML = "";
    const info = document.getElementById("transitInfo");
    info.textContent = stops.length
      ? `Found ${stops.length} stops near your route.`
      : "No public transport stops found in this area.";

    const seen = new Set();
    for (const s of stops) {
      const name = s.tags?.name || "Unnamed stop";
      const key = name + "|" + s.tags?.route_ref || "";
      if (seen.has(key)) continue;
      seen.add(key);

      const kindKey =
        s.tags?.railway === "station" ? "train"
        : s.tags?.railway === "tram_stop" ? "tram"
        : s.tags?.railway === "halt" ? "train"
        : s.tags?.subway ? "subway"
        : s.tags?.railway === "subway_entrance" ? "subway"
        : s.tags?.highway === "bus_stop" ? "bus"
        : s.tags?.bus ? "bus"
        : s.tags?.tram ? "tram"
        : s.tags?.train ? "train"
        : s.tags?.ferry ? "ferry"
        : s.tags?.trolleybus ? "trolleybus"
        : s.tags?.monorail ? "monorail"
        : "bus";
      const kind = TRANSIT_LABELS[kindKey] || "🚏 Stop";

      L.circleMarker([s.lat, s.lon], { radius: 6, color: "#4f9c70", fillOpacity: 0.9 })
        .addTo(state.stopsLayer)
        .bindPopup(`<b>${name}</b><br>${kind}`);

      const div = document.createElement("div");
      div.className = "stop-item";
      div.innerHTML = `<span class="stop-kind">${kind}</span><br>${name}`;
      div.addEventListener("click", () => {
        map.setView([s.lat, s.lon], 16);
      });
      list.appendChild(div);
    }
    fitToPoints();
  } catch (e) {
    document.getElementById("transitInfo").textContent =
      "Overpass search failed: " + e.message + " — all mirrors busy, try again in a minute.";
  } finally {
    btn.disabled = false;
    btn.textContent = "🔎 Find nearby stops";
  }
}

document.getElementById("transitBtn").addEventListener("click", findTransitStops);
