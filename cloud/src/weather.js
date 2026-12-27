// Current weather from Open-Meteo (free, no API key). fetchImpl is injected so tests need no network.
const CODES = {
  0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'heavy freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'heavy freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains',
  80: 'light rain showers', 81: 'rain showers', 82: 'heavy rain showers', 85: 'snow showers', 86: 'heavy snow showers',
  95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'severe thunderstorm with hail',
};

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`weather service returned ${res.status}`);
  return res.json();
}

async function geocode(fetchImpl, name) {
  const url = 'https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&format=json&name=' + encodeURIComponent(name);
  const data = await getJson(fetchImpl, url);
  return data.results?.[0] ?? null;
}

export async function getWeather(fetchImpl, location) {
  const query = String(location ?? '').trim().slice(0, 80);
  if (!query) return { error: 'No location given.' };
  try {
    // "Washington, DC" finds nothing as one string, so also try the part before the comma.
    let place = await geocode(fetchImpl, query);
    if (!place && query.includes(',')) place = await geocode(fetchImpl, query.split(',')[0].trim());
    if (!place) return { error: `I could not find a place called "${query}".` };

    const url = 'https://api.open-meteo.com/v1/forecast?current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m'
      + `&latitude=${place.latitude}&longitude=${place.longitude}`;
    const w = (await getJson(fetchImpl, url)).current;
    if (!w) return { error: 'The weather service gave no current data.' };
    const c = w.temperature_2m;
    return {
      location: [place.name, place.admin1, place.country].filter(Boolean).join(', '),
      temperature_c: Math.round(c),
      temperature_f: Math.round((c * 9) / 5 + 32),
      feels_like_c: Math.round(w.apparent_temperature),
      humidity_percent: w.relative_humidity_2m,
      wind_kmh: Math.round(w.wind_speed_10m),
      conditions: CODES[w.weather_code] ?? 'unknown',
    };
  } catch (err) {
    return { error: `Could not get the weather right now (${err.message}).` };
  }
}
