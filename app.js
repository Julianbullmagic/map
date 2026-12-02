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
  routesLayer: L.layerGroup().addTo(map),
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

/* ---------------- Public transport stops & routes (Overpass) ---------------- */
const TRANSIT_LABELS = {
  bus: "🚌 Bus", tram: "🚋 Tram", train: "🚆 Train",
  subway: "🚇 Subway", light_rail: "🚈 Light rail",
  ferry: "⛴️ Ferry", trolleybus: "🚎 Trolleybus", monorail: "🚝 Monorail",
};

const ROUTE_COLORS = {
  bus: "#e67e22",
  trolleybus: "#d35400",
  tram: "#8e44ad",
  train: "#2980b9",
  subway: "#c0392b",
  light_rail: "#16a085",
  ferry: "#2c3e50",
  monorail: "#f39c12",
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

async function findTransit() {
  if (!state.from && !state.to) {
    alert("Set an origin or destination first.");
    return;
  }
  const btn = document.getElementById("transitBtn");
  btn.disabled = true;
  btn.textContent = "Searching…";

  // Build a bbox from from/to (padded)
  const anchors = [state.from, state.to].filter(Boolean);
  const lats = anchors.map((a) => a.lat), lons = anchors.map((a) => a.lon);
  const pad = 0.02; // ~2.2 km
  const bbox = `${(Math.min(...lats) - pad).toFixed(5)},${(Math.min(...lons) - pad).toFixed(5)},${(Math.max(...lats) + pad).toFixed(5)},${(Math.max(...lons) + pad).toFixed(5)}`;

  // Stops as nodes; transit lines as route relations with full geometry.
  const query = `
    [out:json][timeout:60];
    (
      node["highway"="bus_stop"](${bbox});
      node["railway"~"station|tram_stop|halt"](${bbox});
      node["public_transport"="stop_position"](${bbox});
    );
    out body 60;
    (
      relation["route"~"^(bus|trolleybus|tram|train|subway|light_rail|ferry|monorail)$"](${bbox});
    );
    out geom 60;`;

  try {
    const data = await fetchOverpass(query);
    const nodes = data.elements.filter((el) => el.type === "node" && el.lat && el.lon);
    const rels = data.elements.filter((el) => el.type === "relation" && el.members);

    state.stopsLayer.clearLayers();
    state.routesLayer.clearLayers();
    state.stops = nodes.map((s) => ({ lat: s.lat, lon: s.lon }));

    /* --- Draw transit route lines --- */
    const linesList = document.getElementById("transitList");
    const stopsList = document.getElementById("linesList");
    linesList.innerHTML = "";
    stopsList.innerHTML = "";

    // Deduplicate lines by route/ref/name (relations often repeat per direction)
    const seenLines = new Map();
    for (const r of rels) {
      const t = r.tags || {};
      if (!t.name && !t.ref) continue;
      const key = `${t.route}|${t.ref || ""}|${t.name || ""}`;
      if (!seenLines.has(key)) seenLines.set(key, r);
    }

    let lineCount = 0;
    for (const r of seenLines.values()) {
      const t = r.tags;
      const mode = t.route;
      const color = ROUTE_COLORS[mode] || "#7f8c8d";
      const label = t.ref ? `${t.ref}` : (t.name || "Line");
      const emoji = (TRANSIT_LABELS[mode] || "🚏").split(" ")[0];
      lineCount++;

      // Draw each member way that has geometry
      const drawn = [];
      for (const m of r.members) {
        if (m.type !== "way" || !m.geometry) continue;
        const latlngs = m.geometry.filter((g) => g).map((g) => [g.lat, g.lon]);
        if (latlngs.length < 2) continue;
        L.polyline(latlngs, { color, weight: 4, opacity: 0.7 })
          .bindTooltip(`${emoji} ${label} — ${t.name || mode}`, { sticky: true })
          .addTo(state.routesLayer);
        drawn.push(latlngs);
      }
      if (!drawn.length) continue;

      const div = document.createElement("div");
      div.className = "line-item";
      div.innerHTML =
        `<span class="line-badge" style="background:${color}">${label}</span> ` +
        `${t.name || mode} <span class="muted">(${mode})</span>`;
      div.addEventListener("click", () => {
        const pts = drawn.flat();
        if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [40, 40] });
      });
      linesList.appendChild(div);
    }

    /* --- Stops (as before) --- */
    const seen = new Set();
    for (const s of nodes) {
      const name = s.tags?.name || "Unnamed stop";
      if (seen.has(name + "|" + s.lat.toFixed(4) + "|" + s.lon.toFixed(4))) continue;
      seen.add(name + "|" + s.lat.toFixed(4) + "|" + s.lon.toFixed(4));

      const kindKey =
        s.tags?.railway === "station" ? "train"
        : s.tags?.railway === "tram_stop" ? "tram"
        : s.tags?.railway === "halt" ? "train"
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
      stopsList.appendChild(div);
    }

    const info = document.getElementById("transitInfo");
    info.textContent =
      `Found ${lineCount} transit line${lineCount === 1 ? "" : "s"} and ` +
      `${seen.size} stop${seen.size === 1 ? "" : "s"} in this area.`;

    fitToPoints();
  } catch (e) {
    document.getElementById("transitInfo").textContent =
      "Overpass search failed: " + e.message + " — all mirrors busy, try again in a minute.";
  } finally {
    btn.disabled = false;
    btn.textContent = "🔎 Find stops & routes";
  }
}

document.getElementById("transitBtn").addEventListener("click", findTransit);
